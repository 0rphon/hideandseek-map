//! Static file serving, the API's 404s, and the response headers every
//! response carries.

mod common;

use axum::http::{header, Method, StatusCode};
use common::*;
use serde_json::json;

const SECRET: &str = "TOP-SECRET-CONTENT";

/// The app with a small site in its static dir and secrets all around it.
async fn site() -> TestApp {
    let app = spawn_app(|_| {}).await;
    let root = &app.static_dir;
    std::fs::create_dir_all(root.join("js")).unwrap();
    std::fs::create_dir_all(root.join("langs")).unwrap();
    std::fs::write(
        root.join("js").join("map.js"),
        format!("'use strict';\n{}", "console.log('tile');\n".repeat(200)),
    )
    .unwrap();
    std::fs::write(root.join("style.css"), "body { margin: 0 }").unwrap();
    std::fs::write(root.join("langs").join("index.html"), "<p>langs</p>").unwrap();

    // Dotfiles inside the static dir…
    std::fs::write(root.join(".env"), SECRET).unwrap();
    std::fs::create_dir_all(root.join(".git")).unwrap();
    std::fs::write(root.join(".git").join("config"), SECRET).unwrap();
    std::fs::write(root.join("js").join(".hidden.js"), SECRET).unwrap();
    std::fs::create_dir_all(root.join(".well-known")).unwrap();
    std::fs::write(root.join(".well-known").join("x.txt"), SECRET).unwrap();
    // …and files outside of it.
    std::fs::write(app.tmp.path().join("secret.txt"), SECRET).unwrap();
    app
}

#[tokio::test]
async fn serves_the_site() {
    let app = site().await;

    for path in ["/", "/index.html"] {
        let reply = app.get(path).await;
        assert_eq!(reply.status, StatusCode::OK, "{path}");
        assert_eq!(reply.text(), INDEX_HTML);
        assert_eq!(
            reply.header("content-type"),
            Some("text/html; charset=utf-8")
        );
        // The page is fetched anew every time (see static_files.rs).
        assert_eq!(reply.header("cache-control"), Some("no-store"));
        assert_eq!(reply.header("x-content-type-options"), Some("nosniff"));
        // Tile servers want to see the Referer; we must not restrict it.
        assert_eq!(reply.header("referrer-policy"), None);
    }

    let script = app.get("/js/map.js").await;
    assert_eq!(script.status, StatusCode::OK);
    assert!(script.text().starts_with("'use strict';"));
    assert!(script
        .header("content-type")
        .is_some_and(|t| t.contains("javascript")));
    assert_eq!(script.header("cache-control"), Some("no-cache"));
    assert_eq!(script.header("x-content-type-options"), Some("nosniff"));

    let css = app.get("/style.css").await;
    assert_eq!(css.header("content-type"), Some("text/css"));
    assert_eq!(css.text(), "body { margin: 0 }");

    // Query strings do not matter; directories serve their index.html.
    assert_eq!(app.get("/?z=12&lat=52.5").await.text(), INDEX_HTML);
    assert_eq!(app.get("/langs/").await.text(), "<p>langs</p>");

    // HEAD works, without a body.
    for path in ["/js/map.js", "/"] {
        let head = send(app.http.head(app.url(path))).await;
        assert_eq!(head.status, StatusCode::OK, "{path}");
        assert!(head.body.is_empty(), "{path}");
    }

    // Revalidation: unchanged files are a 304.
    let validator = script
        .header("last-modified")
        .expect("a validator to revalidate with")
        .to_owned();
    let again = send(
        app.http
            .get(app.url("/js/map.js"))
            .header(header::IF_MODIFIED_SINCE, validator),
    )
    .await;
    assert_eq!(again.status, StatusCode::NOT_MODIFIED);
    assert_eq!(again.header("cache-control"), Some("no-cache"));

    // Compressed for clients that ask for it.
    let gzipped = send(
        app.http
            .get(app.url("/js/map.js"))
            .header(header::ACCEPT_ENCODING, "gzip"),
    )
    .await;
    assert_eq!(gzipped.header("content-encoding"), Some("gzip"));
    assert!(gzipped.body.len() < script.body.len() / 4);

    // Missing files are a plain 404 — not index.html.
    for path in ["/nope.js", "/js/nope/also.js", "/index.htm", "/apiary"] {
        let reply = app.get(path).await;
        assert_eq!(reply.status, StatusCode::NOT_FOUND, "{path}");
        assert_eq!(reply.header("cache-control"), Some("no-cache"));
        assert_eq!(reply.header("x-content-type-options"), Some("nosniff"));
        assert!(!reply.text().contains("index page"));
    }

    // The site is read-only.
    let reply = send(
        app.http
            .request(Method::POST, app.url("/index.html"))
            .body("x"),
    )
    .await;
    assert_eq!(reply.status, StatusCode::METHOD_NOT_ALLOWED);
    let reply = send(app.http.request(Method::DELETE, app.url("/style.css"))).await;
    assert_eq!(reply.status, StatusCode::METHOD_NOT_ALLOWED);
    assert!(app.static_dir.join("style.css").exists());
}

const KEEP_FOREVER: &str = "public, max-age=31536000, immutable";

/// The addresses the page gives its own files: `(stamp, file)` of each
/// `_v/<stamp>/<file>` in it.
fn named_files(page: &str) -> Vec<(String, String)> {
    page.split("=\"_v/")
        .skip(1)
        .map(|rest| {
            let address = rest.split('"').next().unwrap();
            let (stamp, file) = address.split_once('/').unwrap();
            (stamp.to_owned(), file.to_owned())
        })
        .collect()
}

#[tokio::test]
async fn the_page_names_its_files_by_their_content() {
    let app = site().await;
    let root = &app.static_dir;
    std::fs::write(
        root.join("index.html"),
        concat!(
            "<!doctype html>\n",
            "<link rel=\"stylesheet\" href=\"https://cdn.example/lib.css\" />\n",
            "<link rel=\"stylesheet\" href=\"style.css\" />\n",
            "<script src=\"https://cdn.example/lib.js\"></script>\n",
            "<script src=\"js/map.js\"></script>\n",
            "<script src=\"js/missing.js\"></script>\n",
            "<script>start();</script>\n",
        ),
    )
    .unwrap();

    let page = app.get("/").await;
    assert_eq!(page.header("cache-control"), Some("no-store"));
    let text = page.text();
    let named = named_files(&text);
    assert_eq!(
        named
            .iter()
            .map(|(_, file)| file.as_str())
            .collect::<Vec<_>>(),
        ["style.css", "js/map.js"]
    );
    for (stamp, _) in &named {
        assert_eq!(stamp.len(), 12, "{stamp}");
        assert!(stamp.chars().all(|c| c.is_ascii_hexdigit()), "{stamp}");
    }
    assert_ne!(named[0].0, named[1].0, "one stamp per file");
    // Everything else is as it was written.
    assert!(text.contains("href=\"https://cdn.example/lib.css\""));
    assert!(text.contains("src=\"https://cdn.example/lib.js\""));
    assert!(text.contains("src=\"js/missing.js\""));
    assert!(text.contains("<script>start();</script>"));
    assert_eq!(
        text.replace(&format!("_v/{}/", named[0].0), "")
            .replace(&format!("_v/{}/", named[1].0), ""),
        std::fs::read_to_string(root.join("index.html")).unwrap()
    );
    // The same page again names the same addresses.
    assert_eq!(named_files(&app.get("/index.html").await.text()), named);

    // An address that matches its file may be kept for good …
    let (stamp, _) = &named[1];
    let address = format!("/_v/{stamp}/js/map.js");
    let script = app.get(&address).await;
    assert_eq!(script.status, StatusCode::OK);
    assert!(script.text().starts_with("'use strict';"));
    assert!(script
        .header("content-type")
        .is_some_and(|t| t.contains("javascript")));
    assert_eq!(script.header("cache-control"), Some(KEEP_FOREVER));
    assert_eq!(script.header("x-content-type-options"), Some("nosniff"));
    let css = app.get(&format!("/_v/{}/style.css", named[0].0)).await;
    assert_eq!(css.text(), "body { margin: 0 }");
    assert_eq!(css.header("cache-control"), Some(KEEP_FOREVER));
    // … also when asked whether it changed, and compressed.
    let validator = script.header("last-modified").unwrap().to_owned();
    let again = send(
        app.http
            .get(app.url(&address))
            .header(header::IF_MODIFIED_SINCE, validator),
    )
    .await;
    assert_eq!(again.status, StatusCode::NOT_MODIFIED);
    assert_eq!(again.header("cache-control"), Some(KEEP_FOREVER));
    let gzipped = send(
        app.http
            .get(app.url(&address))
            .header(header::ACCEPT_ENCODING, "gzip"),
    )
    .await;
    assert_eq!(gzipped.header("content-encoding"), Some("gzip"));
    assert_eq!(gzipped.header("cache-control"), Some(KEEP_FOREVER));

    // The plain address still works, and is checked on every load.
    assert_eq!(
        app.get("/js/map.js").await.header("cache-control"),
        Some("no-cache")
    );
    // A stamp that is not the file's: the file, but not for keeping.
    for wrong in ["000000000000", &named[0].0, "x", ""] {
        let reply = app.get(&format!("/_v/{wrong}/js/map.js")).await;
        assert_eq!(reply.status, StatusCode::OK, "{wrong}");
        assert!(reply.text().starts_with("'use strict';"));
        assert_eq!(reply.header("cache-control"), Some("no-cache"), "{wrong}");
    }
    // Nothing there: a 404 that nobody keeps.
    for path in [
        &format!("/_v/{stamp}/js/nope.js"),
        &format!("/_v/{stamp}/"),
        &format!("/_v/{stamp}/langs/"),
        &format!("/_v/{stamp}"),
        "/_v/",
        "/_v",
    ] {
        let reply = app.get(path).await;
        assert_eq!(reply.status, StatusCode::NOT_FOUND, "{path}");
        assert_eq!(reply.header("cache-control"), Some("no-cache"), "{path}");
    }

    // The file changes: the page names a new address, and the old one is no
    // longer for keeping (it holds the new file now).
    std::fs::write(
        root.join("js").join("map.js"),
        "'use strict';\nconsole.log('second version');\n",
    )
    .unwrap();
    let renamed = named_files(&app.get("/").await.text());
    assert_eq!(renamed[0], named[0], "style.css did not change");
    assert_ne!(renamed[1].0, named[1].0, "map.js did");
    let new = app.get(&format!("/_v/{}/js/map.js", renamed[1].0)).await;
    assert!(new.text().contains("second version"));
    assert_eq!(new.header("cache-control"), Some(KEEP_FOREVER));
    let old = app.get(&address).await;
    assert!(old.text().contains("second version"));
    assert_eq!(old.header("cache-control"), Some("no-cache"));

    // Same size, same content as before → the first address again.
    std::fs::write(
        root.join("js").join("map.js"),
        format!("'use strict';\n{}", "console.log('tile');\n".repeat(200)),
    )
    .unwrap();
    assert_eq!(named_files(&app.get("/").await.text()), named);
}

#[tokio::test]
async fn versioned_addresses_reach_nothing_else() {
    let app = site().await;
    for path in [
        "/_v/x/.env",
        "/_v/x/.git/config",
        "/_v/.x/style.css",
        "/_v/x/js/.hidden.js",
        "/_v/x/%2eenv",
        "/_v/x/../secret.txt",
        "/_v/x/../../secret.txt",
        "/_v/../secret.txt",
        "/_v/x/%2e%2e/secret.txt",
        "/_v/x/%2e%2e/%2e%2e/secret.txt",
        "/_v/x/..%2fsecret.txt",
        "/_v/x/..%2f..%2fsecret.txt",
        "/_v/x/..%5c..%5csecret.txt",
        "/_v/x/%252e%252e/secret.txt",
        "/_v/x//secret.txt",
        "/_v/x//etc/passwd",
        "/_v/x/%2Fetc/passwd",
        "/_v/x/%2Fetc%2Fpasswd",
        "/_v/x/js/map.js%00/../../secret.txt",
        "/_v/x/%ff",
        "/_v/x/api/status",
    ] {
        let (status, text) = raw_get(app.addr, path).await;
        assert_eq!(status, 404, "{path}");
        assert!(!text.contains(SECRET), "{path} leaked the secret");
        assert!(!text.contains("root:"), "{path}");
        assert!(
            !text.to_ascii_lowercase().contains("immutable"),
            "{path} would be kept"
        );
    }
    // The helper itself works.
    let (status, text) = raw_get(app.addr, "/_v/x/style.css").await;
    assert_eq!(status, 200);
    assert!(text.ends_with("body { margin: 0 }"));
}

#[tokio::test]
async fn dotfiles_are_never_served() {
    let app = site().await;
    for path in [
        "/.env",
        "/.git/config",
        "/.git/",
        "/.git",
        "/js/.hidden.js",
        "/.well-known/x.txt",
        "/%2eenv",
        "/%2Eenv",
        "/%2egit/config",
        "/js/%2ehidden.js",
        "/js%2F.hidden.js",
        "/.",
        "/js/.",
    ] {
        // Raw, so that no client-side URL clean-up gets in the way.
        let (status, text) = raw_get(app.addr, path).await;
        assert_eq!(status, 404, "{path}");
        assert!(!text.contains(SECRET), "{path} leaked the secret");
        assert!(
            text.to_ascii_lowercase()
                .contains("x-content-type-options: nosniff"),
            "{path}"
        );
    }
    // The helper itself works.
    let (status, text) = raw_get(app.addr, "/style.css").await;
    assert_eq!(status, 200);
    assert!(text.ends_with("body { margin: 0 }"));
}

#[tokio::test]
async fn directory_traversal_is_a_404() {
    let app = site().await;
    // Sanity: the target exists right above the static dir.
    assert_eq!(
        std::fs::read_to_string(app.static_dir.join("../secret.txt")).unwrap(),
        SECRET
    );

    for path in [
        "/../secret.txt",
        "/../../secret.txt",
        "/js/../../secret.txt",
        "/js/../../../../../../../../etc/passwd",
        "/%2e%2e/secret.txt",
        "/%2E%2E/secret.txt",
        "/.%2e/secret.txt",
        "/%2e./secret.txt",
        "/js/%2e%2e/%2e%2e/secret.txt",
        "/..%2fsecret.txt",
        "/..%2Fsecret.txt",
        "/js/..%2f..%2fsecret.txt",
        "/%2e%2e%2fsecret.txt",
        "/..%5csecret.txt",
        "/js/..%5c..%5csecret.txt",
        "/%252e%252e/secret.txt",
        "/..%252fsecret.txt",
        "/..;/secret.txt",
        "/....//secret.txt",
        "//secret.txt",
        "/js//../../secret.txt",
        "/%00/../secret.txt",
        "/js/map.js%00/../../secret.txt",
        "/%ff/../secret.txt",
    ] {
        let (status, text) = raw_get(app.addr, path).await;
        assert_eq!(status, 404, "{path}");
        assert!(!text.contains(SECRET), "{path} leaked the secret");
    }

    // Absolute paths stay inside the static dir as well.
    let (status, text) = raw_get(app.addr, "//etc/passwd").await;
    assert_eq!(status, 404);
    assert!(!text.contains("root:"));
}

#[tokio::test]
async fn unknown_api_paths_are_json_404s() {
    let app = site().await;
    for path in [
        "/api/unknown",
        "/api",
        "/api/",
        "/api/game/unknown",
        "/api/status/extra",
        "/api/presets/0123456789abcdef/extra",
        "/api/index.html",
        "/api/../index.html",
    ] {
        let (status, text) = raw_get(app.addr, path).await;
        assert_eq!(status, 404, "{path}");
        assert!(!text.contains("index page"), "{path} served index.html");
        let body = text.split("\r\n\r\n").nth(1).unwrap_or_default();
        let body: serde_json::Value =
            serde_json::from_str(body).unwrap_or_else(|e| panic!("{path}: {e}: {text}"));
        assert_eq!(body["error"], "not_found", "{path}");
        assert!(body["message"].is_string());
        let lower = text.to_ascii_lowercase();
        assert!(lower.contains("content-type: application/json"), "{path}");
        assert!(lower.contains("x-content-type-options: nosniff"), "{path}");
    }

    // Known path, wrong method: JSON as well.
    for (method, path) in [
        (Method::POST, "/api/status"),
        (Method::DELETE, "/api/game"),
        (Method::GET, "/api/game/login"),
        (Method::PATCH, "/api/presets"),
    ] {
        let reply = send(app.http.request(method.clone(), app.url(path))).await;
        assert_eq!(
            reply.status,
            StatusCode::METHOD_NOT_ALLOWED,
            "{method} {path}"
        );
        assert_eq!(reply.error(), "method_not_allowed");
    }

    // The API is there, though.
    assert_eq!(
        app.get("/api/status").await.json(),
        json!({ "ok": true, "game": null, "authed": false })
    );
}

#[tokio::test]
async fn health_endpoint_and_probe() {
    let app = site().await;
    let reply = app.get("/healthz").await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.text(), "ok");
    assert_eq!(reply.header("x-content-type-options"), Some("nosniff"));

    // The probe behind `hideandseek-server --health`, with BIND spelled in
    // the ways it can be.
    let port = app.addr.port();
    for bind in [
        format!("127.0.0.1:{port}"),
        format!("0.0.0.0:{port}"),
        format!("localhost:{port}"),
    ] {
        let probe = bind.clone();
        let result = tokio::task::spawn_blocking(move || hideandseek_server::health_check(&probe))
            .await
            .unwrap();
        assert_eq!(result, Ok(()), "BIND={bind}");
    }

    // Nothing listening → unhealthy.
    let closed = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap().port()
    };
    let result = tokio::task::spawn_blocking(move || {
        hideandseek_server::health_check(&format!("0.0.0.0:{closed}"))
    })
    .await
    .unwrap();
    assert!(result.is_err());
    assert!(hideandseek_server::health_check("no-port-here").is_err());
}

#[tokio::test]
async fn missing_static_dir_is_not_fatal() {
    let tmp = temp_dir();
    let mut config = test_config(&tmp);
    config.static_dir = tmp.path().join("does-not-exist");
    let router = hideandseek_server::build_app(config).await.unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    let http = http_client();
    let reply = send(http.get(format!("http://{addr}/"))).await;
    assert_eq!(reply.status, StatusCode::NOT_FOUND);
    let reply = send(http.get(format!("http://{addr}/api/status"))).await;
    assert_eq!(reply.status, StatusCode::OK);
    server.abort();
}

#[tokio::test]
async fn data_dir_inside_the_static_dir_is_refused() {
    let tmp = temp_dir();
    let site = tmp.path().join("site");
    std::fs::create_dir_all(&site).unwrap();
    std::fs::write(site.join("index.html"), INDEX_HTML).unwrap();

    for data_dir in [
        site.join("data"),
        site.join("deep").join("er").join("data"),
        site.clone(),
    ] {
        let mut config = test_config(&tmp);
        config.static_dir = site.clone();
        config.data_dir = data_dir.clone();
        let error = hideandseek_server::build_app(config)
            .await
            .expect_err("game.json would be downloadable");
        assert!(error.to_string().contains("DATA_DIR"), "{error}");
    }
    // Refused before anything was created in there.
    assert_eq!(list_files(&site), ["index.html"]);

    // Next to it is fine, however the paths are spelled.
    let mut config = test_config(&tmp);
    config.static_dir = site.join("..").join("site");
    config.data_dir = site.join("..").join("data");
    assert!(hideandseek_server::build_app(config).await.is_ok());
}
