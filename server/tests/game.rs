//! The shared game: create, login, read/write state, long-poll, reset.

mod common;

use std::time::{Duration, Instant};

use axum::http::{header, StatusCode};
use common::*;
use serde_json::{json, Value};

const STATE_PATH: &str = "/api/game/state";

/// Create a game and return `(token, id)`.
async fn create_game(app: &TestApp, name: &str, password: &str, state: Value) -> (String, String) {
    let reply = app
        .post_json(
            "/api/game",
            &json!({ "name": name, "password": password, "state": state }),
        )
        .await;
    assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.text());
    let body = reply.json();
    (
        body["token"].as_str().unwrap().to_owned(),
        body["id"].as_str().unwrap().to_owned(),
    )
}

fn is_hex(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[tokio::test]
async fn game_lifecycle() {
    let app = spawn_app(|_| {}).await;

    // Nothing there yet.
    let status = app.get("/api/status").await;
    assert_eq!(status.status, StatusCode::OK);
    assert_eq!(
        status.json(),
        json!({ "ok": true, "game": null, "authed": false })
    );
    assert_eq!(status.header("cache-control"), Some("no-store"));
    assert_eq!(app.get(STATE_PATH).await.error(), "no_game");
    let login = app
        .post_json("/api/game/login", &json!({ "password": "x" }))
        .await;
    assert_eq!(login.status, StatusCode::NOT_FOUND);
    assert_eq!(login.error(), "no_game");
    let put = app
        .put_json(
            STATE_PATH,
            Some("whatever"),
            &json!({ "baseVersion": 1, "state": {} }),
        )
        .await;
    assert_eq!(put.status, StatusCode::NOT_FOUND);
    assert_eq!(put.error(), "no_game");

    // Create.
    let created = app
        .post_json(
            "/api/game",
            &json!({ "name": "  Berlin Game ", "password": "hunter2", "state": { "zones": [1] } }),
        )
        .await;
    assert_eq!(created.status, StatusCode::CREATED);
    let created = created.json();
    let token = created["token"].as_str().unwrap().to_owned();
    let id = created["id"].as_str().unwrap().to_owned();
    assert_eq!(token.len(), 64, "32 random bytes, hex");
    assert!(is_hex(&token));
    assert!(id.len() >= 12 && is_hex(&id));
    assert_eq!(created["name"], "Berlin Game");
    assert_eq!(created["version"], 1);

    // A second game is refused, whatever it looks like.
    let dup = app
        .post_json(
            "/api/game",
            &json!({ "name": "Other", "password": "pw", "state": {} }),
        )
        .await;
    assert_eq!(dup.status, StatusCode::CONFLICT);
    assert_eq!(dup.error(), "game_exists");

    // Status: public metadata only.
    let status = app.get("/api/status").await.json();
    assert_eq!(status["authed"], false);
    let game = status["game"].as_object().unwrap();
    let mut keys: Vec<&str> = game.keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        [
            "createdAt",
            "id",
            "mapVersion",
            "name",
            "updatedAt",
            "version"
        ]
    );
    assert_eq!(game["id"], id.as_str());
    assert_eq!(game["name"], "Berlin Game");
    assert_eq!(game["version"], 1);
    let created_at = game["createdAt"].as_u64().unwrap();
    assert!(created_at.abs_diff(unix_now()) < 60);
    assert_eq!(game["updatedAt"], created_at);
    assert_eq!(
        app.get_as("/api/status", &token).await.json()["authed"],
        true
    );
    assert_eq!(
        app.get_as("/api/status", "deadbeef").await.json()["authed"],
        false
    );

    // Login.
    let wrong = app
        .post_json("/api/game/login", &json!({ "password": "hunter3" }))
        .await;
    assert_eq!(wrong.status, StatusCode::UNAUTHORIZED);
    assert_eq!(wrong.error(), "bad_password");
    let empty = app
        .post_json("/api/game/login", &json!({ "password": "" }))
        .await;
    assert_eq!(empty.status, StatusCode::UNAUTHORIZED);
    assert_eq!(empty.error(), "bad_password");
    let right = app
        .post_json("/api/game/login", &json!({ "password": "hunter2" }))
        .await;
    assert_eq!(right.status, StatusCode::OK);
    assert_eq!(
        right.json(),
        json!({ "token": token, "id": id, "name": "Berlin Game", "version": 1 })
    );

    // Reading the state needs the token.
    let anonymous = app.get(STATE_PATH).await;
    assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED);
    assert_eq!(anonymous.error(), "unauthorized");
    let intruder = app.get_as(STATE_PATH, &"0".repeat(64)).await;
    assert_eq!(intruder.status, StatusCode::UNAUTHORIZED);
    assert_eq!(intruder.error(), "unauthorized");
    let state = app.get_as(STATE_PATH, &token).await;
    assert_eq!(state.status, StatusCode::OK);
    assert_eq!(
        state.json(),
        json!({ "id": id, "name": "Berlin Game", "version": 1, "state": { "zones": [1] } })
    );

    // Writing too.
    let new_state = json!({ "zones": [1, 2], "note": "höhö" });
    let update = json!({ "baseVersion": 1, "state": new_state });
    let anonymous = app.put_json(STATE_PATH, None, &update).await;
    assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED);
    assert_eq!(anonymous.error(), "unauthorized");
    let put = app.put_json(STATE_PATH, Some(&token), &update).await;
    assert_eq!(put.status, StatusCode::OK);
    assert_eq!(put.json(), json!({ "version": 2 }));
    let state = app.get_as(STATE_PATH, &token).await.json();
    assert_eq!(state["version"], 2);
    assert_eq!(state["state"], new_state);

    // A write based on an outdated version is rejected and told the truth.
    let conflict = app
        .put_json(
            STATE_PATH,
            Some(&token),
            &json!({ "baseVersion": 1, "state": { "zones": [9] } }),
        )
        .await;
    assert_eq!(conflict.status, StatusCode::CONFLICT);
    let conflict = conflict.json();
    assert_eq!(conflict["error"], "conflict");
    assert!(conflict["message"].is_string());
    assert_eq!(conflict["version"], 2);
    assert_eq!(conflict["state"], new_state);
    assert_eq!(app.get_as(STATE_PATH, &token).await.json()["version"], 2);

    // Writing what is already there changes nothing (key order is irrelevant)…
    let same = json!({ "note": "höhö", "zones": [1, 2] });
    let put = app
        .put_json(
            STATE_PATH,
            Some(&token),
            &json!({ "baseVersion": 2, "state": same }),
        )
        .await;
    assert_eq!(put.status, StatusCode::OK);
    assert_eq!(put.json(), json!({ "version": 2 }));
    // …even when the client's version is behind (a retried PUT).
    let put = app
        .put_json(
            STATE_PATH,
            Some(&token),
            &json!({ "baseVersion": 1, "state": same }),
        )
        .await;
    assert_eq!(put.status, StatusCode::OK);
    assert_eq!(put.json(), json!({ "version": 2 }));
    assert_eq!(app.get("/api/status").await.json()["game"]["version"], 2);

    // And on it goes.
    let put = app
        .put_json(
            STATE_PATH,
            Some(&token),
            &json!({ "baseVersion": 2, "state": {} }),
        )
        .await;
    assert_eq!(put.json(), json!({ "version": 3 }));

    // On disk: one file, a real password hash, nothing left over.
    assert_eq!(
        app.data_files(""),
        ["archive", "cache", "game.json", "presets"]
    );
    let stored = read_json(&app.data_dir.join("game.json"));
    assert_eq!(stored["version"], 3);
    assert_eq!(stored["token"], token.as_str());
    assert!(stored["passwordHash"]
        .as_str()
        .unwrap()
        .starts_with("$argon2id$"));
    assert!(!std::fs::read_to_string(app.data_dir.join("game.json"))
        .unwrap()
        .contains("hunter2"));
}

#[tokio::test]
async fn invalid_game_input_is_rejected() {
    let app = spawn_app(|_| {}).await;
    let create = |body: Value| {
        let app = &app;
        async move { app.post_json("/api/game", &body).await }
    };

    for (body, code) in [
        (
            json!({ "name": "", "password": "pw", "state": {} }),
            "invalid_name",
        ),
        (
            json!({ "name": "   ", "password": "pw", "state": {} }),
            "invalid_name",
        ),
        (
            json!({ "name": "x".repeat(61), "password": "pw", "state": {} }),
            "invalid_name",
        ),
        (
            json!({ "name": "a\u{0007}b", "password": "pw", "state": {} }),
            "invalid_name",
        ),
        (
            json!({ "name": "ok", "password": "", "state": {} }),
            "invalid_password",
        ),
        (
            json!({ "name": "ok", "password": "p".repeat(201), "state": {} }),
            "invalid_password",
        ),
        (
            json!({ "name": "ok", "password": "pw", "state": [1, 2] }),
            "invalid_state",
        ),
        (
            json!({ "name": "ok", "password": "pw", "state": "text" }),
            "invalid_state",
        ),
        (
            json!({ "name": "ok", "password": "pw", "state": null }),
            "invalid_state",
        ),
        (json!({ "name": "ok", "password": "pw" }), "bad_request"),
        (
            json!({ "name": 5, "password": "pw", "state": {} }),
            "bad_request",
        ),
        (json!("not an object"), "bad_request"),
    ] {
        let reply = create(body.clone()).await;
        assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(reply.error(), code, "{body}");
        assert!(reply.json()["message"].is_string());
    }

    // JSON must be declared as JSON (this is the CSRF barrier)…
    let valid = json!({ "name": "ok", "password": "pw", "state": {} }).to_string();
    for content_type in [
        None,
        Some("text/plain"),
        Some("application/x-www-form-urlencoded"),
    ] {
        let mut request = app.http.post(app.url("/api/game")).body(valid.clone());
        if let Some(content_type) = content_type {
            request = request.header(header::CONTENT_TYPE, content_type);
        }
        let reply = send(request).await;
        assert_eq!(
            reply.status,
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "{content_type:?}"
        );
        assert_eq!(reply.error(), "unsupported_media_type");
    }
    // …and must be JSON.
    let reply = send(
        app.http
            .post(app.url("/api/game"))
            .header(header::CONTENT_TYPE, "application/json")
            .body("{\"name\": "),
    )
    .await;
    assert_eq!(reply.status, StatusCode::BAD_REQUEST);
    assert_eq!(reply.error(), "bad_request");

    // None of that created a game. The longest allowed values do.
    assert_eq!(app.get("/api/status").await.json()["game"], Value::Null);
    let reply = create(json!({
        "name": "ä".repeat(60),
        "password": "ö".repeat(200),
        "state": {},
    }))
    .await;
    assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.text());
    let token = reply.json()["token"].as_str().unwrap().to_owned();
    let login = app
        .post_json("/api/game/login", &json!({ "password": "ö".repeat(200) }))
        .await;
    assert_eq!(login.status, StatusCode::OK);

    // State updates are validated the same way.
    let put = |body: Value| {
        let (app, token) = (&app, &token);
        async move { app.put_json(STATE_PATH, Some(token), &body).await }
    };
    let reply = put(json!({ "baseVersion": 1, "state": [] })).await;
    assert_eq!(reply.status, StatusCode::BAD_REQUEST);
    assert_eq!(reply.error(), "invalid_state");
    let reply = put(json!({ "state": {} })).await;
    assert_eq!(reply.status, StatusCode::BAD_REQUEST);
    assert_eq!(reply.error(), "bad_request");
    let reply = put(json!({ "baseVersion": -1, "state": {} })).await;
    assert_eq!(reply.status, StatusCode::BAD_REQUEST);

    // 1 MiB of state is the limit…
    let big = json!({ "baseVersion": 1, "state": { "k": "x".repeat(1024 * 1024) } });
    let reply = put(big).await;
    assert_eq!(reply.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(reply.error(), "state_too_large");
    // …2 MiB of request body the other one…
    let huge = json!({ "baseVersion": 1, "state": { "k": "x".repeat(2 * 1024 * 1024) } });
    let reply = put(huge).await;
    assert_eq!(reply.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(reply.error(), "payload_too_large");
    // …and just under 1 MiB is fine.
    let fits = json!({ "k": "x".repeat(1024 * 1024 - 8) });
    let reply = put(json!({ "baseVersion": 1, "state": fits })).await;
    assert_eq!(reply.status, StatusCode::OK, "{}", reply.text());
    assert_eq!(reply.json(), json!({ "version": 2 }));
    assert_eq!(app.get_as(STATE_PATH, &token).await.json()["state"], fits);

    // Query parameters must be numbers.
    let reply = app.get_as(&format!("{STATE_PATH}?since=abc"), &token).await;
    assert_eq!(reply.status, StatusCode::BAD_REQUEST);
    assert_eq!(reply.error(), "bad_request");
}

#[tokio::test]
async fn long_poll_answers_204_when_nothing_changes() {
    let app = spawn_app(|_| {}).await;
    let (token, _) = create_game(&app, "Poll", "pw", json!({ "a": 1 })).await;

    // Without `since`, or with an older one, the state comes back at once.
    let started = Instant::now();
    let reply = app
        .get_as(&format!("{STATE_PATH}?since=0&wait=20"), &token)
        .await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.json()["version"], 1);
    assert!(started.elapsed() < Duration::from_secs(5));

    // Up to date and not willing to wait: 204 immediately.
    let started = Instant::now();
    let reply = app.get_as(&format!("{STATE_PATH}?since=1"), &token).await;
    assert_eq!(reply.status, StatusCode::NO_CONTENT);
    assert!(reply.body.is_empty());
    assert!(started.elapsed() < Duration::from_millis(900));

    // Up to date and waiting: 204 after the wait.
    let started = Instant::now();
    let reply = app
        .get_as(&format!("{STATE_PATH}?since=1&wait=1"), &token)
        .await;
    let elapsed = started.elapsed();
    assert_eq!(reply.status, StatusCode::NO_CONTENT);
    assert!(reply.body.is_empty());
    assert!(
        elapsed >= Duration::from_millis(950) && elapsed < Duration::from_secs(10),
        "{elapsed:?}"
    );

    // The wait is no way around authentication.
    let reply = app
        .get_as(&format!("{STATE_PATH}?since=1&wait=5"), "wrong")
        .await;
    assert_eq!(reply.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn long_poll_wakes_up_on_a_write_from_another_client() {
    let app = spawn_app(|_| {}).await;
    let (token, id) = create_game(&app, "Poll", "pw", json!({ "a": 1 })).await;

    let started = Instant::now();
    let waiter = {
        let request = app
            .http
            .get(app.url(&format!("{STATE_PATH}?since=1&wait=25")))
            .bearer_auth(&token);
        tokio::spawn(send(request))
    };
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(!waiter.is_finished(), "the long-poll must still be waiting");

    let put = app
        .put_json(
            STATE_PATH,
            Some(&token),
            &json!({ "baseVersion": 1, "state": { "a": 2 } }),
        )
        .await;
    assert_eq!(put.status, StatusCode::OK);

    let reply = tokio::time::timeout(Duration::from_secs(5), waiter)
        .await
        .expect("the long-poll must wake up promptly")
        .unwrap();
    let elapsed = started.elapsed();
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(
        reply.json(),
        json!({ "id": id, "name": "Poll", "version": 2, "state": { "a": 2 } })
    );
    assert!(elapsed >= Duration::from_millis(400), "{elapsed:?}");

    // A write that changes nothing must not wake anybody.
    let waiter = {
        let request = app
            .http
            .get(app.url(&format!("{STATE_PATH}?since=2&wait=2")))
            .bearer_auth(&token);
        tokio::spawn(send(request))
    };
    tokio::time::sleep(Duration::from_millis(300)).await;
    let put = app
        .put_json(
            STATE_PATH,
            Some(&token),
            &json!({ "baseVersion": 2, "state": { "a": 2 } }),
        )
        .await;
    assert_eq!(put.json(), json!({ "version": 2 }));
    assert_eq!(waiter.await.unwrap().status, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn long_poll_wakes_up_on_reset_with_404() {
    let app = spawn_app(|_| {}).await;
    let (token, _) = create_game(&app, "Poll", "pw", json!({})).await;

    let waiter = {
        let request = app
            .http
            .get(app.url(&format!("{STATE_PATH}?since=1&wait=25")))
            .bearer_auth(&token);
        tokio::spawn(send(request))
    };
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(!waiter.is_finished());

    let reset = app
        .post_json("/api/game/reset", &json!({ "confirm": "Poll" }))
        .await;
    assert_eq!(reset.status, StatusCode::OK);

    let reply = tokio::time::timeout(Duration::from_secs(5), waiter)
        .await
        .expect("the long-poll must wake up promptly")
        .unwrap();
    assert_eq!(reply.status, StatusCode::NOT_FOUND);
    assert_eq!(reply.error(), "no_game");
}

#[tokio::test]
async fn reset_needs_the_exact_name_and_archives_the_game() {
    let app = spawn_app(|_| {}).await;
    let reset = |body: Value| {
        let app = &app;
        async move { app.post_json("/api/game/reset", &body).await }
    };

    let nothing = reset(json!({ "confirm": "Tag Team" })).await;
    assert_eq!(nothing.status, StatusCode::NOT_FOUND);
    assert_eq!(nothing.error(), "no_game");

    let (token, id) = create_game(&app, "Tag Team", "pw", json!({ "round": 3 })).await;

    for confirm in ["", "tag team", "Tag", "Tag Team!", "TAG TEAM"] {
        let reply = reset(json!({ "confirm": confirm })).await;
        assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{confirm:?}");
        assert_eq!(reply.error(), "confirm_mismatch", "{confirm:?}");
    }
    let reply = reset(json!({})).await;
    assert_eq!(reply.status, StatusCode::BAD_REQUEST);
    assert_eq!(reply.error(), "bad_request");

    // What a cross-site form could send is not accepted, even with the right name.
    for (content_type, body) in [
        ("application/x-www-form-urlencoded", "confirm=Tag+Team"),
        ("text/plain", "{\"confirm\":\"Tag Team\"}"),
        (
            "multipart/form-data; boundary=x",
            "{\"confirm\":\"Tag Team\"}",
        ),
    ] {
        let reply = send(
            app.http
                .post(app.url("/api/game/reset"))
                .header(header::CONTENT_TYPE, content_type)
                .body(body),
        )
        .await;
        assert_eq!(
            reply.status,
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "{content_type}"
        );
        assert_eq!(reply.error(), "unsupported_media_type");
    }
    let reply = send(
        app.http
            .post(app.url("/api/game/reset"))
            .body("{\"confirm\":\"Tag Team\"}"),
    )
    .await;
    assert_eq!(reply.status, StatusCode::UNSUPPORTED_MEDIA_TYPE);

    // Still there after all of that.
    assert_eq!(
        app.get("/api/status").await.json()["game"]["id"],
        id.as_str()
    );
    assert!(app.data_files("archive").is_empty());

    // The real thing — no token needed, surrounding whitespace is fine.
    let reply = reset(json!({ "confirm": "  Tag Team\n" })).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.json(), json!({ "ok": true }));

    assert_eq!(
        app.get("/api/status").await.json(),
        json!({ "ok": true, "game": null, "authed": false })
    );
    assert!(!app.data_dir.join("game.json").exists());
    let archived = app.data_files("archive");
    assert_eq!(archived.len(), 1, "{archived:?}");
    let name = &archived[0];
    let stamp = name
        .strip_prefix("game-")
        .and_then(|rest| rest.strip_suffix(&format!("-{id}.json")))
        .unwrap_or_else(|| panic!("unexpected archive name {name}"));
    assert!(stamp.parse::<u64>().unwrap().abs_diff(unix_now()) < 60);
    let stored = read_json(&app.data_dir.join("archive").join(name));
    assert_eq!(stored["id"], id.as_str());
    assert_eq!(stored["name"], "Tag Team");
    assert_eq!(stored["state"], json!({ "round": 3 }));

    // The old token is worthless now: first there is no game…
    let reply = app.get_as(STATE_PATH, &token).await;
    assert_eq!(reply.status, StatusCode::NOT_FOUND);
    assert_eq!(reply.error(), "no_game");
    let reply = app
        .put_json(
            STATE_PATH,
            Some(&token),
            &json!({ "baseVersion": 1, "state": {} }),
        )
        .await;
    assert_eq!(reply.status, StatusCode::NOT_FOUND);
    let again = reset(json!({ "confirm": "Tag Team" })).await;
    assert_eq!(again.status, StatusCode::NOT_FOUND);
    assert_eq!(again.error(), "no_game");

    // …then somebody else's.
    let (new_token, new_id) = create_game(&app, "Tag Team", "pw", json!({})).await;
    assert_ne!(new_token, token);
    assert_ne!(new_id, id);
    let reply = app.get_as(STATE_PATH, &token).await;
    assert_eq!(reply.status, StatusCode::UNAUTHORIZED);
    assert_eq!(reply.error(), "unauthorized");
    let reply = app
        .put_json(
            STATE_PATH,
            Some(&token),
            &json!({ "baseVersion": 1, "state": { "x": 1 } }),
        )
        .await;
    assert_eq!(reply.status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        app.get_as("/api/status", &token).await.json()["authed"],
        false
    );
    assert_eq!(
        app.get_as(STATE_PATH, &new_token).await.json()["version"],
        1
    );

    // Archives accumulate.
    let reply = reset(json!({ "confirm": "Tag Team" })).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(app.data_files("archive").len(), 2);
}

#[tokio::test]
async fn game_survives_a_restart() {
    let tmp = temp_dir();
    let token = {
        let app = spawn_app_in(tmp.clone(), |_| {}).await;
        let (token, _) = create_game(&app, "Persistent", "pw", json!({ "n": 1 })).await;
        let put = app
            .put_json(
                STATE_PATH,
                Some(&token),
                &json!({ "baseVersion": 1, "state": { "n": 2 } }),
            )
            .await;
        assert_eq!(put.status, StatusCode::OK);
        token
    };

    // A crash can leave temp files behind; they are swept on start.
    let data = tmp.path().join("data");
    std::fs::write(data.join(".game.json.0a1b2c.tmp"), "{\"half\":").unwrap();

    let app = spawn_app_in(tmp.clone(), |_| {}).await;
    assert_eq!(
        app.data_files(""),
        ["archive", "cache", "game.json", "presets"]
    );
    let status = app.get_as("/api/status", &token).await.json();
    assert_eq!(status["authed"], true);
    assert_eq!(status["game"]["name"], "Persistent");
    assert_eq!(status["game"]["version"], 2);
    let state = app.get_as(STATE_PATH, &token).await.json();
    assert_eq!(state["state"], json!({ "n": 2 }));
    let login = app
        .post_json("/api/game/login", &json!({ "password": "pw" }))
        .await;
    assert_eq!(login.status, StatusCode::OK);
    assert_eq!(login.json()["token"], token.as_str());
    let put = app
        .put_json(
            STATE_PATH,
            Some(&token),
            &json!({ "baseVersion": 2, "state": { "n": 3 } }),
        )
        .await;
    assert_eq!(put.json(), json!({ "version": 3 }));
}

const MAP_PATH: &str = "/api/game/map";

/// What a game on a map looks like, with a few questions already asked.
fn played_state() -> Value {
    json!({
        "v": 1, "city": "Berlin", "size": "M", "adm": ["1=4"],
        "gz": ["o:R62422"], "route": ["U2", "S1"],
        "q": ["{\"a\":\"yes\",\"at\":[52.5,13.4],\"id\":\"q1\",\"k\":\"radar:3\"}"],
        "out": ["52.50000,13.40000"], "ban": ["cat:photos"],
        "rd": ["{\"id\":\"round\",\"s0\":1}"],
        "px": ["museum:n1"], "pa": [], "res": [],
    })
}

fn map_part() -> Value {
    json!({
        "v": 1, "city": "Berlin", "size": "M", "adm": ["1=4"],
        "gz": ["o:R62422"], "route": ["U2", "S1"],
    })
}

#[tokio::test]
async fn the_map_of_a_game_is_public_but_its_questions_are_not() {
    let app = spawn_app(|_| {}).await;
    let none = app.get(MAP_PATH).await;
    assert_eq!(none.status, StatusCode::NOT_FOUND);
    assert_eq!(none.error(), "no_game");

    // Even a game created with questions in its state shows only the map.
    let (token, id) = create_game(&app, "Berlin", "pw", played_state()).await;
    let reply = app.get(MAP_PATH).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.header("cache-control"), Some("no-store"));
    assert_eq!(
        reply.json(),
        json!({ "id": id, "name": "Berlin", "mapVersion": 1, "map": map_part() })
    );
    assert_eq!(app.get("/api/status").await.json()["game"]["mapVersion"], 1);
    // The state itself still needs the token.
    assert_eq!(app.get(STATE_PATH).await.status, StatusCode::UNAUTHORIZED);

    // Questions asked, answers given, a station ruled out, a place struck
    // off: the public map stays exactly what the game was started with.
    let mut state = played_state();
    state["q"] = json!(["{\"a\":\"no\",\"at\":[52.51,13.41],\"id\":\"q2\",\"k\":\"radar:1\"}"]);
    state["out"] = json!([]);
    state["px"] = json!(["zoo:n7"]);
    let put = app
        .put_json(
            STATE_PATH,
            Some(&token),
            &json!({ "baseVersion": 1, "state": state }),
        )
        .await;
    assert_eq!(put.json(), json!({ "version": 2 }));
    let reply = app.get(MAP_PATH).await.json();
    assert_eq!(reply["mapVersion"], 1);
    assert_eq!(reply["map"], map_part());
    let text = app.get(MAP_PATH).await.text();
    for secret in [
        "52.51", "zoo", "radar", "photos", "\"q\"", "\"out\"", "\"ban\"", "\"rd\"", "\"px\"",
        &token,
    ] {
        assert!(!text.contains(secret), "{secret} in {text}");
    }

    // The game is put on another map: that one is shown from now on – and
    // still without the questions.
    state["gz"] = json!(["o:R62422", "o:R62504"]);
    state["route"] = json!(["U2"]);
    state["size"] = json!("L");
    let put = app
        .put_json(
            STATE_PATH,
            Some(&token),
            &json!({ "baseVersion": 2, "state": state }),
        )
        .await;
    assert_eq!(put.json(), json!({ "version": 3 }));
    let reply = app.get(MAP_PATH).await.json();
    assert_eq!(reply["mapVersion"], 2);
    assert_eq!(
        reply["map"],
        json!({
            "v": 1, "city": "Berlin", "size": "L", "adm": ["1=4"],
            "gz": ["o:R62422", "o:R62504"], "route": ["U2"],
        })
    );
    assert_eq!(app.get("/api/status").await.json()["game"]["mapVersion"], 2);

    // It is stored with the game …
    let stored = read_json(&app.data_dir.join("game.json"));
    assert_eq!(stored["mapVersion"], 2);
    assert_eq!(stored["map"], reply["map"]);

    // … and gone with it.
    let reset = app
        .post_json("/api/game/reset", &json!({ "confirm": "Berlin" }))
        .await;
    assert_eq!(reset.status, StatusCode::OK);
    assert_eq!(app.get(MAP_PATH).await.error(), "no_game");
}

#[tokio::test]
async fn a_game_stored_before_maps_were_public_gets_its_map_from_its_state() {
    let tmp = temp_dir();
    let token = {
        let app = spawn_app_in(tmp.clone(), |_| {}).await;
        create_game(&app, "Old", "pw", played_state()).await.0
    };
    // What the file looked like before: no map, no map version.
    let path = tmp.path().join("data/game.json");
    let mut stored = read_json(&path);
    let object = stored.as_object_mut().unwrap();
    assert!(object.remove("map").is_some());
    assert!(object.remove("mapVersion").is_some());
    std::fs::write(&path, stored.to_string()).unwrap();

    let app = spawn_app_in(tmp.clone(), |_| {}).await;
    let reply = app.get(MAP_PATH).await.json();
    assert_eq!(reply["mapVersion"], 1);
    assert_eq!(reply["map"], map_part());
    // The game goes on as before.
    let state = app.get_as(STATE_PATH, &token).await.json();
    assert_eq!(state["state"], played_state());
}

#[tokio::test]
async fn unreadable_game_file_stops_the_server_from_starting() {
    let tmp = temp_dir();
    let config = test_config(&tmp);
    std::fs::create_dir_all(&config.data_dir).unwrap();
    std::fs::write(config.data_dir.join("game.json"), "{ not json").unwrap();
    let error = hideandseek_server::build_app(config.clone())
        .await
        .expect_err("must not start");
    assert!(error.to_string().contains("game.json"), "{error}");
    // …and must not have touched it.
    assert_eq!(
        std::fs::read_to_string(config.data_dir.join("game.json")).unwrap(),
        "{ not json"
    );
}

#[tokio::test]
async fn failed_logins_are_serialised_and_delayed() {
    let app = spawn_app(|config| config.login_fail_delay_ms = 400).await;
    create_game(&app, "Slow", "right", json!({})).await;

    let started = Instant::now();
    let attempts: Vec<_> = ["a", "b", "c"]
        .into_iter()
        .map(|guess| {
            let request = app
                .http
                .post(app.url("/api/game/login"))
                .json(&json!({ "password": guess }));
            tokio::spawn(send(request))
        })
        .collect();
    for attempt in attempts {
        let reply = attempt.await.unwrap();
        assert_eq!(reply.status, StatusCode::UNAUTHORIZED);
        assert_eq!(reply.error(), "bad_password");
    }
    let elapsed = started.elapsed();
    assert!(
        elapsed >= Duration::from_millis(1200),
        "three failures must take three delays, took {elapsed:?}"
    );

    let reply = app
        .post_json("/api/game/login", &json!({ "password": "right" }))
        .await;
    assert_eq!(reply.status, StatusCode::OK);
}

#[tokio::test]
async fn concurrent_writes_on_the_same_version_have_one_winner() {
    let app = spawn_app(|_| {}).await;
    let (token, _) = create_game(&app, "Race", "pw", json!({})).await;

    let writers: Vec<_> = (0..8)
        .map(|n| {
            let request = app
                .http
                .put(app.url(STATE_PATH))
                .bearer_auth(&token)
                .json(&json!({ "baseVersion": 1, "state": { "writer": n } }));
            tokio::spawn(send(request))
        })
        .collect();
    let mut winners = Vec::new();
    for (n, writer) in writers.into_iter().enumerate() {
        let reply = writer.await.unwrap();
        match reply.status {
            StatusCode::OK => {
                assert_eq!(reply.json(), json!({ "version": 2 }));
                winners.push(n);
            }
            StatusCode::CONFLICT => assert_eq!(reply.json()["version"], 2),
            other => panic!("unexpected status {other}"),
        }
    }
    assert_eq!(winners.len(), 1, "{winners:?}");
    let state = app.get_as(STATE_PATH, &token).await.json();
    assert_eq!(state["version"], 2);
    assert_eq!(state["state"], json!({ "writer": winners[0] }));
    assert_eq!(read_json(&app.data_dir.join("game.json"))["version"], 2);
}

#[tokio::test]
async fn concurrent_creates_yield_exactly_one_game() {
    let app = spawn_app(|_| {}).await;
    let creators: Vec<_> = (0..4)
        .map(|n| {
            let request = app.http.post(app.url("/api/game")).json(&json!({
                "name": format!("Game {n}"),
                "password": "pw",
                "state": {},
            }));
            tokio::spawn(send(request))
        })
        .collect();
    let mut created = 0;
    for creator in creators {
        let reply = creator.await.unwrap();
        match reply.status {
            StatusCode::CREATED => created += 1,
            StatusCode::CONFLICT => assert_eq!(reply.error(), "game_exists"),
            other => panic!("unexpected status {other}"),
        }
    }
    assert_eq!(created, 1);
}

#[tokio::test]
async fn absurdly_nested_json_is_rejected_not_crashed_on() {
    let app = spawn_app(|_| {}).await;
    let (token, _) = create_game(&app, "Deep", "pw", json!({})).await;

    let depth = 100_000;
    let body = format!(
        "{{\"baseVersion\":1,\"state\":{{\"a\":{}{}}}}}",
        "[".repeat(depth),
        "]".repeat(depth)
    );
    let reply = send(
        app.http
            .put(app.url(STATE_PATH))
            .bearer_auth(&token)
            .header(header::CONTENT_TYPE, "application/json")
            .body(body),
    )
    .await;
    assert_eq!(reply.status, StatusCode::BAD_REQUEST);
    assert_eq!(reply.error(), "bad_request");

    // Still alive and unchanged.
    let state = app.get_as(STATE_PATH, &token).await.json();
    assert_eq!(state["version"], 1);
    assert_eq!(state["state"], json!({}));
}

#[tokio::test]
async fn writes_abandoned_by_the_client_leave_disk_and_memory_in_agreement() {
    let app = spawn_app(|_| {}).await;
    let (token, _) = create_game(&app, "Flaky", "pw", json!({ "n": 0 })).await;

    // Clients that hang up at every possible moment of a write. Each write is
    // based on whatever version is current, so each one either happens or not.
    let padding = "x".repeat(200_000);
    for n in 1..=40u64 {
        let version = app.get("/api/status").await.json()["game"]["version"]
            .as_u64()
            .unwrap();
        let _ = app
            .http
            .put(app.url(STATE_PATH))
            .bearer_auth(&token)
            .json(&json!({ "baseVersion": version, "state": { "n": n, "pad": padding } }))
            .timeout(Duration::from_micros(300 * n))
            .send()
            .await;
    }

    // Once everything has settled, the file is what the server serves — a
    // restart would not change anything.
    tokio::time::sleep(Duration::from_millis(500)).await;
    let live = app.get_as(STATE_PATH, &token).await.json();
    let stored = read_json(&app.data_dir.join("game.json"));
    assert_eq!(stored["version"], live["version"]);
    assert_eq!(stored["state"]["n"], live["state"]["n"]);
    assert_eq!(
        app.data_files(""),
        ["archive", "cache", "game.json", "presets"]
    );
}
