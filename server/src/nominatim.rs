//! Caching Nominatim proxy: `GET /api/nominatim/{search|reverse|lookup}?…`.
//!
//! The query string is passed through untouched. Upstream requests are
//! strictly one at a time with a minimum gap between them (Nominatim's usage
//! policy allows one request per second); cache hits never queue. A cached
//! answer past its TTL is sent at once (`X-Cache: STALE`) and renewed in the
//! background.

use std::{sync::Arc, time::Duration};

use axum::{
    extract::{RawQuery, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use bytes::Bytes;
use serde::{de::IgnoredAny, Deserialize};
use tokio::{sync::Mutex, time::Instant};

use crate::{
    cache::{
        bytes_response, file_response, CacheMeta, DiskCache, Freshness, Renewals, HIT, MISS, STALE,
    },
    error::{ApiError, ApiPath},
    upstream::{describe, host_of, read_capped},
    util::{logln, now_secs, sha256_hex},
    Shared,
};

const ENDPOINTS: [&str; 3] = ["search", "reverse", "lookup"];
const MAX_QUERY_BYTES: usize = 2048;
const MAX_ACCEPT_LANGUAGE_CHARS: usize = 64;
const MAX_RESPONSE_BYTES: usize = 64 * 1024 * 1024;
/// A request that cannot get its turn within this time is answered 503, so
/// that queueing plus the upstream timeout stays below a proxy's 100 s limit.
const QUEUE_TIMEOUT: Duration = Duration::from_secs(60);

pub(crate) struct Nominatim {
    cache: DiskCache,
    client: reqwest::Client,
    base_url: String,
    min_interval: Duration,
    request_timeout: Duration,
    /// Held for the duration of an upstream request; the value is the earliest
    /// time the next one may start.
    gate: Mutex<Option<Instant>>,
    renewals: Renewals,
}

/// `GET /api/nominatim/{endpoint}`
pub(crate) async fn handle(
    State(app): State<Shared>,
    ApiPath(endpoint): ApiPath<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Response {
    let query = query.unwrap_or_default();
    match app.nominatim.serve(&endpoint, &query, &headers, true).await {
        Ok((response, renew)) => {
            if renew {
                let app = Arc::clone(&app);
                tokio::spawn(async move {
                    // Fetches and stores; the client already has its answer.
                    let _ = app
                        .nominatim
                        .serve(&endpoint, &query, &headers, false)
                        .await;
                });
            }
            response
        }
        Err(error) => error.into_response(),
    }
}

impl Nominatim {
    pub fn new(
        cache: DiskCache,
        client: reqwest::Client,
        base_url: String,
        min_interval: Duration,
        request_timeout: Duration,
    ) -> Self {
        Self {
            cache,
            client,
            base_url,
            min_interval,
            request_timeout,
            gate: Mutex::new(None),
            renewals: Renewals::default(),
        }
    }

    /// Answer one lookup. With `aged_ok`, an entry past its TTL is answered
    /// as it is; the flag in the result then says whether the caller should
    /// run the same lookup again without `aged_ok` to renew the entry.
    async fn serve(
        &self,
        endpoint: &str,
        query: &str,
        headers: &HeaderMap,
        aged_ok: bool,
    ) -> Result<(Response, bool), ApiError> {
        if !ENDPOINTS.contains(&endpoint) {
            return Err(ApiError::not_found());
        }
        if query.len() > MAX_QUERY_BYTES {
            return Err(ApiError::new(
                StatusCode::URI_TOO_LONG,
                "query_too_long",
                format!("The query string must not exceed {MAX_QUERY_BYTES} bytes."),
            ));
        }
        let language = accept_language(headers);
        let key = cache_key(endpoint, query, &language);

        match self.cache.lookup(&key).await {
            Some((Freshness::Fresh, path)) => {
                if let Ok(response) = file_response(&path, HIT).await {
                    return Ok((response, false));
                }
            }
            Some((Freshness::Aged, path)) if aged_ok => {
                if let Ok(response) = file_response(&path, STALE).await {
                    return Ok((response, self.renewals.try_begin(&key)));
                }
            }
            _ => {}
        }

        // `endpoint` is one of three literals and `query` can only ever be the
        // query component, so the upstream host and path are fixed.
        let endpoint_url = format!("{}/{endpoint}", self.base_url);
        let url = if query.is_empty() {
            endpoint_url.clone()
        } else {
            format!("{endpoint_url}?{query}")
        };
        let url = reqwest::Url::parse(&url)
            .map_err(|_| ApiError::bad_request("The query string is not valid."))?;

        let mut gate = tokio::time::timeout(QUEUE_TIMEOUT, self.gate.lock())
            .await
            .map_err(|_| {
                ApiError::busy(
                    "Too many geocoding requests are queued, try again shortly.",
                    5,
                )
            })?;
        // The same lookup may have been answered while we queued.
        if let Some(path) = self.cache.fresh(&key).await {
            if let Ok(response) = file_response(&path, HIT).await {
                return Ok((response, false));
            }
        }
        if let Some(not_before) = *gate {
            tokio::time::sleep_until(not_before).await;
        }
        let started = Instant::now();
        *gate = Some(started + self.min_interval);
        let result = self.fetch(url, &language).await;
        let secs = started.elapsed().as_secs_f32();
        let short_key = &key[..12];
        match result {
            Ok((body, empty)) => {
                logln!(
                    "nominatim {endpoint} {short_key}: ok in {secs:.1}s, {} bytes{}",
                    body.len(),
                    if empty { ", no result" } else { "" }
                );
                let meta = CacheMeta {
                    fetched_at: now_secs(),
                    empty,
                    endpoint: endpoint_url,
                    query: query.to_owned(),
                    accept_language: (!language.is_empty()).then_some(language),
                };
                // Stored before the next in line gets its turn, so that an
                // identical lookup queued behind this one becomes a cache hit.
                if let Err(e) = self.cache.store(&key, body.clone(), &meta).await {
                    logln!("error: nominatim {short_key}: cannot write cache entry: {e}");
                }
                drop(gate);
                Ok((bytes_response(body, MISS), false))
            }
            Err(message) => {
                drop(gate);
                logln!("nominatim {endpoint} {short_key}: failed in {secs:.1}s: {message}");
                if let Some((_, path)) = self.cache.lookup(&key).await {
                    if let Ok(response) = file_response(&path, STALE).await {
                        return Ok((response, false));
                    }
                }
                Err(ApiError::new(
                    StatusCode::BAD_GATEWAY,
                    "upstream",
                    format!("{}: {message}", host_of(&self.base_url)),
                ))
            }
        }
    }

    async fn fetch(&self, url: reqwest::Url, language: &str) -> Result<(Bytes, bool), String> {
        let mut request = self.client.get(url).timeout(self.request_timeout);
        if !language.is_empty() {
            request = request.header(header::ACCEPT_LANGUAGE, language);
        }
        let response = request.send().await.map_err(|e| describe(&e))?;
        let status = response.status();
        if status != StatusCode::OK {
            return Err(format!("HTTP {}", status.as_u16()));
        }
        let body = read_capped(response, MAX_RESPONSE_BYTES).await?;
        // Boundary polygons can be large; keep the parse off the async threads.
        let probe = body.clone();
        let empty = tokio::task::spawn_blocking(move || inspect(&probe))
            .await
            .map_err(|_| "could not check the response".to_owned())??;
        Ok((body, empty))
    }
}

/// The client's `Accept-Language`, limited to 64 characters (cut back to the
/// last complete list element). It is forwarded upstream and part of the cache
/// key because Nominatim localises names with it.
fn accept_language(headers: &HeaderMap) -> String {
    let Some(value) = headers
        .get(header::ACCEPT_LANGUAGE)
        .and_then(|v| v.to_str().ok())
    else {
        return String::new();
    };
    let value = value.trim();
    if value.chars().count() <= MAX_ACCEPT_LANGUAGE_CHARS {
        return value.to_owned();
    }
    let cut: String = value.chars().take(MAX_ACCEPT_LANGUAGE_CHARS).collect();
    match cut.rfind(',') {
        Some(comma) => cut[..comma].trim_end().to_owned(),
        None => cut,
    }
}

/// SHA-256 over endpoint, the query pairs in sorted order, and the language.
fn cache_key(endpoint: &str, query: &str, language: &str) -> String {
    let mut pairs: Vec<(String, String)> = form_urlencoded::parse(query.as_bytes())
        .into_owned()
        .collect();
    pairs.sort();
    let canonical = form_urlencoded::Serializer::new(String::new())
        .extend_pairs(pairs)
        .finish();
    sha256_hex(format!("{endpoint}\n{canonical}\n{language}").as_bytes())
}

#[derive(Deserialize)]
struct ObjectProbe {
    error: Option<IgnoredAny>,
}

/// `Ok(is_empty)` if `body` is valid JSON. "Empty" is an empty result list or
/// Nominatim's `{"error":"Unable to geocode"}` (which it sends with HTTP 200).
fn inspect(body: &[u8]) -> Result<bool, String> {
    let invalid = |_| "response is not valid JSON".to_owned();
    match body.iter().find(|b| !b.is_ascii_whitespace()) {
        Some(b'[') => serde_json::from_slice::<Vec<IgnoredAny>>(body)
            .map(|items| items.is_empty())
            .map_err(invalid),
        Some(b'{') => serde_json::from_slice::<ObjectProbe>(body)
            .map(|object| object.error.is_some())
            .map_err(invalid),
        _ => serde_json::from_slice::<IgnoredAny>(body)
            .map(|_| false)
            .map_err(invalid),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn key_ignores_parameter_order_but_not_values() {
        let a = cache_key("search", "q=Berlin&format=json&limit=5", "de");
        let b = cache_key("search", "limit=5&format=json&q=Berlin", "de");
        assert_eq!(a, b);
        assert_eq!(a.len(), 64);
        assert_ne!(a, cache_key("search", "q=Bern&format=json&limit=5", "de"));
        assert_ne!(
            a,
            cache_key("reverse", "q=Berlin&format=json&limit=5", "de")
        );
        assert_ne!(a, cache_key("search", "q=Berlin&format=json&limit=5", "en"));
        // Different encodings of the same value are the same request.
        assert_eq!(
            cache_key("search", "q=New%20York", ""),
            cache_key("search", "q=New+York", "")
        );
    }

    #[test]
    fn accept_language_is_truncated_at_an_element_boundary() {
        let mut headers = HeaderMap::new();
        assert_eq!(accept_language(&headers), "");
        headers.insert(
            header::ACCEPT_LANGUAGE,
            HeaderValue::from_static(" de-DE,de;q=0.9 "),
        );
        assert_eq!(accept_language(&headers), "de-DE,de;q=0.9");

        let long = "en-US,en;q=0.9,de;q=0.8,fr;q=0.7,es;q=0.6,it;q=0.5,nl;q=0.4,pt;q=0.3,sv;q=0.2";
        headers.insert(header::ACCEPT_LANGUAGE, HeaderValue::from_static(long));
        let cut = accept_language(&headers);
        assert_eq!(
            cut,
            "en-US,en;q=0.9,de;q=0.8,fr;q=0.7,es;q=0.6,it;q=0.5,nl;q=0.4"
        );
        assert!(cut.len() <= 64);

        headers.insert(
            header::ACCEPT_LANGUAGE,
            HeaderValue::from_str(&"x".repeat(100)).unwrap(),
        );
        assert_eq!(accept_language(&headers).len(), 64);
    }

    #[test]
    fn response_inspection() {
        assert_eq!(inspect(br#"[{"place_id":1}]"#), Ok(false));
        assert_eq!(inspect(b" []"), Ok(true));
        assert_eq!(inspect(br#"{"place_id":1,"address":{}}"#), Ok(false));
        assert_eq!(inspect(br#"{"error":"Unable to geocode"}"#), Ok(true));
        assert!(inspect(b"<?xml version=\"1.0\"?><searchresults/>").is_err());
        assert!(inspect(br#"[{"place_id":1}"#).is_err());
        assert!(inspect(b"").is_err());
    }
}
