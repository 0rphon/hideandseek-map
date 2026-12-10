//! Preset maps: CRUD, name uniqueness, id hygiene, persistence.

mod common;

use axum::http::{header, StatusCode};
use common::*;
use serde_json::{json, Value};

async fn create(app: &TestApp, name: &str, state: Value) -> Reply {
    app.post_json("/api/presets", &json!({ "name": name, "state": state }))
        .await
}

async fn create_ok(app: &TestApp, name: &str, state: Value) -> String {
    let reply = create(app, name, state).await;
    assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.text());
    reply.json()["id"].as_str().unwrap().to_owned()
}

fn names(list: &Value) -> Vec<&str> {
    list.as_array()
        .unwrap()
        .iter()
        .map(|p| p["name"].as_str().unwrap())
        .collect()
}

#[tokio::test]
async fn preset_crud() {
    let app = spawn_app(|_| {}).await;

    let list = app.get("/api/presets").await;
    assert_eq!(list.status, StatusCode::OK);
    assert_eq!(list.json(), json!([]));

    // Create.
    let reply = create(&app, "  Zürich  ", json!({ "center": [47.37, 8.54] })).await;
    assert_eq!(reply.status, StatusCode::CREATED);
    let meta = reply.json();
    let id = meta["id"].as_str().unwrap().to_owned();
    assert!(id.len() >= 12 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
    assert_eq!(meta["name"], "Zürich");
    let created_at = meta["createdAt"].as_u64().unwrap();
    assert!(created_at.abs_diff(unix_now()) < 60);
    assert_eq!(meta["updatedAt"], created_at);
    assert_eq!(meta.as_object().unwrap().len(), 4, "metadata only: {meta}");
    assert_eq!(app.data_files("presets"), [format!("{id}.json")]);

    // Same name, differently cased and padded: refused, with the existing id.
    let dup = create(&app, " zÜRICH ", json!({})).await;
    assert_eq!(dup.status, StatusCode::CONFLICT);
    assert_eq!(dup.error(), "exists");
    assert_eq!(dup.json()["id"], id.as_str());

    // The list is sorted by name without regard to case and has no state.
    let beta = create_ok(&app, "beta", json!({ "b": true })).await;
    let alpha = create_ok(&app, "Alpha", json!({})).await;
    let list = app.get("/api/presets").await.json();
    assert_eq!(names(&list), ["Alpha", "beta", "Zürich"]);
    assert!(list
        .as_array()
        .unwrap()
        .iter()
        .all(|p| p.get("state").is_none() && p.as_object().unwrap().len() == 4));

    // Read one.
    let reply = app.get(&format!("/api/presets/{id}")).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(
        reply.json(),
        json!({
            "id": id,
            "name": "Zürich",
            "createdAt": created_at,
            "updatedAt": created_at,
            "state": { "center": [47.37, 8.54] },
        })
    );

    // Replace the state, keep the name.
    let reply = app
        .put_json(
            &format!("/api/presets/{id}"),
            None,
            &json!({ "state": { "center": [0, 0] } }),
        )
        .await;
    assert_eq!(reply.status, StatusCode::OK);
    let meta = reply.json();
    assert_eq!(meta["id"], id.as_str());
    assert_eq!(meta["name"], "Zürich");
    assert_eq!(meta["createdAt"], created_at);
    assert!(meta["updatedAt"].as_u64().unwrap() >= created_at);
    assert_eq!(meta.as_object().unwrap().len(), 4);
    let preset = app.get(&format!("/api/presets/{id}")).await.json();
    assert_eq!(preset["state"], json!({ "center": [0, 0] }));

    // Rename: not onto another preset's name…
    let reply = app
        .put_json(
            &format!("/api/presets/{id}"),
            None,
            &json!({ "state": {}, "name": "ALPHA" }),
        )
        .await;
    assert_eq!(reply.status, StatusCode::CONFLICT);
    assert_eq!(reply.error(), "exists");
    assert_eq!(reply.json()["id"], alpha.as_str());
    assert_eq!(
        app.get(&format!("/api/presets/{id}")).await.json()["state"],
        json!({ "center": [0, 0] }),
        "a refused rename must not change the state either"
    );
    // …but onto a new one, or a re-spelling of its own.
    let reply = app
        .put_json(
            &format!("/api/presets/{id}"),
            None,
            &json!({ "state": { "z": 1 }, "name": " zürich " }),
        )
        .await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.json()["name"], "zürich");
    let reply = app
        .put_json(
            &format!("/api/presets/{id}"),
            None,
            &json!({ "state": { "z": 1 }, "name": "Gamma" }),
        )
        .await;
    assert_eq!(reply.json()["name"], "Gamma");
    let list = app.get("/api/presets").await.json();
    assert_eq!(names(&list), ["Alpha", "beta", "Gamma"]);
    // The old name is free again.
    let zurich = create_ok(&app, "Zürich", json!({})).await;
    assert_ne!(zurich, id);

    // Invalid updates.
    let path = format!("/api/presets/{id}");
    let reply = app.put_json(&path, None, &json!({ "name": "x" })).await;
    assert_eq!(reply.status, StatusCode::BAD_REQUEST);
    assert_eq!(reply.error(), "bad_request");
    let reply = app.put_json(&path, None, &json!({ "state": [] })).await;
    assert_eq!(reply.error(), "invalid_state");
    let reply = app
        .put_json(&path, None, &json!({ "state": {}, "name": "" }))
        .await;
    assert_eq!(reply.error(), "invalid_name");

    // Delete.
    let reply = app.delete(&format!("/api/presets/{beta}")).await;
    assert_eq!(reply.status, StatusCode::NO_CONTENT);
    assert!(reply.body.is_empty());
    for reply in [
        app.get(&format!("/api/presets/{beta}")).await,
        app.delete(&format!("/api/presets/{beta}")).await,
        app.put_json(
            &format!("/api/presets/{beta}"),
            None,
            &json!({ "state": {} }),
        )
        .await,
    ] {
        assert_eq!(reply.status, StatusCode::NOT_FOUND);
        assert_eq!(reply.error(), "not_found");
    }
    let list = app.get("/api/presets").await.json();
    assert_eq!(names(&list), ["Alpha", "Gamma", "Zürich"]);
    let mut expected = vec![
        format!("{alpha}.json"),
        format!("{id}.json"),
        format!("{zurich}.json"),
    ];
    expected.sort();
    assert_eq!(app.data_files("presets"), expected);
}

#[tokio::test]
async fn invalid_presets_are_rejected() {
    let app = spawn_app(|_| {}).await;

    for (body, code) in [
        (json!({ "name": "", "state": {} }), "invalid_name"),
        (
            json!({ "name": "x".repeat(61), "state": {} }),
            "invalid_name",
        ),
        (json!({ "name": "tab\there", "state": {} }), "invalid_name"),
        (json!({ "name": "ok", "state": [] }), "invalid_state"),
        (json!({ "name": "ok", "state": 7 }), "invalid_state"),
        (json!({ "name": "ok" }), "bad_request"),
        (json!({ "state": {} }), "bad_request"),
    ] {
        let reply = app.post_json("/api/presets", &body).await;
        assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(reply.error(), code, "{body}");
    }

    let too_big = json!({ "name": "big", "state": { "k": "x".repeat(1024 * 1024) } });
    let reply = app.post_json("/api/presets", &too_big).await;
    assert_eq!(reply.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(reply.error(), "state_too_large");

    let reply = send(
        app.http
            .post(app.url("/api/presets"))
            .header(header::CONTENT_TYPE, "text/plain")
            .body(json!({ "name": "ok", "state": {} }).to_string()),
    )
    .await;
    assert_eq!(reply.status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(reply.error(), "unsupported_media_type");

    assert_eq!(app.get("/api/presets").await.json(), json!([]));
    assert!(app.data_files("presets").is_empty());
}

#[tokio::test]
async fn bad_preset_ids_are_404_and_never_reach_the_filesystem() {
    let app = spawn_app(|_| {}).await;
    let id = create_ok(&app, "Real", json!({ "real": true })).await;

    // Things an id-shaped hole in a path could be abused for.
    let game = app
        .post_json(
            "/api/game",
            &json!({ "name": "G", "password": "pw", "state": {} }),
        )
        .await;
    assert_eq!(game.status, StatusCode::CREATED);
    std::fs::write(app.data_dir.join("presets").join("notes.json"), "{}").unwrap();

    let upper = id.to_uppercase();
    let long = "a".repeat(65);
    let bad_ids = [
        "abc",                   // too short
        "abcdefg",               // 7 chars
        upper.as_str(),          // right length, wrong case
        long.as_str(),           // too long
        "0123456789abcdeg",      // not hex
        "0123456789abcdef.json", // extension smuggling
        "notes",                 // an existing file that is not a preset
        "..%2Fgame",             // ../game → data/game.json
        "..%2F..%2Fdata%2Fgame", //
        "%2E%2E%2Fgame",         //
        "..%5Cgame",             // backslash flavour
        "0123456789abcdef%00",   // NUL
        "0123456789abcdef%2F",   // trailing slash inside the segment
        "%ff%fe",                // not UTF-8
        "0000000000000000",      // well-formed but unknown
    ];
    for bad in bad_ids {
        let path = format!("/api/presets/{bad}");
        for (method, reply) in [
            ("GET", app.get(&path).await),
            (
                "PUT",
                app.put_json(&path, None, &json!({ "state": { "pwned": true } }))
                    .await,
            ),
            ("DELETE", app.delete(&path).await),
        ] {
            assert_eq!(reply.status, StatusCode::NOT_FOUND, "{method} {path}");
            assert_eq!(reply.error(), "not_found", "{method} {path}");
        }
    }

    // Nothing was read, written or deleted outside the real preset.
    assert!(app.data_dir.join("game.json").exists());
    assert_eq!(app.get("/api/status").await.json()["game"]["name"], "G");
    let mut expected = vec![format!("{id}.json"), "notes.json".to_owned()];
    expected.sort();
    assert_eq!(app.data_files("presets"), expected);
    assert_eq!(
        std::fs::read_to_string(app.data_dir.join("presets").join("notes.json")).unwrap(),
        "{}"
    );
    assert_eq!(
        app.get(&format!("/api/presets/{id}")).await.json()["state"],
        json!({ "real": true })
    );
}

#[tokio::test]
async fn preset_limit_is_enforced() {
    let app = spawn_app(|config| config.max_presets = 2).await;
    let first = create_ok(&app, "one", json!({})).await;
    create_ok(&app, "two", json!({})).await;

    let reply = create(&app, "three", json!({})).await;
    assert_eq!(reply.status, StatusCode::BAD_REQUEST);
    assert_eq!(reply.error(), "too_many");
    // A name clash is reported as such even at the limit.
    assert_eq!(create(&app, "ONE", json!({})).await.error(), "exists");
    // Updating still works; deleting makes room.
    let reply = app
        .put_json(
            &format!("/api/presets/{first}"),
            None,
            &json!({ "state": { "v": 2 } }),
        )
        .await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(
        app.delete(&format!("/api/presets/{first}")).await.status,
        StatusCode::NO_CONTENT
    );
    create_ok(&app, "three", json!({})).await;
    assert_eq!(
        app.get("/api/presets")
            .await
            .json()
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[tokio::test]
async fn presets_survive_a_restart_and_junk_files_are_ignored() {
    let tmp = temp_dir();
    let (kept, deleted) = {
        let app = spawn_app_in(tmp.clone(), |_| {}).await;
        let kept = create_ok(&app, "Kept", json!({ "k": [1, 2, 3] })).await;
        let deleted = create_ok(&app, "Deleted", json!({})).await;
        app.delete(&format!("/api/presets/{deleted}")).await;
        (kept, deleted)
    };

    let dir = tmp.path().join("data").join("presets");
    std::fs::write(dir.join("README.txt"), "hello").unwrap();
    std::fs::write(dir.join("Not-An-Id.json"), "{}").unwrap();
    std::fs::write(dir.join("00000000deadbeef.json"), "{ broken").unwrap();
    std::fs::write(
        dir.join("00000000cafebabe.json"),
        r#"{"id":"x","name":"n","createdAt":1,"updatedAt":1,"state":[]}"#,
    )
    .unwrap();
    // A hand-copied preset is picked up; its file name is its id.
    std::fs::write(
        dir.join("1111111122222222.json"),
        r#"{"id":"something-else","name":"Copied","createdAt":5,"updatedAt":6,"state":{"c":1}}"#,
    )
    .unwrap();

    let app = spawn_app_in(tmp.clone(), |_| {}).await;
    let list = app.get("/api/presets").await.json();
    assert_eq!(names(&list), ["Copied", "Kept"]);
    assert_eq!(
        app.get(&format!("/api/presets/{kept}")).await.json()["state"],
        json!({ "k": [1, 2, 3] })
    );
    assert_eq!(
        app.get("/api/presets/1111111122222222").await.json(),
        json!({
            "id": "1111111122222222",
            "name": "Copied",
            "createdAt": 5,
            "updatedAt": 6,
            "state": { "c": 1 },
        })
    );
    for id in [deleted.as_str(), "00000000deadbeef", "00000000cafebabe"] {
        assert_eq!(
            app.get(&format!("/api/presets/{id}")).await.status,
            StatusCode::NOT_FOUND,
            "{id}"
        );
    }
    // Uniqueness holds against what was loaded from disk.
    assert_eq!(create(&app, "kept", json!({})).await.error(), "exists");
}
