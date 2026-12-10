//! Caching Overpass proxy: `POST /api/overpass[?refresh=1]`.
//!
//! A query that is not in the cache is fetched by a *detached* task, so the
//! work survives a client that gives up. Identical queries share one task
//! ("flight"). A request waits a bounded time for its flight and otherwise
//! answers `202 {"pending":true}`; re-sending the same query joins the flight.
//!
//! A cached result past its TTL is answered at once (`X-Cache: STALE`) and
//! renewed by such a flight in the background.
//!
//! `POST /api/overpass/prefetch` takes a list of queries and only makes sure
//! their results are (or get) cached: it starts the flights and reports, per
//! query, whether the result is there yet. Nothing is sent to the client, and
//! the flights carry on when the client goes away.

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, PoisonError,
    },
    time::Duration,
};

use axum::{
    extract::{rejection::BytesRejection, RawQuery, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use bytes::Bytes;
use serde::{de::IgnoredAny, Deserialize};
use serde_json::json;
use tokio::{
    sync::{watch, Semaphore},
    time::Instant,
};

use crate::{
    cache::{
        bytes_response, file_response, CacheMeta, DiskCache, Freshness, Renewals, HIT, MISS, STALE,
    },
    error::{ApiError, ApiJson},
    upstream::{describe, host_of, read_capped},
    util::{logln, now_secs, one_line, sha256_hex},
    Shared,
};

/// Largest accepted request body (the form-encoded query).
pub(crate) const MAX_QUERY_BODY: usize = 64 * 1024;
/// Largest accepted upstream response, after decompression.
const MAX_RESPONSE_BYTES: usize = 256 * 1024 * 1024;
/// Distinct queries that may be queued or running at once.
const MAX_FLIGHTS: usize = 256;
/// How long a failure nobody was waiting for stays collectable, so a client
/// polling through 202s learns about it instead of triggering a new fetch.
const FAILURE_LINGER: Duration = Duration::from_secs(10);
const PENDING_RETRY_AFTER_SECS: u32 = 2;
/// Most queries one prefetch request may list.
const MAX_PREFETCH_QUERIES: usize = 256;

pub(crate) struct OverpassConfig {
    pub endpoints: Vec<String>,
    pub wait: Duration,
    pub retry_base: Duration,
    pub rounds: u32,
    pub concurrency: usize,
    pub request_timeout: Duration,
}

/// How a flight ended.
enum Outcome {
    /// Fresh from upstream (and written to the cache).
    Fetched(Bytes),
    /// Somebody else filled the cache just before this flight started.
    Cached,
    /// Every attempt failed; one line per attempt.
    Failed(String),
}

type Slot = Option<Arc<Outcome>>;

struct Flight {
    id: u64,
    result: watch::Receiver<Slot>,
}

struct Inner {
    cache: DiskCache,
    client: reqwest::Client,
    cfg: OverpassConfig,
    /// Limits upstream requests in flight, across all queries.
    permits: Semaphore,
    /// Cache key → running (or just finished) flight.
    flights: Mutex<HashMap<String, Flight>>,
    next_flight_id: AtomicU64,
    renewals: Renewals,
}

#[derive(Clone)]
pub(crate) struct Overpass(Arc<Inner>);

/// `POST /api/overpass`
pub(crate) async fn handle(
    State(app): State<Shared>,
    RawQuery(url_query): RawQuery,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    match app.overpass.serve(url_query.as_deref(), body).await {
        Ok(response) => response,
        Err(error) => error.into_response(),
    }
}

#[derive(Deserialize)]
pub(crate) struct PrefetchRequest {
    queries: Vec<String>,
}

/// `POST /api/overpass/prefetch`
pub(crate) async fn prefetch(
    State(app): State<Shared>,
    ApiJson(request): ApiJson<PrefetchRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    if request.queries.len() > MAX_PREFETCH_QUERIES {
        return Err(ApiError::bad_request(format!(
            "At most {MAX_PREFETCH_QUERIES} queries can be prefetched per request."
        )));
    }
    let queries: Vec<&str> = request.queries.iter().map(|query| query.trim()).collect();
    if queries
        .iter()
        .any(|query| query.is_empty() || query.len() > MAX_QUERY_BODY)
    {
        return Err(ApiError::bad_request(format!(
            "Every query must be a non-empty string of at most {MAX_QUERY_BODY} bytes."
        )));
    }

    let mut results = Vec::with_capacity(queries.len());
    for query in queries {
        results.push(app.overpass.ensure(query).await);
    }
    Ok(Json(json!({ "results": results })))
}

enum Waited {
    Done(Arc<Outcome>),
    Pending,
    Lost,
}

/// Wait up to `wait` for a flight to publish its outcome.
async fn await_outcome(result: &mut watch::Receiver<Slot>, wait: Duration) -> Waited {
    match tokio::time::timeout(wait, result.wait_for(Option::is_some)).await {
        Err(_elapsed) => Waited::Pending,
        Ok(Err(_closed)) => Waited::Lost,
        Ok(Ok(slot)) => match &*slot {
            Some(outcome) => Waited::Done(Arc::clone(outcome)),
            None => Waited::Lost,
        },
    }
}

fn upstream_error(message: impl Into<String>) -> ApiError {
    ApiError::new(StatusCode::BAD_GATEWAY, "upstream", message)
}

fn wants_refresh(url_query: Option<&str>) -> bool {
    form_urlencoded::parse(url_query.unwrap_or_default().as_bytes())
        .any(|(key, value)| key == "refresh" && matches!(&*value, "1" | "true"))
}

impl Overpass {
    pub fn new(cache: DiskCache, client: reqwest::Client, cfg: OverpassConfig) -> Self {
        Self(Arc::new(Inner {
            cache,
            client,
            permits: Semaphore::new(cfg.concurrency),
            cfg,
            flights: Mutex::new(HashMap::new()),
            next_flight_id: AtomicU64::new(1),
            renewals: Renewals::default(),
        }))
    }

    async fn serve(
        &self,
        url_query: Option<&str>,
        body: Result<Bytes, BytesRejection>,
    ) -> Result<Response, ApiError> {
        let inner = &self.0;
        let body = body?;
        let query = form_urlencoded::parse(&body)
            .find(|(key, _)| key == "data")
            .map(|(_, value)| value.trim().to_owned())
            .unwrap_or_default();
        if query.is_empty() {
            return Err(ApiError::bad_request(
                "Expected a form-encoded body with a non-empty \"data\" field holding the Overpass query.",
            ));
        }
        let refresh = wants_refresh(url_query);
        let key = sha256_hex(query.as_bytes());

        if !refresh {
            match inner.cache.lookup(&key).await {
                Some((Freshness::Fresh, path)) => {
                    if let Ok(response) = file_response(&path, HIT).await {
                        return Ok(response);
                    }
                }
                // Old data now beats new data in a minute: answer, then renew.
                Some((Freshness::Aged, path)) => {
                    if let Ok(response) = file_response(&path, STALE).await {
                        self.renew_in_background(&key, query);
                        return Ok(response);
                    }
                }
                Some((Freshness::Stale, _)) | None => {}
            }
        }

        let mut result = self.join_or_start(&key, query, refresh, true)?;
        let outcome = match await_outcome(&mut result, inner.cfg.wait).await {
            Waited::Done(outcome) => outcome,
            // Still running. The client re-sends the query and joins the flight.
            Waited::Pending => {
                return Ok((
                    StatusCode::ACCEPTED,
                    [(header::RETRY_AFTER, PENDING_RETRY_AFTER_SECS.to_string())],
                    Json(json!({ "pending": true })),
                )
                    .into_response());
            }
            Waited::Lost => return Err(upstream_error("The fetch ended unexpectedly.")),
        };

        match &*outcome {
            Outcome::Fetched(bytes) => Ok(bytes_response(bytes.clone(), MISS)),
            Outcome::Cached => match inner.cache.lookup(&key).await {
                Some((_, path)) => file_response(&path, HIT)
                    .await
                    .map_err(|e| ApiError::internal("read overpass cache", e)),
                None => Err(upstream_error("The cached result disappeared.")),
            },
            Outcome::Failed(errors) => {
                // Better old data than none.
                if let Some((_, path)) = inner.cache.lookup(&key).await {
                    if let Ok(response) = file_response(&path, STALE).await {
                        return Ok(response);
                    }
                }
                Err(upstream_error(errors.clone()))
            }
        }
    }

    /// Where the result for `query` stands, starting a flight if it is neither
    /// cached nor on its way: `cached`, `pending` or `failed` (with `error`).
    /// A failure is reported once; asking again starts the next attempt.
    async fn ensure(&self, query: &str) -> serde_json::Value {
        let cached = || json!({ "status": "cached" });
        let pending = || json!({ "status": "pending" });
        let key = sha256_hex(query.as_bytes());

        match self.0.cache.lookup(&key).await {
            Some((Freshness::Fresh, _)) => return cached(),
            Some((Freshness::Aged, _)) => {
                self.renew_in_background(&key, query.to_owned());
                return cached();
            }
            Some((Freshness::Stale, _)) | None => {}
        }

        // A full flight table only means "ask again": the caller polls anyway.
        let Ok(result) = self.join_or_start(&key, query.to_owned(), false, true) else {
            return pending();
        };
        let outcome = result.borrow().clone();
        match outcome.as_deref() {
            None => pending(),
            Some(Outcome::Fetched(_) | Outcome::Cached) => cached(),
            Some(Outcome::Failed(errors)) => json!({ "status": "failed", "error": errors }),
        }
    }

    /// Start a flight for an aged entry that nobody waits for, unless one was
    /// started recently.
    fn renew_in_background(&self, key: &str, query: String) {
        let renewals = &self.0.renewals;
        if !renewals.try_begin(key) {
            return;
        }
        // A full flight table only means "another time".
        if self.join_or_start(key, query, false, false).is_err() {
            renewals.cancel(key);
        }
    }

    /// Subscribe to the flight for `key`, starting one if there is none.
    /// `awaited` says whether a request will be waiting (or polling) for the
    /// outcome of a newly started flight.
    fn join_or_start(
        &self,
        key: &str,
        query: String,
        refresh: bool,
        awaited: bool,
    ) -> Result<watch::Receiver<Slot>, ApiError> {
        let inner = &self.0;
        let mut flights = inner.flights.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(flight) = flights.get(key) {
            let result = flight.result.clone();
            if result.borrow().is_some() {
                // Finished and only kept for collection: we are the collector.
                flights.remove(key);
            }
            return Ok(result);
        }
        if flights.len() >= MAX_FLIGHTS {
            return Err(ApiError::busy(
                "Too many Overpass queries are in progress, try again shortly.",
                5,
            ));
        }

        let id = inner.next_flight_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = watch::channel(None);
        flights.insert(
            key.to_owned(),
            Flight {
                id,
                result: rx.clone(),
            },
        );
        drop(flights);

        let this = self.clone();
        let key = key.to_owned();
        tokio::spawn(async move { this.fly(id, key, query, refresh, awaited, tx).await });
        Ok(rx)
    }

    /// The detached task behind one flight: fetch, publish, clean up.
    async fn fly(
        self,
        id: u64,
        key: String,
        query: String,
        refresh: bool,
        awaited: bool,
        tx: watch::Sender<Slot>,
    ) {
        // A nested task so that even a panic ends in a published outcome and a
        // cleaned-up flight table.
        let worker = {
            let this = self.clone();
            let key = key.clone();
            tokio::spawn(async move { this.fetch(&key, &query, refresh).await })
        };
        let outcome = worker.await.unwrap_or_else(|e| {
            logln!("error: overpass {}: fetch task died: {e}", &key[..12]);
            Outcome::Failed("internal error while fetching".to_owned())
        });

        let failed = matches!(outcome, Outcome::Failed(_));
        // One receiver lives in the flight table; any other is a waiting request.
        let unobserved = tx.receiver_count() <= 1;
        tx.send_replace(Some(Arc::new(outcome)));
        if failed && unobserved && awaited {
            tokio::time::sleep(FAILURE_LINGER).await;
        }

        let mut flights = self
            .0
            .flights
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if flights.get(&key).is_some_and(|flight| flight.id == id) {
            flights.remove(&key);
        }
    }

    async fn fetch(&self, key: &str, query: &str, refresh: bool) -> Outcome {
        let inner = &self.0;
        let short_key = &key[..12];
        // The request that started us looked before taking the flight slot;
        // a flight for the same query may have landed in between.
        if !refresh && inner.cache.fresh(key).await.is_some() {
            return Outcome::Cached;
        }

        let form = form_urlencoded::Serializer::new(String::new())
            .append_pair("data", query)
            .finish();
        let rounds = inner.cfg.rounds;
        let mut errors = Vec::new();

        for round in 1..=rounds {
            let mut all_rejected = true;
            for endpoint in &inner.cfg.endpoints {
                let host = host_of(endpoint);
                let Ok(permit) = inner.permits.acquire().await else {
                    return Outcome::Failed("server is shutting down".to_owned());
                };
                let started = Instant::now();
                let attempt = self.attempt(endpoint, form.clone()).await;
                drop(permit);
                let secs = started.elapsed().as_secs_f32();

                match attempt {
                    Ok((body, empty)) => {
                        logln!(
                            "overpass {short_key}: ok from {host} in {secs:.1}s, {} bytes{}",
                            body.len(),
                            if empty { ", no elements" } else { "" }
                        );
                        let meta = CacheMeta {
                            fetched_at: now_secs(),
                            empty,
                            endpoint: endpoint.clone(),
                            query: query.to_owned(),
                            accept_language: None,
                        };
                        if let Err(e) = inner.cache.store(key, body.clone(), &meta).await {
                            logln!("error: overpass {short_key}: cannot write cache entry: {e}");
                        }
                        return Outcome::Fetched(body);
                    }
                    Err(failure) => {
                        logln!(
                            "overpass {short_key}: {host} failed in {secs:.1}s (round {round}/{rounds}): {}",
                            failure.message
                        );
                        all_rejected &= failure.query_rejected;
                        errors.push(format!("{host}: {}", failure.message));
                    }
                }
            }
            // Every server called the query itself bad: asking again is pointless.
            if all_rejected {
                break;
            }
            if round < rounds {
                tokio::time::sleep(inner.cfg.retry_base * round).await;
            }
        }
        Outcome::Failed(errors.join("\n"))
    }

    /// One upstream request. `Ok((body, is_empty))` only for a complete result.
    async fn attempt(&self, endpoint: &str, form: String) -> Result<(Bytes, bool), Failure> {
        let inner = &self.0;
        let response = inner
            .client
            .post(endpoint)
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .timeout(inner.cfg.request_timeout)
            .body(form)
            .send()
            .await
            .map_err(|e| Failure::transient(describe(&e)))?;

        let status = response.status();
        if status != StatusCode::OK {
            return Err(Failure {
                message: format!("HTTP {}", status.as_u16()),
                query_rejected: status == StatusCode::BAD_REQUEST,
            });
        }
        let body = read_capped(response, MAX_RESPONSE_BYTES)
            .await
            .map_err(Failure::transient)?;

        // Bodies can be tens of megabytes: keep the parse off the async threads.
        let probe = body.clone();
        let empty = tokio::task::spawn_blocking(move || inspect(&probe))
            .await
            .map_err(|_| Failure::transient("could not check the response".to_owned()))?
            .map_err(Failure::transient)?;
        Ok((body, empty))
    }
}

struct Failure {
    message: String,
    /// HTTP 400: the server understood us and says the query is wrong.
    query_rejected: bool,
}

impl Failure {
    fn transient(message: String) -> Self {
        Self {
            message,
            query_rejected: false,
        }
    }
}

/// Just enough of an Overpass response to judge it, without building a tree
/// for what can be a very large document.
#[derive(Deserialize)]
struct Probe {
    elements: Vec<IgnoredAny>,
    remark: Option<String>,
}

/// `Ok(is_empty)` if `body` is a complete Overpass JSON result. Overpass
/// reports timeouts and out-of-memory as HTTP 200 with a `remark`, which is a
/// failure for our purposes.
fn inspect(body: &[u8]) -> Result<bool, String> {
    let first = body.iter().find(|b| !b.is_ascii_whitespace());
    if first != Some(&b'{') {
        return Err("response is not JSON".to_owned());
    }
    let probe: Probe = serde_json::from_slice(body)
        .map_err(|_| "response is not a valid Overpass JSON result".to_owned())?;
    if let Some(remark) = probe.remark {
        return Err(format!("remark: {}", one_line(&remark, 200)));
    }
    Ok(probe.elements.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn complete_results_are_accepted() {
        assert_eq!(
            inspect(br#"{"version":0.6,"elements":[{"type":"node","id":1}]}"#),
            Ok(false)
        );
        assert_eq!(inspect(b"  \n{\"elements\": []}"), Ok(true));
        assert_eq!(inspect(br#"{"elements":[],"remark":null}"#), Ok(true));
    }

    #[test]
    fn remarks_are_failures() {
        let err = inspect(
            br#"{"elements":[{"id":1}],"remark":"runtime error: Query timed out in \"query\" at line 1 after 26 seconds."}"#,
        )
        .unwrap_err();
        assert!(
            err.starts_with("remark: runtime error: Query timed out"),
            "{err}"
        );
    }

    #[test]
    fn remarks_cannot_smuggle_extra_lines() {
        let err =
            inspect(br#"{"elements":[],"remark":"line one\nline two\r\nline three"}"#).unwrap_err();
        assert_eq!(err, "remark: line one line two  line three");
    }

    #[test]
    fn everything_else_is_rejected() {
        assert!(inspect(b"").is_err());
        assert!(inspect(b"<?xml version=\"1.0\"?><osm/>").is_err());
        assert!(inspect(b"<html>rate limited</html>").is_err());
        assert!(inspect(br#"{"version":0.6}"#).is_err()); // no elements
        assert!(inspect(br#"{"elements":{}}"#).is_err()); // not an array
        assert!(inspect(br#"[[], null]"#).is_err()); // not an object
        assert!(inspect(br#"{"elements":[1,2"#).is_err()); // truncated
        assert!(inspect(br#"{"elements":[],"remark":5}"#).is_err());
    }

    #[test]
    fn refresh_flag() {
        assert!(wants_refresh(Some("refresh=1")));
        assert!(wants_refresh(Some("x=y&refresh=true")));
        assert!(!wants_refresh(Some("refresh=0")));
        assert!(!wants_refresh(Some("refresh")));
        assert!(!wants_refresh(Some("")));
        assert!(!wants_refresh(None));
    }
}
