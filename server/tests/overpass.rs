//! The Overpass proxy against mock upstreams: caching, coalescing, failover,
//! stale fallback and the 202 protocol for slow fetches.

mod common;

use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use axum::http::{header, StatusCode};
use common::*;
use serde_json::{json, Value};

const QUERY: &str =
    "[out:json][timeout:25];node[\"railway\"=\"station\"](52.3,13.0,52.7,13.8);out;";
const RESULT: &str = r#"{"version":0.6,"generator":"mock","elements":[{"type":"node","id":1,"lat":52.5,"lon":13.4,"tags":{"name":"Hauptbahnhof"}}]}"#;
const RESULT_2: &str =
    r#"{"version":0.6,"elements":[{"type":"node","id":2},{"type":"node","id":3}]}"#;
const EMPTY_RESULT: &str = r#"{"version":0.6,"elements":[]}"#;
const REMARK: &str = r#"{"version":0.6,"elements":[],"remark":"runtime error: Query timed out in \"query\" at line 1 after 25 seconds."}"#;

const DAY: u64 = 86_400;

/// The documented cache key: hex SHA-256 of the trimmed query.
fn sha256_hex(data: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(data.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn cache_paths(app: &TestApp, query: &str) -> (PathBuf, PathBuf) {
    let dir = app.data_dir.join("cache").join("overpass");
    let key = sha256_hex(query);
    (
        dir.join(format!("{key}.json")),
        dir.join(format!("{key}.meta.json")),
    )
}

/// Pretend the cache entry for `query` was fetched `age` seconds ago.
fn age_entry(app: &TestApp, query: &str, age: u64) {
    let (_, meta_path) = cache_paths(app, query);
    let mut meta = read_json(&meta_path);
    meta["fetchedAt"] = json!(unix_now() - age);
    std::fs::write(&meta_path, meta.to_string()).unwrap();
}

fn error_lines(reply: &Reply) -> Vec<String> {
    reply.json()["message"]
        .as_str()
        .unwrap()
        .lines()
        .map(str::to_owned)
        .collect()
}

#[tokio::test]
async fn second_identical_request_is_served_from_the_cache() {
    let mock = spawn_mock(|_| MockReply::json(RESULT)).await;
    let app = spawn_app(|config| config.overpass_endpoints = vec![mock.interpreter()]).await;

    let first = app.overpass(QUERY).await;
    assert_eq!(first.status, StatusCode::OK);
    assert_eq!(first.header("x-cache"), Some("MISS"));
    assert_eq!(first.header("content-type"), Some("application/json"));
    assert_eq!(first.header("x-content-type-options"), Some("nosniff"));
    assert_eq!(first.header("cache-control"), Some("no-store"));
    assert_eq!(first.text(), RESULT);

    let second = app.overpass(QUERY).await;
    assert_eq!(second.status, StatusCode::OK);
    assert_eq!(second.header("x-cache"), Some("HIT"));
    assert_eq!(second.header("content-type"), Some("application/json"));
    assert_eq!(second.text(), RESULT);

    // Whitespace around the query does not make it a different query.
    let padded = app.overpass(&format!("\n  {QUERY}\t\n")).await;
    assert_eq!(padded.header("x-cache"), Some("HIT"));
    assert_eq!(mock.hits(), 1, "exactly one upstream request");

    // What the upstream saw.
    let seen = &mock.requests()[0];
    assert_eq!(seen.method, "POST");
    assert_eq!(seen.path, "/api/interpreter");
    assert_eq!(seen.form("data").as_deref(), Some(QUERY));
    assert_eq!(seen.header("user-agent"), Some("hideandseek-test/1.0"));
    assert_eq!(
        seen.header("content-type"),
        Some("application/x-www-form-urlencoded")
    );
    assert!(seen
        .header("accept-encoding")
        .is_some_and(|v| v.contains("gzip")));

    // What is on disk: <sha256 of the trimmed query>.json + .meta.json.
    let (body_path, meta_path) = cache_paths(&app, QUERY);
    assert_eq!(std::fs::read_to_string(&body_path).unwrap(), RESULT);
    let meta = read_json(&meta_path);
    assert!(meta["fetchedAt"].as_u64().unwrap().abs_diff(unix_now()) < 60);
    assert_eq!(meta["empty"], false);
    assert_eq!(meta["endpoint"], mock.interpreter().as_str());
    assert_eq!(meta["query"], QUERY);
    assert_eq!(app.data_files("cache/overpass").len(), 2, "no temp files");

    // A different query is a different entry.
    let other = app.overpass("[out:json];node(1);out;").await;
    assert_eq!(other.header("x-cache"), Some("MISS"));
    assert_eq!(mock.hits(), 2);
    assert_eq!(app.data_files("cache/overpass").len(), 4);
}

#[tokio::test]
async fn cache_outlives_a_restart() {
    let mock = spawn_mock(|_| MockReply::json(RESULT)).await;
    let tmp = temp_dir();
    let endpoint = mock.interpreter();
    {
        let endpoint = endpoint.clone();
        let app = spawn_app_in(tmp.clone(), |c| c.overpass_endpoints = vec![endpoint]).await;
        assert_eq!(app.overpass(QUERY).await.header("x-cache"), Some("MISS"));
    }
    let app = spawn_app_in(tmp, |c| c.overpass_endpoints = vec![endpoint]).await;
    let reply = app.overpass(QUERY).await;
    assert_eq!(reply.header("x-cache"), Some("HIT"));
    assert_eq!(reply.text(), RESULT);
    assert_eq!(mock.hits(), 1);
}

#[tokio::test]
async fn concurrent_identical_requests_share_one_upstream_call() {
    let mock = spawn_mock(|_| MockReply::json(RESULT).after(Duration::from_millis(500))).await;
    let app = spawn_app(|config| config.overpass_endpoints = vec![mock.interpreter()]).await;

    let requests: Vec<_> = (0..8)
        .map(|_| {
            let request = app
                .http
                .post(app.url("/api/overpass"))
                .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                .body(form_body(QUERY));
            tokio::spawn(send(request))
        })
        .collect();
    for request in requests {
        let reply = request.await.unwrap();
        assert_eq!(reply.status, StatusCode::OK);
        assert_eq!(reply.header("x-cache"), Some("MISS"));
        assert_eq!(reply.text(), RESULT);
    }
    assert_eq!(mock.hits(), 1, "eight requests, one upstream call");
}

#[tokio::test]
async fn at_most_two_upstream_requests_run_at_once() {
    let mock = spawn_mock(|_| MockReply::json(RESULT).after(Duration::from_millis(300))).await;
    let app = spawn_app(|config| config.overpass_endpoints = vec![mock.interpreter()]).await;

    let requests: Vec<_> = (0..6)
        .map(|n| {
            let request = app
                .http
                .post(app.url("/api/overpass"))
                .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                .body(form_body(&format!("[out:json];node({n});out;")));
            tokio::spawn(send(request))
        })
        .collect();
    for request in requests {
        assert_eq!(request.await.unwrap().status, StatusCode::OK);
    }
    assert_eq!(mock.hits(), 6);
    assert_eq!(mock.max_concurrency(), 2);
}

#[tokio::test]
async fn failing_endpoint_is_skipped_for_the_next_one() {
    for failure in [502, 429, 504] {
        let bad = spawn_mock(move |_| MockReply::status(failure)).await;
        let good = spawn_mock(|_| MockReply::json(RESULT)).await;
        let app = spawn_app(|config| {
            config.overpass_endpoints = vec![bad.interpreter(), good.interpreter()];
        })
        .await;

        let reply = app.overpass(QUERY).await;
        assert_eq!(reply.status, StatusCode::OK, "after HTTP {failure}");
        assert_eq!(reply.header("x-cache"), Some("MISS"));
        assert_eq!(reply.text(), RESULT);
        assert_eq!(bad.hits(), 1);
        assert_eq!(good.hits(), 1);
        assert_eq!(bad.requests()[0].form("data").as_deref(), Some(QUERY));

        let (_, meta_path) = cache_paths(&app, QUERY);
        assert_eq!(
            read_json(&meta_path)["endpoint"],
            good.interpreter().as_str()
        );
        assert_eq!(app.overpass(QUERY).await.header("x-cache"), Some("HIT"));
        assert_eq!((bad.hits(), good.hits()), (1, 1));
    }
}

#[tokio::test]
async fn unreachable_endpoint_is_skipped_too() {
    let good = spawn_mock(|_| MockReply::json(RESULT)).await;
    let app = spawn_app(|config| {
        config.overpass_endpoints = vec![format!("{NOWHERE}/api/interpreter"), good.interpreter()];
    })
    .await;
    let reply = app.overpass(QUERY).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.text(), RESULT);
    assert_eq!(good.hits(), 1);
}

#[tokio::test]
async fn retries_in_rounds_until_an_endpoint_answers() {
    // Fails four times (two full rounds over two endpoints), then recovers.
    let down = Arc::new(AtomicBool::new(true));
    let first = spawn_mock(|_| MockReply::status(503)).await;
    let second = {
        let down = down.clone();
        spawn_mock(move |request| {
            if request.n >= 3 {
                down.store(false, Ordering::SeqCst);
            }
            if down.load(Ordering::SeqCst) {
                MockReply::status(504)
            } else {
                MockReply::json(RESULT)
            }
        })
        .await
    };
    let app = spawn_app(|config| {
        config.overpass_endpoints = vec![first.interpreter(), second.interpreter()];
        config.overpass_retry_base_ms = 150;
    })
    .await;

    let started = Instant::now();
    let reply = app.overpass(QUERY).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.header("x-cache"), Some("MISS"));
    assert_eq!((first.hits(), second.hits()), (3, 3));
    // Pauses of 1× and 2× the base between the rounds.
    assert!(started.elapsed() >= Duration::from_millis(450));
}

#[tokio::test]
async fn remark_reply_is_a_failure_and_never_cached() {
    let broken = Arc::new(AtomicBool::new(true));
    let mock = {
        let broken = broken.clone();
        spawn_mock(move |_| {
            if broken.load(Ordering::SeqCst) {
                MockReply::json(REMARK)
            } else {
                MockReply::json(RESULT)
            }
        })
        .await
    };
    let app = spawn_app(|config| config.overpass_endpoints = vec![mock.interpreter()]).await;

    // HTTP 200 from upstream, but it is an error report.
    let reply = app.overpass(QUERY).await;
    assert_eq!(reply.status, StatusCode::BAD_GATEWAY);
    assert_eq!(reply.error(), "upstream");
    assert_eq!(reply.header("x-cache"), None);
    let lines = error_lines(&reply);
    assert_eq!(lines.len(), 3, "one line per attempt: {lines:?}");
    assert!(
        lines
            .iter()
            .all(|line| line.contains("remark: runtime error: Query timed out")),
        "{lines:?}"
    );
    assert_eq!(mock.hits(), 3);
    assert!(
        app.data_files("cache/overpass").is_empty(),
        "nothing cached"
    );

    // So the next request asks again…
    let reply = app.overpass(QUERY).await;
    assert_eq!(reply.status, StatusCode::BAD_GATEWAY);
    assert_eq!(mock.hits(), 6);

    // …and gets the real result as soon as there is one.
    broken.store(false, Ordering::SeqCst);
    let reply = app.overpass(QUERY).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.header("x-cache"), Some("MISS"));
    assert_eq!(reply.text(), RESULT);
    assert_eq!(mock.hits(), 7);
    assert_eq!(app.overpass(QUERY).await.header("x-cache"), Some("HIT"));
    assert_eq!(mock.hits(), 7);
}

#[tokio::test]
async fn all_endpoints_failing_is_a_502_listing_every_attempt() {
    let erroring = spawn_mock(|_| MockReply::status(500)).await;
    let html = spawn_mock(|_| MockReply::text("text/html", "<html>rate limited</html>")).await;
    let truncated =
        spawn_mock(|_| MockReply::json(r#"{"version":0.6,"elements":[{"type":"node""#)).await;
    let app = spawn_app(|config| {
        config.overpass_endpoints = vec![
            erroring.interpreter(),
            html.interpreter(),
            truncated.interpreter(),
            format!("{NOWHERE}/api/interpreter"),
        ];
    })
    .await;

    let reply = app.overpass(QUERY).await;
    assert_eq!(reply.status, StatusCode::BAD_GATEWAY);
    assert_eq!(reply.header("content-type"), Some("application/json"));
    assert_eq!(reply.error(), "upstream");
    let lines = error_lines(&reply);
    assert_eq!(lines.len(), 12, "3 rounds × 4 endpoints: {lines:?}");
    let host = |mock: &Mock| mock.url.trim_start_matches("http://").to_owned();
    for round in lines.chunks(4) {
        assert_eq!(round[0], format!("{}: HTTP 500", host(&erroring)));
        assert_eq!(round[1], format!("{}: response is not JSON", host(&html)));
        assert!(
            round[2].starts_with(&format!("{}: response is not a valid", host(&truncated))),
            "{}",
            round[2]
        );
        assert!(
            round[3].starts_with("127.0.0.1:9: connection failed"),
            "{}",
            round[3]
        );
    }
    assert_eq!((erroring.hits(), html.hits(), truncated.hits()), (3, 3, 3));
    assert!(app.data_files("cache/overpass").is_empty());
}

#[tokio::test]
async fn query_rejected_by_every_endpoint_is_not_retried() {
    let a = spawn_mock(|_| MockReply::status(400)).await;
    let b = spawn_mock(|_| MockReply::status(400)).await;
    let app = spawn_app(|config| {
        config.overpass_endpoints = vec![a.interpreter(), b.interpreter()];
    })
    .await;

    let reply = app.overpass("this is not overpass ql").await;
    assert_eq!(reply.status, StatusCode::BAD_GATEWAY);
    assert_eq!(reply.error(), "upstream");
    let lines = error_lines(&reply);
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert!(lines.iter().all(|line| line.ends_with("HTTP 400")));
    assert_eq!((a.hits(), b.hits()), (1, 1), "one round is enough");
}

#[tokio::test]
async fn stale_entry_is_served_when_a_refresh_fails() {
    let mode = Arc::new(std::sync::Mutex::new("ok"));
    let mock = {
        let mode = mode.clone();
        spawn_mock(move |_| match *mode.lock().unwrap() {
            "ok" => MockReply::json(RESULT),
            "new" => MockReply::json(RESULT_2),
            _ => MockReply::status(503),
        })
        .await
    };
    let app = spawn_app(|config| config.overpass_endpoints = vec![mock.interpreter()]).await;

    assert_eq!(app.overpass(QUERY).await.header("x-cache"), Some("MISS"));
    assert_eq!(mock.hits(), 1);

    // Upstream goes down. The fresh entry keeps being served without asking…
    *mode.lock().unwrap() = "down";
    let reply = app.overpass(QUERY).await;
    assert_eq!(reply.header("x-cache"), Some("HIT"));
    assert_eq!(mock.hits(), 1);

    // …a forced refresh asks, fails, and falls back to the old data.
    for refresh in ["refresh=1", "refresh=true"] {
        let before = mock.hits();
        let reply = app
            .overpass_at(&format!("/api/overpass?{refresh}"), QUERY)
            .await;
        assert_eq!(reply.status, StatusCode::OK);
        assert_eq!(reply.header("x-cache"), Some("STALE"));
        assert_eq!(reply.header("content-type"), Some("application/json"));
        assert_eq!(reply.text(), RESULT);
        assert_eq!(mock.hits(), before + 3, "three rounds were tried");
    }
    // The failed refresh did not damage the entry.
    assert_eq!(app.overpass(QUERY).await.header("x-cache"), Some("HIT"));

    // Upstream is back with new data: the refresh replaces the entry.
    *mode.lock().unwrap() = "new";
    let reply = app.overpass_at("/api/overpass?refresh=1", QUERY).await;
    assert_eq!(reply.header("x-cache"), Some("MISS"));
    assert_eq!(reply.text(), RESULT_2);
    let reply = app.overpass(QUERY).await;
    assert_eq!(reply.header("x-cache"), Some("HIT"));
    assert_eq!(reply.text(), RESULT_2);

    // `refresh=0` is not a refresh.
    let before = mock.hits();
    let reply = app.overpass_at("/api/overpass?refresh=0", QUERY).await;
    assert_eq!(reply.header("x-cache"), Some("HIT"));
    assert_eq!(mock.hits(), before);
}

#[tokio::test]
async fn expired_entry_is_served_at_once_and_renewed_in_the_background() {
    let mock = spawn_mock(|request| {
        if request.n == 1 {
            MockReply::json(RESULT)
        } else {
            MockReply::json(RESULT_2).after(Duration::from_millis(1500))
        }
    })
    .await;
    let app = spawn_app(|config| config.overpass_endpoints = vec![mock.interpreter()]).await;
    assert_eq!(app.overpass(QUERY).await.text(), RESULT);

    // 29 days old: still fresh (the default TTL is 30 days).
    age_entry(&app, QUERY, 29 * DAY);
    let reply = app.overpass(QUERY).await;
    assert_eq!(reply.header("x-cache"), Some("HIT"));
    assert_eq!(mock.hits(), 1);

    // 31 days old: the old data, marked as such, without waiting for the
    // (slow) upstream…
    age_entry(&app, QUERY, 31 * DAY);
    let started = Instant::now();
    let reply = app.overpass(QUERY).await;
    assert!(started.elapsed() < Duration::from_millis(1000));
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.header("x-cache"), Some("STALE"));
    assert_eq!(reply.header("content-type"), Some("application/json"));
    assert_eq!(reply.text(), RESULT);
    // …and so is everybody else who asks while the renewal is under way.
    let reply = app.overpass(QUERY).await;
    assert_eq!(reply.header("x-cache"), Some("STALE"));
    assert_eq!(reply.text(), RESULT);

    // The renewal lands behind the scenes, after one upstream request.
    let (body_path, _) = cache_paths(&app, QUERY);
    eventually("the renewed entry", || {
        std::fs::read_to_string(&body_path).unwrap() == RESULT_2
    })
    .await;
    eventually("the renewed metadata", || {
        let (_, meta_path) = cache_paths(&app, QUERY);
        std::fs::read_to_string(meta_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .is_some_and(|meta| meta["fetchedAt"].as_u64().unwrap() > unix_now() - DAY)
    })
    .await;
    let reply = app.overpass(QUERY).await;
    assert_eq!(reply.header("x-cache"), Some("HIT"));
    assert_eq!(reply.text(), RESULT_2);
    assert_eq!(mock.hits(), 2);
}

#[tokio::test]
async fn failed_background_renewal_keeps_the_entry_and_is_not_repeated_at_once() {
    let up = Arc::new(AtomicBool::new(true));
    let mock = {
        let up = up.clone();
        spawn_mock(move |request| {
            if !up.load(Ordering::SeqCst) {
                MockReply::status(502)
            } else if request.n == 1 {
                MockReply::json(RESULT)
            } else {
                MockReply::json(RESULT_2)
            }
        })
        .await
    };
    let app = spawn_app(|config| config.overpass_endpoints = vec![mock.interpreter()]).await;
    assert_eq!(app.overpass(QUERY).await.text(), RESULT);

    // Expired and upstream down: the old data, and three rounds in the background.
    age_entry(&app, QUERY, 31 * DAY);
    up.store(false, Ordering::SeqCst);
    let reply = app.overpass(QUERY).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.header("x-cache"), Some("STALE"));
    assert_eq!(reply.text(), RESULT);
    eventually("the background renewal to give up", || mock.hits() == 4).await;

    // Asking again keeps getting the old data without bothering the upstream.
    for _ in 0..3 {
        let reply = app.overpass(QUERY).await;
        assert_eq!(reply.header("x-cache"), Some("STALE"));
        assert_eq!(reply.text(), RESULT);
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(mock.hits(), 4);

    // A forced refresh does ask, and falls back to the old data.
    let reply = app.overpass_at("/api/overpass?refresh=1", QUERY).await;
    assert_eq!(reply.header("x-cache"), Some("STALE"));
    assert_eq!(reply.text(), RESULT);
    assert_eq!(mock.hits(), 7);

    // Upstream back: a forced refresh replaces the entry.
    up.store(true, Ordering::SeqCst);
    let reply = app.overpass_at("/api/overpass?refresh=1", QUERY).await;
    assert_eq!(reply.header("x-cache"), Some("MISS"));
    assert_eq!(reply.text(), RESULT_2);
    let reply = app.overpass(QUERY).await;
    assert_eq!(reply.header("x-cache"), Some("HIT"));
    assert_eq!(reply.text(), RESULT_2);
    assert_eq!(mock.hits(), 8);
}

fn statuses(reply: &Reply) -> Vec<String> {
    reply.json()["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|result| result["status"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test]
async fn prefetch_fills_the_cache_in_the_background_and_reports_progress() {
    const SLOW: &str = "[out:json];node(1);out; // slow";
    const BROKEN: &str = "[out:json];node(2);out; // broken";
    let repaired = Arc::new(AtomicBool::new(false));
    let slow_hits = Arc::new(AtomicUsize::new(0));
    let mock = {
        let repaired = repaired.clone();
        let slow_hits = slow_hits.clone();
        spawn_mock(move |request| match request.form("data").as_deref() {
            Some(SLOW) => {
                slow_hits.fetch_add(1, Ordering::SeqCst);
                MockReply::json(RESULT_2).after(Duration::from_millis(600))
            }
            Some(BROKEN) if !repaired.load(Ordering::SeqCst) => MockReply::status(502),
            _ => MockReply::json(RESULT),
        })
        .await
    };
    let app = spawn_app(|config| config.overpass_endpoints = vec![mock.interpreter()]).await;
    assert_eq!(app.overpass(QUERY).await.header("x-cache"), Some("MISS"));

    // Cached already (also when padded), not cached yet, and one that will fail.
    let padded = format!("\n  {QUERY}\t");
    let body = json!({ "queries": [QUERY, SLOW, BROKEN, padded] });
    let started = Instant::now();
    let reply = app.post_json("/api/overpass/prefetch", &body).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert!(
        started.elapsed() < Duration::from_millis(500),
        "does not wait"
    );
    assert_eq!(statuses(&reply), ["cached", "pending", "pending", "cached"]);

    // Asking again reports progress; the failure is reported once, with its reason.
    let mut failure = None;
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let reply = app.post_json("/api/overpass/prefetch", &body).await;
        let now = statuses(&reply);
        if now[2] == "failed" {
            failure = Some(
                reply.json()["results"][2]["error"]
                    .as_str()
                    .unwrap()
                    .to_owned(),
            );
        }
        if now[1] == "cached" && failure.is_some() {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "prefetch did not settle: {now:?}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(failure.unwrap().contains("HTTP 502"));

    // The prefetched result is served from the cache, without the upstream.
    // (Counted per query: the broken one may be retried in the background.)
    let reply = app.overpass(SLOW).await;
    assert_eq!(reply.header("x-cache"), Some("HIT"));
    assert_eq!(reply.text(), RESULT_2);
    assert_eq!(slow_hits.load(Ordering::SeqCst), 1);

    // Once the upstream is repaired, asking again fetches what failed before.
    repaired.store(true, Ordering::SeqCst);
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let reply = app.post_json("/api/overpass/prefetch", &body).await;
        if statuses(&reply) == ["cached", "cached", "cached", "cached"] {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "the repaired query was not fetched"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(app.overpass(BROKEN).await.header("x-cache"), Some("HIT"));
}

#[tokio::test]
async fn prefetch_rejects_malformed_requests() {
    let mock = spawn_mock(|_| MockReply::json(RESULT)).await;
    let app = spawn_app(|config| config.overpass_endpoints = vec![mock.interpreter()]).await;

    for body in [
        json!({}),
        json!({ "queries": "not a list" }),
        json!({ "queries": [QUERY, ""] }),
        json!({ "queries": [QUERY, "   \n"] }),
        json!({ "queries": [1, 2] }),
        json!({ "queries": vec![QUERY; 257] }),
    ] {
        let reply = app.post_json("/api/overpass/prefetch", &body).await;
        assert!(
            reply.status == StatusCode::BAD_REQUEST
                || reply.status == StatusCode::UNPROCESSABLE_ENTITY,
            "{body}: {}",
            reply.status
        );
        assert!(!reply.error().is_empty());
    }
    // A cross-site form cannot start fetches: JSON is required.
    let reply = send(
        app.http
            .post(app.url("/api/overpass/prefetch"))
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body("queries=x"),
    )
    .await;
    assert_eq!(reply.status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(mock.hits(), 0, "nothing was fetched");

    // An empty list is fine and does nothing.
    let reply = app
        .post_json("/api/overpass/prefetch", &json!({ "queries": [] }))
        .await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.json(), json!({ "results": [] }));
}

#[tokio::test]
async fn ttl_zero_never_expires_entries() {
    let mock = spawn_mock(|_| MockReply::json(RESULT)).await;
    let app = spawn_app(|config| {
        config.overpass_endpoints = vec![mock.interpreter()];
        config.cache_ttl_days = 0;
    })
    .await;
    app.overpass(QUERY).await;
    age_entry(&app, QUERY, 5000 * DAY);
    assert_eq!(app.overpass(QUERY).await.header("x-cache"), Some("HIT"));
    assert_eq!(mock.hits(), 1);
}

#[tokio::test]
async fn empty_results_are_fresh_for_one_day_only() {
    let mock = spawn_mock(|_| MockReply::json(EMPTY_RESULT)).await;
    let app = spawn_app(|config| {
        config.overpass_endpoints = vec![mock.interpreter()];
        config.cache_ttl_days = 0; // even then
    })
    .await;

    let reply = app.overpass(QUERY).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.header("x-cache"), Some("MISS"));
    assert_eq!(reply.text(), EMPTY_RESULT);
    let (_, meta_path) = cache_paths(&app, QUERY);
    assert_eq!(read_json(&meta_path)["empty"], true);

    assert_eq!(app.overpass(QUERY).await.header("x-cache"), Some("HIT"));
    age_entry(&app, QUERY, DAY - 120);
    assert_eq!(app.overpass(QUERY).await.header("x-cache"), Some("HIT"));
    assert_eq!(mock.hits(), 1);

    age_entry(&app, QUERY, DAY + 120);
    assert_eq!(app.overpass(QUERY).await.header("x-cache"), Some("MISS"));
    assert_eq!(mock.hits(), 2);
}

#[tokio::test]
async fn slow_upstream_yields_202_and_a_follow_up_gets_the_result() {
    let mock = spawn_mock(|_| MockReply::json(RESULT).after(Duration::from_millis(2500))).await;
    let app = spawn_app(|config| {
        config.overpass_endpoints = vec![mock.interpreter()];
        config.overpass_wait_secs = 1;
    })
    .await;

    let started = Instant::now();
    let reply = app.overpass(QUERY).await;
    let waited = started.elapsed();
    assert_eq!(reply.status, StatusCode::ACCEPTED);
    assert_eq!(reply.json(), json!({ "pending": true }));
    assert_eq!(reply.header("retry-after"), Some("2"));
    assert_eq!(reply.header("x-cache"), None);
    assert!(
        waited >= Duration::from_millis(950) && waited < Duration::from_millis(2400),
        "{waited:?}"
    );

    // Re-sending the same query joins the running fetch instead of starting
    // another one, until the result is there.
    let mut polls = 0;
    let reply = loop {
        let reply = app.overpass(QUERY).await;
        polls += 1;
        if reply.status != StatusCode::ACCEPTED {
            break reply;
        }
        assert!(polls < 10, "never finished");
    };
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.header("x-cache"), Some("MISS"));
    assert_eq!(reply.text(), RESULT);
    assert!(started.elapsed() >= Duration::from_millis(2400));
    assert_eq!(mock.hits(), 1, "one fetch for all the polling");

    assert_eq!(app.overpass(QUERY).await.header("x-cache"), Some("HIT"));
    assert_eq!(mock.hits(), 1);
}

#[tokio::test]
async fn fetch_carries_on_after_the_client_gives_up() {
    let mock = spawn_mock(|_| MockReply::json(RESULT).after(Duration::from_millis(1000))).await;
    let app = spawn_app(|config| config.overpass_endpoints = vec![mock.interpreter()]).await;

    let impatient = app
        .http
        .post(app.url("/api/overpass"))
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(form_body(QUERY))
        .timeout(Duration::from_millis(200))
        .send()
        .await;
    assert!(impatient.is_err_and(|e| e.is_timeout()));

    // Nobody is waiting any more, yet the result ends up in the cache.
    let (_, meta_path) = cache_paths(&app, QUERY);
    let deadline = Instant::now() + Duration::from_secs(10);
    while !meta_path.exists() {
        assert!(
            Instant::now() < deadline,
            "the detached fetch never finished"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    let reply = app.overpass(QUERY).await;
    assert_eq!(reply.header("x-cache"), Some("HIT"));
    assert_eq!(reply.text(), RESULT);
    assert_eq!(mock.hits(), 1);
}

#[tokio::test]
async fn failure_nobody_waited_for_is_reported_to_the_next_poll() {
    // The fetch fails 1.6 s in; the only request gave up (202) after 1 s.
    let mock = spawn_mock(|_| MockReply::status(503).after(Duration::from_millis(1600))).await;
    let app = spawn_app(|config| {
        config.overpass_endpoints = vec![mock.interpreter()];
        config.overpass_wait_secs = 1;
        config.overpass_rounds = 1;
    })
    .await;

    assert_eq!(app.overpass(QUERY).await.status, StatusCode::ACCEPTED);
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert_eq!(mock.hits(), 1);

    // The poll that follows learns about the failure without a new fetch…
    let started = Instant::now();
    let reply = app.overpass(QUERY).await;
    assert_eq!(reply.status, StatusCode::BAD_GATEWAY);
    assert_eq!(reply.error(), "upstream");
    assert!(error_lines(&reply)[0].ends_with("HTTP 503"));
    assert!(started.elapsed() < Duration::from_millis(900));
    assert_eq!(mock.hits(), 1);

    // …exactly once: failures are not cached, the next request tries again.
    assert_eq!(app.overpass(QUERY).await.status, StatusCode::ACCEPTED);
    assert_eq!(mock.hits(), 2);
}

#[tokio::test]
async fn malformed_requests_are_rejected_without_bothering_upstream() {
    let mock = spawn_mock(|_| MockReply::json(RESULT)).await;
    let app = spawn_app(|config| config.overpass_endpoints = vec![mock.interpreter()]).await;
    let post = |body: String| {
        let app = &app;
        async move {
            send(
                app.http
                    .post(app.url("/api/overpass"))
                    .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                    .body(body),
            )
            .await
        }
    };

    for body in [
        "",
        "data=",
        "data=%20%0A%09",
        "query=node(1);out;",
        "nonsense",
    ] {
        let reply = post(body.to_owned()).await;
        assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{body:?}");
        assert_eq!(reply.error(), "bad_request", "{body:?}");
    }

    // 64 KiB is the limit for the whole body.
    let just_fits = format!("data={}", "a".repeat(64 * 1024 - 5));
    assert_eq!(post(just_fits).await.status, StatusCode::OK);
    let too_big = format!("data={}", "a".repeat(64 * 1024 - 4));
    let reply = post(too_big).await;
    assert_eq!(reply.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(reply.error(), "payload_too_large");

    let reply = app.get("/api/overpass").await;
    assert_eq!(reply.status, StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(reply.error(), "method_not_allowed");

    assert_eq!(mock.hits(), 1, "only the one valid query went upstream");
}

#[tokio::test]
async fn large_responses_are_gzip_compressed_for_clients_that_accept_it() {
    let big: Value = json!({
        "version": 0.6,
        "elements": (0..2000)
            .map(|id| json!({ "type": "node", "id": id, "lat": 52.5, "lon": 13.4 }))
            .collect::<Vec<_>>(),
    });
    let big = big.to_string();
    let mock = {
        let big = big.clone();
        spawn_mock(move |_| MockReply::json(big.clone())).await
    };
    let app = spawn_app(|config| config.overpass_endpoints = vec![mock.interpreter()]).await;

    for expected_cache in ["MISS", "HIT"] {
        // Raw view: the bytes on the wire are gzip and much smaller.
        let reply = send(
            app.http
                .post(app.url("/api/overpass"))
                .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                .header(header::ACCEPT_ENCODING, "gzip")
                .body(form_body(QUERY)),
        )
        .await;
        assert_eq!(reply.status, StatusCode::OK);
        assert_eq!(reply.header("x-cache"), Some(expected_cache));
        assert_eq!(reply.header("content-encoding"), Some("gzip"));
        assert_eq!(reply.header("content-type"), Some("application/json"));
        assert!(reply.body.starts_with(&[0x1f, 0x8b]), "gzip magic");
        assert!(reply.body.len() < big.len() / 4, "{}", reply.body.len());
    }

    // Decoded view: byte-identical to what upstream sent.
    let decoding = reqwest::Client::builder()
        .tls_backend_preconfigured(hideandseek_server::tls_client_config().unwrap())
        .no_proxy()
        .gzip(true)
        .build()
        .unwrap();
    let reply = send(
        decoding
            .post(app.url("/api/overpass"))
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(form_body(QUERY)),
    )
    .await;
    assert_eq!(reply.text(), big);

    // Without Accept-Encoding nothing is compressed.
    let reply = app.overpass(QUERY).await;
    assert_eq!(reply.header("content-encoding"), None);
    assert_eq!(reply.text(), big);
    assert_eq!(mock.hits(), 1);
}

#[tokio::test]
async fn hanging_endpoint_times_out_and_the_next_one_is_used() {
    let hanging = spawn_mock(|_| MockReply::json(RESULT).after(Duration::from_secs(30))).await;
    let good = spawn_mock(|_| MockReply::json(RESULT_2)).await;
    let app = spawn_app(|config| {
        config.overpass_endpoints = vec![hanging.interpreter(), good.interpreter()];
        config.overpass_request_timeout_secs = 1;
    })
    .await;

    let started = Instant::now();
    let reply = app.overpass(QUERY).await;
    let took = started.elapsed();
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.header("x-cache"), Some("MISS"));
    assert_eq!(reply.text(), RESULT_2);
    assert!(
        took >= Duration::from_millis(950) && took < Duration::from_secs(10),
        "{took:?}"
    );
    assert_eq!((hanging.hits(), good.hits()), (1, 1));
}
