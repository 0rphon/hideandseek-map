//! Shared test harness: the real app on an ephemeral port, plus scriptable
//! mock upstreams. Nothing here ever talks to the internet — the default test
//! configuration points both upstreams at a closed local port.

#![allow(dead_code)]

use std::{
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use axum::{
    body::Bytes,
    extract::{Request, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Router,
};
use hideandseek_server::{build_app, Config};
use serde_json::Value;
use tempfile::TempDir;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    task::JoinHandle,
};

pub const INDEX_HTML: &str = "<!doctype html><title>Hide &amp; Seek</title><p>index page</p>";

/// A closed port on loopback: connecting fails immediately.
pub const NOWHERE: &str = "http://127.0.0.1:9";

// ── The app under test ──────────────────────────────────────────────────────

pub struct TestApp {
    pub base: String,
    pub addr: SocketAddr,
    pub data_dir: PathBuf,
    pub static_dir: PathBuf,
    pub http: reqwest::Client,
    pub tmp: Arc<TempDir>,
    server: JoinHandle<()>,
}

impl Drop for TestApp {
    fn drop(&mut self) {
        self.server.abort();
    }
}

pub fn temp_dir() -> Arc<TempDir> {
    Arc::new(tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).expect("create temp dir"))
}

/// Fast, offline defaults for tests.
pub fn test_config(tmp: &TempDir) -> Config {
    Config {
        bind: "127.0.0.1:0".to_owned(),
        data_dir: tmp.path().join("data"),
        static_dir: tmp.path().join("public"),
        overpass_endpoints: vec![format!("{NOWHERE}/api/interpreter")],
        nominatim_url: NOWHERE.to_owned(),
        overpass_retry_base_ms: 10,
        nominatim_min_interval_ms: 0,
        http_user_agent: "hideandseek-test/1.0".to_owned(),
        login_fail_delay_ms: 50,
        ..Config::default()
    }
}

pub fn http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .tls_backend_preconfigured(hideandseek_server::tls_client_config().expect("tls config"))
        .no_proxy()
        .gzip(false)
        .build()
        .expect("build test client")
}

/// Start the app in a fresh temp directory.
pub async fn spawn_app(customize: impl FnOnce(&mut Config)) -> TestApp {
    spawn_app_in(temp_dir(), customize).await
}

/// Start the app on an existing directory (to simulate a restart).
pub async fn spawn_app_in(tmp: Arc<TempDir>, customize: impl FnOnce(&mut Config)) -> TestApp {
    let mut config = test_config(&tmp);
    customize(&mut config);
    std::fs::create_dir_all(&config.static_dir).unwrap();
    let index = config.static_dir.join("index.html");
    if !index.exists() {
        std::fs::write(index, INDEX_HTML).unwrap();
    }

    let app = build_app(config.clone()).await.expect("build app");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    TestApp {
        base: format!("http://{addr}"),
        addr,
        data_dir: config.data_dir,
        static_dir: config.static_dir,
        http: http_client(),
        tmp,
        server,
    }
}

pub struct Reply {
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub body: Bytes,
}

impl Reply {
    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or_else(|e| {
            panic!(
                "response is not JSON ({e}): status {} body {:?}",
                self.status,
                self.text()
            )
        })
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).and_then(|v| v.to_str().ok())
    }

    /// The `error` code of a JSON error response.
    pub fn error(&self) -> String {
        self.json()["error"]
            .as_str()
            .unwrap_or_else(|| panic!("no error code in {:?}", self.text()))
            .to_owned()
    }
}

pub async fn send(request: reqwest::RequestBuilder) -> Reply {
    let response = request.send().await.expect("request failed");
    Reply {
        status: response.status(),
        headers: response.headers().clone(),
        body: response.bytes().await.expect("read response body"),
    }
}

impl TestApp {
    pub fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }

    pub async fn get(&self, path: &str) -> Reply {
        send(self.http.get(self.url(path))).await
    }

    pub async fn get_as(&self, path: &str, token: &str) -> Reply {
        send(self.http.get(self.url(path)).bearer_auth(token)).await
    }

    pub async fn post_json(&self, path: &str, body: &Value) -> Reply {
        send(self.http.post(self.url(path)).json(body)).await
    }

    pub async fn put_json(&self, path: &str, token: Option<&str>, body: &Value) -> Reply {
        let mut request = self.http.put(self.url(path)).json(body);
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        send(request).await
    }

    pub async fn delete(&self, path: &str) -> Reply {
        send(self.http.delete(self.url(path))).await
    }

    /// POST an Overpass query the way the browser does.
    pub async fn overpass(&self, query: &str) -> Reply {
        self.overpass_at("/api/overpass", query).await
    }

    pub async fn overpass_at(&self, path: &str, query: &str) -> Reply {
        send(
            self.http
                .post(self.url(path))
                .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                .body(form_body(query)),
        )
        .await
    }

    /// Files in `dir` (relative to the data directory), sorted.
    pub fn data_files(&self, dir: &str) -> Vec<String> {
        list_files(&self.data_dir.join(dir))
    }
}

pub fn form_body(query: &str) -> String {
    form_urlencoded::Serializer::new(String::new())
        .append_pair("data", query)
        .finish()
}

pub fn list_files(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap_or_else(|e| panic!("read {}: {e}", dir.display()))
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

pub fn read_json(path: &Path) -> Value {
    serde_json::from_slice(
        &std::fs::read(path).unwrap_or_else(|e| panic!("read {}: {e}", path.display())),
    )
    .unwrap()
}

/// Poll `condition` until it holds; panic after ten seconds.
pub async fn eventually(what: &str, condition: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !condition() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

pub fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

/// A raw HTTP/1.1 GET, bypassing the URL normalisation every real client does
/// (needed to send `/../` paths). Returns status and the full response text.
pub async fn raw_get(addr: SocketAddr, target: &str) -> (u16, String) {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    stream
        .write_all(
            format!("GET {target} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n")
                .as_bytes(),
        )
        .await
        .unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.unwrap();
    let text = String::from_utf8_lossy(&raw).into_owned();
    let status = text
        .get(9..12)
        .and_then(|code| code.parse().ok())
        .unwrap_or_else(|| panic!("no status line in {text:?}"));
    (status, text)
}

// ── Mock upstream ───────────────────────────────────────────────────────────

#[derive(Clone)]
pub struct MockRequest {
    /// 1 for the first request the mock received, 2 for the second, …
    pub n: usize,
    pub method: String,
    pub path: String,
    pub query: String,
    pub headers: HeaderMap,
    pub body: String,
    pub at: Instant,
}

impl MockRequest {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).and_then(|v| v.to_str().ok())
    }

    /// A field of the form-encoded body.
    pub fn form(&self, name: &str) -> Option<String> {
        form_urlencoded::parse(self.body.as_bytes())
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.into_owned())
    }
}

pub struct MockReply {
    pub status: u16,
    pub content_type: &'static str,
    pub body: String,
    pub delay: Duration,
}

impl MockReply {
    pub fn json(body: impl Into<String>) -> Self {
        Self {
            status: 200,
            content_type: "application/json",
            body: body.into(),
            delay: Duration::ZERO,
        }
    }

    pub fn status(status: u16) -> Self {
        Self {
            status,
            content_type: "text/html",
            body: format!("<html><body>error {status}</body></html>"),
            delay: Duration::ZERO,
        }
    }

    pub fn text(content_type: &'static str, body: impl Into<String>) -> Self {
        Self {
            status: 200,
            content_type,
            body: body.into(),
            delay: Duration::ZERO,
        }
    }

    pub fn after(mut self, delay: Duration) -> Self {
        self.delay = delay;
        self
    }
}

type Responder = dyn Fn(&MockRequest) -> MockReply + Send + Sync;

struct MockState {
    respond: Box<Responder>,
    requests: Mutex<Vec<MockRequest>>,
    active: AtomicUsize,
    max_active: AtomicUsize,
}

pub struct Mock {
    /// `http://127.0.0.1:<port>` (no trailing slash).
    pub url: String,
    state: Arc<MockState>,
    server: JoinHandle<()>,
}

impl Drop for Mock {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl Mock {
    /// Number of requests received so far.
    pub fn hits(&self) -> usize {
        self.state.requests.lock().unwrap().len()
    }

    pub fn requests(&self) -> Vec<MockRequest> {
        self.state.requests.lock().unwrap().clone()
    }

    /// Highest number of requests that were being handled at the same time.
    pub fn max_concurrency(&self) -> usize {
        self.state.max_active.load(Ordering::SeqCst)
    }

    /// The URL of the Overpass interpreter on this mock.
    pub fn interpreter(&self) -> String {
        format!("{}/api/interpreter", self.url)
    }
}

/// Start a mock upstream that answers every request with whatever `respond`
/// returns (after the reply's delay) and records what it saw.
pub async fn spawn_mock(
    respond: impl Fn(&MockRequest) -> MockReply + Send + Sync + 'static,
) -> Mock {
    let state = Arc::new(MockState {
        respond: Box::new(respond),
        requests: Mutex::new(Vec::new()),
        active: AtomicUsize::new(0),
        max_active: AtomicUsize::new(0),
    });
    let router = Router::new()
        .fallback(mock_handler)
        .with_state(Arc::clone(&state));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    Mock {
        url: format!("http://{addr}"),
        state,
        server,
    }
}

async fn mock_handler(State(state): State<Arc<MockState>>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let body = axum::body::to_bytes(body, usize::MAX).await.unwrap();
    let seen = {
        let mut requests = state.requests.lock().unwrap();
        let seen = MockRequest {
            n: requests.len() + 1,
            method: parts.method.to_string(),
            path: parts.uri.path().to_owned(),
            query: parts.uri.query().unwrap_or_default().to_owned(),
            headers: parts.headers,
            body: String::from_utf8_lossy(&body).into_owned(),
            at: Instant::now(),
        };
        requests.push(seen.clone());
        seen
    };

    let active = state.active.fetch_add(1, Ordering::SeqCst) + 1;
    state.max_active.fetch_max(active, Ordering::SeqCst);
    let reply = (state.respond)(&seen);
    if !reply.delay.is_zero() {
        tokio::time::sleep(reply.delay).await;
    }
    state.active.fetch_sub(1, Ordering::SeqCst);

    (
        StatusCode::from_u16(reply.status).unwrap(),
        [(header::CONTENT_TYPE, reply.content_type)],
        reply.body,
    )
        .into_response()
}
