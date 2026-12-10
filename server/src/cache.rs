//! Disk cache shared by the Overpass and Nominatim proxies.
//!
//! One entry = `<key>.json` (the upstream body, verbatim) plus
//! `<key>.meta.json`. Entries are never deleted, only overwritten: an entry
//! past its TTL is still served (marked `STALE`) while it is renewed in the
//! background, and whenever the upstream is down.

use std::{
    collections::HashMap,
    io,
    path::{Path, PathBuf},
    sync::{Mutex, PoisonError},
    time::{Duration, Instant},
};

use axum::{
    body::Body,
    http::{header, HeaderValue, StatusCode},
    response::Response,
};
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use tokio_util::io::ReaderStream;

use crate::util::{now_secs, write_atomic};

/// Entries without any result are re-checked after a day at the latest.
const EMPTY_TTL_SECS: u64 = 86_400;
/// After a background renewal of an aged entry was started, the next one for
/// the same entry waits this long, so that a struggling upstream is not asked
/// again on every page load.
const RENEWAL_COOLDOWN: Duration = Duration::from_secs(600);

pub(crate) const HIT: &str = "HIT";
pub(crate) const MISS: &str = "MISS";
pub(crate) const STALE: &str = "STALE";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CacheMeta {
    /// Unix seconds.
    pub fetched_at: u64,
    /// The upstream answered successfully but with no results.
    pub empty: bool,
    /// Upstream URL that produced the body.
    pub endpoint: String,
    /// The Overpass QL query, or the raw Nominatim query string.
    pub query: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accept_language: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Freshness {
    Fresh,
    /// Results past the TTL: served at once and renewed in the background.
    Aged,
    /// An empty answer past its short TTL: asked again before answering, and
    /// only a last resort if that fails.
    Stale,
}

pub(crate) struct DiskCache {
    dir: PathBuf,
    /// `None` = entries never expire (empty ones still do).
    ttl_secs: Option<u64>,
}

impl DiskCache {
    pub fn new(dir: PathBuf, ttl_secs: Option<u64>) -> Self {
        Self { dir, ttl_secs }
    }

    /// `key` is always a SHA-256 hex digest computed by us.
    fn body_path(&self, key: &str) -> PathBuf {
        self.dir.join(format!("{key}.json"))
    }

    fn meta_path(&self, key: &str) -> PathBuf {
        self.dir.join(format!("{key}.meta.json"))
    }

    fn freshness(&self, meta: &CacheMeta, now: u64) -> Freshness {
        let age = now.saturating_sub(meta.fetched_at);
        let expired = self.ttl_secs.is_some_and(|ttl| age >= ttl);
        if meta.empty {
            if expired || age >= EMPTY_TTL_SECS {
                Freshness::Stale
            } else {
                Freshness::Fresh
            }
        } else if expired {
            Freshness::Aged
        } else {
            Freshness::Fresh
        }
    }

    /// Look an entry up. `None` unless both the body and readable metadata exist.
    pub async fn lookup(&self, key: &str) -> Option<(Freshness, PathBuf)> {
        let raw = tokio::fs::read(self.meta_path(key)).await.ok()?;
        let meta: CacheMeta = serde_json::from_slice(&raw).ok()?;
        let body = self.body_path(key);
        if !tokio::fs::metadata(&body).await.ok()?.is_file() {
            return None;
        }
        Some((self.freshness(&meta, now_secs()), body))
    }

    /// Path of the body if a fresh entry exists.
    pub async fn fresh(&self, key: &str) -> Option<PathBuf> {
        match self.lookup(key).await {
            Some((Freshness::Fresh, path)) => Some(path),
            _ => None,
        }
    }

    /// Store an entry: body first, metadata second, each atomically.
    pub async fn store(&self, key: &str, body: Bytes, meta: &CacheMeta) -> io::Result<()> {
        let meta_bytes = serde_json::to_vec(meta).map_err(io::Error::other)?;
        write_atomic(self.body_path(key), body).await?;
        write_atomic(self.meta_path(key), Bytes::from(meta_bytes)).await
    }
}

/// Which aged entries had a background renewal started recently.
#[derive(Default)]
pub(crate) struct Renewals(Mutex<HashMap<String, Instant>>);

impl Renewals {
    /// `true` if a renewal of `key` may start now; the call counts as the start.
    pub fn try_begin(&self, key: &str) -> bool {
        let now = Instant::now();
        let mut started = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        started.retain(|_, at| now.duration_since(*at) < RENEWAL_COOLDOWN);
        if started.contains_key(key) {
            return false;
        }
        started.insert(key.to_owned(), now);
        true
    }

    /// The renewal announced with `try_begin` did not start after all.
    pub fn cancel(&self, key: &str) {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(key);
    }
}

fn json_response(body: Body, len: u64, x_cache: &'static str) -> Response {
    let mut response = Response::new(body);
    *response.status_mut() = StatusCode::OK;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(len));
    headers.insert("x-cache", HeaderValue::from_static(x_cache));
    response
}

/// 200 with a cached body streamed from disk.
pub(crate) async fn file_response(path: &Path, x_cache: &'static str) -> io::Result<Response> {
    let file = tokio::fs::File::open(path).await?;
    let len = file.metadata().await?.len();
    let body = Body::from_stream(ReaderStream::with_capacity(file, 64 * 1024));
    Ok(json_response(body, len, x_cache))
}

/// 200 with a body we still hold in memory.
pub(crate) fn bytes_response(bytes: Bytes, x_cache: &'static str) -> Response {
    let len = bytes.len() as u64;
    json_response(Body::from(bytes), len, x_cache)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta(age: u64, empty: bool) -> (CacheMeta, u64) {
        let now = 2_000_000_000;
        (
            CacheMeta {
                fetched_at: now - age,
                empty,
                endpoint: String::new(),
                query: String::new(),
                accept_language: None,
            },
            now,
        )
    }

    fn freshness(ttl_days: Option<u64>, age: u64, empty: bool) -> Freshness {
        let cache = DiskCache::new(PathBuf::new(), ttl_days.map(|d| d * 86_400));
        let (meta, now) = meta(age, empty);
        cache.freshness(&meta, now)
    }

    #[test]
    fn entries_expire_after_the_ttl() {
        assert_eq!(freshness(Some(30), 0, false), Freshness::Fresh);
        assert_eq!(
            freshness(Some(30), 30 * 86_400 - 1, false),
            Freshness::Fresh
        );
        assert_eq!(freshness(Some(30), 30 * 86_400, false), Freshness::Aged);
        assert_eq!(freshness(Some(30), 5000 * 86_400, false), Freshness::Aged);
    }

    #[test]
    fn a_renewal_starts_once_per_cooldown() {
        let renewals = Renewals::default();
        assert!(renewals.try_begin("a"));
        assert!(!renewals.try_begin("a"));
        assert!(renewals.try_begin("b"), "keys are independent");
        renewals.cancel("a");
        assert!(renewals.try_begin("a"));
    }

    #[test]
    fn ttl_zero_means_forever() {
        assert_eq!(freshness(None, 10_000 * 86_400, false), Freshness::Fresh);
    }

    #[test]
    fn empty_results_live_one_day_at_most() {
        assert_eq!(freshness(Some(30), 86_399, true), Freshness::Fresh);
        assert_eq!(freshness(Some(30), 86_400, true), Freshness::Stale);
        assert_eq!(freshness(None, 86_400, true), Freshness::Stale);
        // …and not longer than the general TTL either.
        let cache = DiskCache::new(PathBuf::new(), Some(3_600));
        let (m, now) = meta(3_600, true);
        assert_eq!(cache.freshness(&m, now), Freshness::Stale);
    }

    #[test]
    fn clock_going_backwards_does_not_expire_entries() {
        let cache = DiskCache::new(PathBuf::new(), Some(86_400));
        let (mut m, now) = meta(0, false);
        m.fetched_at = now + 500;
        assert_eq!(cache.freshness(&m, now), Freshness::Fresh);
    }
}
