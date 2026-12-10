//! The Nominatim proxy against a mock upstream.

mod common;

use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use axum::http::{header, StatusCode};
use common::*;
use serde_json::json;

const BERLIN: &str = r#"[{"place_id":1,"lat":"52.52","lon":"13.40","display_name":"Berlin, Deutschland","boundingbox":["52.3","52.7","13.0","13.8"]}]"#;
const PLACE: &str = r#"{"place_id":2,"display_name":"Alexanderplatz","address":{"city":"Berlin"}}"#;

const DAY: u64 = 86_400;

fn cache_dir(app: &TestApp) -> std::path::PathBuf {
    app.data_dir.join("cache").join("nominatim")
}

/// Pretend every Nominatim cache entry was fetched `age` seconds ago.
fn age_entries(app: &TestApp, age: u64) {
    for name in app.data_files("cache/nominatim") {
        if name.ends_with(".meta.json") {
            let path = cache_dir(app).join(name);
            let mut meta = read_json(&path);
            meta["fetchedAt"] = json!(unix_now() - age);
            std::fs::write(&path, meta.to_string()).unwrap();
        }
    }
}

#[tokio::test]
async fn second_identical_lookup_is_served_from_the_cache() {
    let mock = spawn_mock(|_| MockReply::json(BERLIN)).await;
    // A base URL with a path and a trailing slash, to check how it is joined.
    let app = spawn_app(|config| config.nominatim_url = format!("{}/geo/", mock.url)).await;

    let path = "/api/nominatim/search?q=Berlin%20Mitte&format=json&limit=5&addressdetails=1";
    let first = app.get(path).await;
    assert_eq!(first.status, StatusCode::OK);
    assert_eq!(first.header("x-cache"), Some("MISS"));
    assert_eq!(first.header("content-type"), Some("application/json"));
    assert_eq!(first.header("cache-control"), Some("no-store"));
    assert_eq!(first.header("x-content-type-options"), Some("nosniff"));
    assert_eq!(first.text(), BERLIN);

    let second = app.get(path).await;
    assert_eq!(second.status, StatusCode::OK);
    assert_eq!(second.header("x-cache"), Some("HIT"));
    assert_eq!(second.text(), BERLIN);

    // Same parameters in another order (or encoding) are the same lookup.
    let reordered = app
        .get("/api/nominatim/search?limit=5&addressdetails=1&format=json&q=Berlin+Mitte")
        .await;
    assert_eq!(reordered.header("x-cache"), Some("HIT"));
    assert_eq!(mock.hits(), 1);

    // The upstream got the query string verbatim on the right path.
    let seen = &mock.requests()[0];
    assert_eq!(seen.method, "GET");
    assert_eq!(seen.path, "/geo/search");
    assert_eq!(
        seen.query,
        "q=Berlin%20Mitte&format=json&limit=5&addressdetails=1"
    );
    assert_eq!(seen.header("user-agent"), Some("hideandseek-test/1.0"));
    assert_eq!(seen.header("accept-language"), None);

    // On disk: <sha256>.json + <sha256>.meta.json.
    let files = app.data_files("cache/nominatim");
    assert_eq!(files.len(), 2, "{files:?}");
    let key = files[0].strip_suffix(".json").unwrap();
    assert_eq!(key.len(), 64);
    assert_eq!(files[1], format!("{key}.meta.json"));
    assert_eq!(
        std::fs::read_to_string(cache_dir(&app).join(&files[0])).unwrap(),
        BERLIN
    );
    let meta = read_json(&cache_dir(&app).join(&files[1]));
    assert!(meta["fetchedAt"].as_u64().unwrap().abs_diff(unix_now()) < 60);
    assert_eq!(meta["empty"], false);
    assert_eq!(
        meta["endpoint"],
        format!("{}/geo/search", mock.url).as_str()
    );
    assert_eq!(
        meta["query"],
        "q=Berlin%20Mitte&format=json&limit=5&addressdetails=1"
    );

    // Other parameters, other endpoint: other entries.
    let other = app.get("/api/nominatim/search?q=Hamburg&format=json").await;
    assert_eq!(other.header("x-cache"), Some("MISS"));
    let reverse = app
        .get("/api/nominatim/reverse?q=Hamburg&format=json")
        .await;
    assert_eq!(reverse.header("x-cache"), Some("MISS"));
    assert_eq!(mock.requests()[2].path, "/geo/reverse");
    assert_eq!(mock.hits(), 3);
}

#[tokio::test]
async fn only_search_reverse_and_lookup_are_proxied() {
    let mock = spawn_mock(|_| MockReply::json(PLACE)).await;
    let app = spawn_app(|config| config.nominatim_url = mock.url.clone()).await;

    for endpoint in ["search", "reverse", "lookup"] {
        let reply = app
            .get(&format!("/api/nominatim/{endpoint}?format=json&x=1"))
            .await;
        assert_eq!(reply.status, StatusCode::OK, "{endpoint}");
        assert_eq!(reply.text(), PLACE);
    }
    assert_eq!(
        mock.requests()
            .iter()
            .map(|r| r.path.as_str())
            .collect::<Vec<_>>(),
        ["/search", "/reverse", "/lookup"]
    );

    for path in [
        "/api/nominatim/details?place_id=1",
        "/api/nominatim/status",
        "/api/nominatim/Search?q=x",
        "/api/nominatim/search.php?q=x",
        "/api/nominatim/search%2F..%2Fdetails?q=x",
        "/api/nominatim/..%2Fadmin?q=x",
        "/api/nominatim/%ff?q=x",
        "/api/nominatim/search/extra?q=x",
        "/api/nominatim/?q=x",
        "/api/nominatim?q=x",
    ] {
        let reply = app.get(path).await;
        assert_eq!(reply.status, StatusCode::NOT_FOUND, "{path}");
        assert_eq!(reply.error(), "not_found", "{path}");
    }
    assert_eq!(mock.hits(), 3, "nothing else went upstream");

    let reply = send(app.http.post(app.url("/api/nominatim/search?q=x"))).await;
    assert_eq!(reply.status, StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(reply.error(), "method_not_allowed");
    assert_eq!(mock.hits(), 3);
}

#[tokio::test]
async fn accept_language_is_forwarded_and_part_of_the_cache_key() {
    let mock = spawn_mock(|request| {
        // Answer in the requested language, like Nominatim does.
        let language = request.header("accept-language").unwrap_or("none");
        MockReply::json(json!([{ "display_name": language }]).to_string())
    })
    .await;
    let app = spawn_app(|config| config.nominatim_url = mock.url.clone()).await;
    let lookup = |language: Option<&'static str>| {
        let app = &app;
        async move {
            let mut request = app
                .http
                .get(app.url("/api/nominatim/search?q=Köln&format=json"));
            if let Some(language) = language {
                request = request.header(header::ACCEPT_LANGUAGE, language);
            }
            send(request).await
        }
    };

    let german = lookup(Some("de-DE,de;q=0.9")).await;
    assert_eq!(german.header("x-cache"), Some("MISS"));
    assert_eq!(german.json()[0]["display_name"], "de-DE,de;q=0.9");

    let english = lookup(Some("en")).await;
    assert_eq!(english.header("x-cache"), Some("MISS"));
    assert_eq!(english.json()[0]["display_name"], "en");

    let plain = lookup(None).await;
    assert_eq!(plain.header("x-cache"), Some("MISS"));
    assert_eq!(plain.json()[0]["display_name"], "none");

    // Each language has its own entry.
    let german = lookup(Some("de-DE,de;q=0.9")).await;
    assert_eq!(german.header("x-cache"), Some("HIT"));
    assert_eq!(german.json()[0]["display_name"], "de-DE,de;q=0.9");
    let english = lookup(Some("en")).await;
    assert_eq!(english.header("x-cache"), Some("HIT"));
    assert_eq!(english.json()[0]["display_name"], "en");
    assert_eq!(lookup(None).await.header("x-cache"), Some("HIT"));
    assert_eq!(mock.hits(), 3);

    // Overlong headers are cut down to 64 characters before use.
    let long = "en-US,en;q=0.9,de;q=0.8,fr;q=0.7,es;q=0.6,it;q=0.5,nl;q=0.4,pt;q=0.3,sv;q=0.2";
    let reply = lookup(Some(long)).await;
    assert_eq!(reply.header("x-cache"), Some("MISS"));
    let forwarded = mock.requests()[3]
        .header("accept-language")
        .unwrap()
        .to_owned();
    assert!(forwarded.len() <= 64, "{forwarded}");
    assert!(long.starts_with(&forwarded));
    assert_eq!(
        forwarded,
        "en-US,en;q=0.9,de;q=0.8,fr;q=0.7,es;q=0.6,it;q=0.5,nl;q=0.4"
    );
}

#[tokio::test]
async fn upstream_requests_keep_the_minimum_interval() {
    const INTERVAL: Duration = Duration::from_millis(400);
    let mock = spawn_mock(|_| MockReply::json(BERLIN)).await;
    let app = spawn_app(|config| {
        config.nominatim_url = mock.url.clone();
        config.nominatim_min_interval_ms = INTERVAL.as_millis() as u64;
    })
    .await;

    // One answer is already in the cache.
    let primed = "/api/nominatim/search?q=primed&format=json";
    assert_eq!(app.get(primed).await.header("x-cache"), Some("MISS"));

    // Four different lookups at once…
    let started = Instant::now();
    let lookups: Vec<_> = (0..4)
        .map(|n| {
            let request = app
                .http
                .get(app.url(&format!("/api/nominatim/search?q=place{n}&format=json")));
            tokio::spawn(send(request))
        })
        .collect();

    // …and while those are queueing, the cached answer must not wait in line.
    tokio::time::sleep(Duration::from_millis(100)).await;
    let cached_started = Instant::now();
    let cached = app.get(primed).await;
    assert_eq!(cached.header("x-cache"), Some("HIT"));
    assert!(
        cached_started.elapsed() < INTERVAL,
        "a cache hit took {:?}",
        cached_started.elapsed()
    );
    assert!(lookups.iter().any(|lookup| !lookup.is_finished()));

    for lookup in lookups {
        let reply = lookup.await.unwrap();
        assert_eq!(reply.status, StatusCode::OK);
        assert_eq!(reply.header("x-cache"), Some("MISS"));
    }
    assert!(started.elapsed() >= INTERVAL * 3);

    // A later lookup still keeps its distance from the last one.
    let reply = app.get("/api/nominatim/search?q=later&format=json").await;
    assert_eq!(reply.header("x-cache"), Some("MISS"));

    // The upstream saw them one by one, spaced out (allowing for some jitter
    // between our clock and the mock's).
    let arrivals: Vec<Instant> = mock.requests().iter().map(|r| r.at).collect();
    assert_eq!(arrivals.len(), 6);
    for pair in arrivals.windows(2) {
        let gap = pair[1] - pair[0];
        assert!(
            gap >= INTERVAL - Duration::from_millis(100),
            "requests only {gap:?} apart"
        );
    }
    assert_eq!(mock.max_concurrency(), 1);
}

#[tokio::test]
async fn identical_lookups_queued_together_cause_one_upstream_request() {
    let mock = spawn_mock(|_| MockReply::json(BERLIN).after(Duration::from_millis(300))).await;
    let app = spawn_app(|config| config.nominatim_url = mock.url.clone()).await;

    let lookups: Vec<_> = (0..5)
        .map(|_| {
            let request = app
                .http
                .get(app.url("/api/nominatim/search?q=Berlin&format=json"));
            tokio::spawn(send(request))
        })
        .collect();
    let mut verdicts = Vec::new();
    for lookup in lookups {
        let reply = lookup.await.unwrap();
        assert_eq!(reply.status, StatusCode::OK);
        assert_eq!(reply.text(), BERLIN);
        verdicts.push(reply.header("x-cache").unwrap().to_owned());
    }
    verdicts.sort();
    assert_eq!(verdicts, ["HIT", "HIT", "HIT", "HIT", "MISS"]);
    assert_eq!(mock.hits(), 1);
}

#[tokio::test]
async fn upstream_failures_are_502_and_not_cached() {
    let mode = Arc::new(std::sync::Mutex::new("error"));
    let mock = {
        let mode = mode.clone();
        spawn_mock(move |_| match *mode.lock().unwrap() {
            "error" => MockReply::status(503),
            "xml" => MockReply::text(
                "text/xml",
                "<?xml version=\"1.0\"?><reversegeocode></reversegeocode>",
            ),
            "broken" => MockReply::json("[{\"place_id\":1"),
            _ => MockReply::json(PLACE),
        })
        .await
    };
    let app = spawn_app(|config| config.nominatim_url = mock.url.clone()).await;
    let host = mock.url.trim_start_matches("http://").to_owned();
    let path = "/api/nominatim/reverse?lat=52.5&lon=13.4&format=json";

    for (upstream, message) in [
        ("error", format!("{host}: HTTP 503")),
        ("xml", format!("{host}: response is not valid JSON")),
        ("broken", format!("{host}: response is not valid JSON")),
    ] {
        *mode.lock().unwrap() = upstream;
        let reply = app.get(path).await;
        assert_eq!(reply.status, StatusCode::BAD_GATEWAY, "{upstream}");
        assert_eq!(reply.header("x-cache"), None);
        assert_eq!(reply.error(), "upstream");
        assert_eq!(reply.json()["message"], message.as_str());
    }
    assert_eq!(mock.hits(), 3, "one attempt each, no retries");
    assert!(app.data_files("cache/nominatim").is_empty());

    *mode.lock().unwrap() = "ok";
    let reply = app.get(path).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.header("x-cache"), Some("MISS"));
    assert_eq!(reply.text(), PLACE);
    assert_eq!(app.get(path).await.header("x-cache"), Some("HIT"));
    assert_eq!(mock.hits(), 4);
}

#[tokio::test]
async fn unreachable_upstream_is_a_502() {
    // The default test configuration points at a closed port.
    let app = spawn_app(|_| {}).await;
    let reply = app.get("/api/nominatim/search?q=x&format=json").await;
    assert_eq!(reply.status, StatusCode::BAD_GATEWAY);
    assert_eq!(reply.error(), "upstream");
    let message = reply.json()["message"].as_str().unwrap().to_owned();
    assert!(
        message.starts_with("127.0.0.1:9: connection failed"),
        "{message}"
    );
}

#[tokio::test]
async fn expired_entry_is_served_at_once_and_renewed_in_the_background() {
    let up = Arc::new(AtomicBool::new(true));
    let mock = {
        let up = up.clone();
        spawn_mock(move |request| {
            if !up.load(Ordering::SeqCst) {
                MockReply::status(500)
            } else if request.n == 1 {
                MockReply::json(BERLIN)
            } else {
                MockReply::json(PLACE).after(Duration::from_millis(1500))
            }
        })
        .await
    };
    let app = spawn_app(|config| config.nominatim_url = mock.url.clone()).await;
    let path = "/api/nominatim/search?q=Berlin&format=json";
    let other = "/api/nominatim/search?q=Potsdam&format=json";
    assert_eq!(app.get(path).await.text(), BERLIN);

    age_entries(&app, 29 * DAY);
    assert_eq!(app.get(path).await.header("x-cache"), Some("HIT"));
    assert_eq!(mock.hits(), 1);

    // Expired and upstream down: the old answer, marked STALE, and one
    // attempt to renew it in the background…
    age_entries(&app, 31 * DAY);
    up.store(false, Ordering::SeqCst);
    let reply = app.get(path).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.header("x-cache"), Some("STALE"));
    assert_eq!(reply.header("content-type"), Some("application/json"));
    assert_eq!(reply.text(), BERLIN);
    eventually("the background renewal", || mock.hits() == 2).await;
    // …which is not repeated on every request.
    for _ in 0..3 {
        let reply = app.get(path).await;
        assert_eq!(reply.header("x-cache"), Some("STALE"));
        assert_eq!(reply.text(), BERLIN);
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(mock.hits(), 2);

    // Upstream back (but slow): another expired entry is answered at once and
    // renewed behind the scenes.
    up.store(true, Ordering::SeqCst);
    assert_eq!(app.get(other).await.header("x-cache"), Some("MISS"));
    assert_eq!(mock.hits(), 3);
    age_entries(&app, 31 * DAY);
    let started = Instant::now();
    let reply = app.get(other).await;
    assert!(started.elapsed() < Duration::from_millis(1000));
    assert_eq!(reply.header("x-cache"), Some("STALE"));
    assert_eq!(reply.text(), PLACE);
    let renewed = async {
        while app.get(other).await.header("x-cache") != Some("HIT") {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), renewed)
        .await
        .expect("the entry is renewed in the background");
    assert_eq!(mock.hits(), 4);
}

#[tokio::test]
async fn empty_answers_are_fresh_for_one_day_only() {
    let mock = spawn_mock(|request| {
        if request.path.ends_with("/reverse") {
            // What Nominatim says (with HTTP 200) for a point in the sea.
            MockReply::json(r#"{"error":"Unable to geocode"}"#)
        } else {
            MockReply::json("[]")
        }
    })
    .await;
    let app = spawn_app(|config| config.nominatim_url = mock.url.clone()).await;
    let search = "/api/nominatim/search?q=Nirgendwo&format=json";
    let reverse = "/api/nominatim/reverse?lat=0&lon=0&format=json";

    let reply = app.get(search).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.text(), "[]");
    let reply = app.get(reverse).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.json(), json!({ "error": "Unable to geocode" }));
    for name in app.data_files("cache/nominatim") {
        if name.ends_with(".meta.json") {
            assert_eq!(read_json(&cache_dir(&app).join(name))["empty"], true);
        }
    }

    age_entries(&app, DAY - 120);
    assert_eq!(app.get(search).await.header("x-cache"), Some("HIT"));
    assert_eq!(app.get(reverse).await.header("x-cache"), Some("HIT"));
    assert_eq!(mock.hits(), 2);

    age_entries(&app, DAY + 120);
    assert_eq!(app.get(search).await.header("x-cache"), Some("MISS"));
    assert_eq!(app.get(reverse).await.header("x-cache"), Some("MISS"));
    assert_eq!(mock.hits(), 4);
}

#[tokio::test]
async fn overlong_query_strings_are_refused() {
    let mock = spawn_mock(|_| MockReply::json(BERLIN)).await;
    let app = spawn_app(|config| config.nominatim_url = mock.url.clone()).await;

    // "q=" + 2046 characters = 2048 bytes: the longest allowed.
    let fits = format!("/api/nominatim/search?q={}", "a".repeat(2046));
    assert_eq!(app.get(&fits).await.status, StatusCode::OK);
    assert_eq!(mock.requests()[0].query.len(), 2048);

    let too_long = format!("/api/nominatim/search?q={}", "a".repeat(2047));
    let reply = app.get(&too_long).await;
    assert_eq!(reply.status, StatusCode::URI_TOO_LONG);
    assert_eq!(reply.error(), "query_too_long");
    assert_eq!(mock.hits(), 1);

    // No query string at all is passed through as such.
    let reply = app.get("/api/nominatim/search").await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(mock.requests()[1].query, "");
}

#[tokio::test]
async fn hanging_upstream_times_out_with_a_502() {
    let mock = spawn_mock(|_| MockReply::json(BERLIN).after(Duration::from_secs(30))).await;
    let app = spawn_app(|config| {
        config.nominatim_url = mock.url.clone();
        config.nominatim_request_timeout_secs = 1;
    })
    .await;

    let started = Instant::now();
    let reply = app.get("/api/nominatim/search?q=slow&format=json").await;
    let took = started.elapsed();
    assert_eq!(reply.status, StatusCode::BAD_GATEWAY);
    assert_eq!(reply.error(), "upstream");
    assert!(reply.json()["message"]
        .as_str()
        .unwrap()
        .ends_with(": timed out"));
    assert!(
        took >= Duration::from_millis(950) && took < Duration::from_secs(10),
        "{took:?}"
    );
}
