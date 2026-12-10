//! The real executable: configuration from the environment, `--health`, and
//! shutdown on SIGTERM. Everything else is tested in-process.

mod common;

use std::{
    io::{Read, Write},
    net::TcpStream,
    path::Path,
    process::{Child, Command, ExitStatus, Stdio},
    time::{Duration, Instant},
};

const BIN: &str = env!("CARGO_BIN_EXE_hideandseek-server");

/// Kills the server if a test fails half-way.
struct Server(Child);

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Server {
    fn start(root: &Path, port: u16) -> Self {
        let public = root.join("public");
        std::fs::create_dir_all(&public).unwrap();
        std::fs::write(public.join("index.html"), common::INDEX_HTML).unwrap();
        let child = Command::new(BIN)
            .env_clear()
            .env("BIND", format!("127.0.0.1:{port}"))
            .env("DATA_DIR", root.join("data"))
            .env("STATIC_DIR", &public)
            .env("OVERPASS_ENDPOINTS", "http://127.0.0.1:9/api/interpreter")
            .env("NOMINATIM_URL", "http://127.0.0.1:9")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .expect("start the server binary");
        let server = Self(child);
        let deadline = Instant::now() + Duration::from_secs(20);
        while !health(port).success() {
            assert!(Instant::now() < deadline, "the server never became healthy");
            std::thread::sleep(Duration::from_millis(50));
        }
        server
    }

    fn signal(&self, signal: &str) {
        let status = Command::new("kill")
            .args([signal, &self.0.id().to_string()])
            .status()
            .expect("run kill");
        assert!(status.success());
    }

    /// Wait for the process to end; returns its exit status and stderr.
    fn wait(mut self, limit: Duration) -> (ExitStatus, String) {
        let deadline = Instant::now() + limit;
        let status = loop {
            if let Some(status) = self.0.try_wait().unwrap() {
                break status;
            }
            assert!(
                Instant::now() < deadline,
                "the server did not exit within {limit:?}"
            );
            std::thread::sleep(Duration::from_millis(50));
        };
        let mut log = String::new();
        self.0
            .stderr
            .take()
            .unwrap()
            .read_to_string(&mut log)
            .unwrap();
        (status, log)
    }
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

/// `hideandseek-server --health` for a server on `port`.
fn health(port: u16) -> ExitStatus {
    Command::new(BIN)
        .arg("--health")
        .env_clear()
        // Bound to all interfaces, as in the container.
        .env("BIND", format!("0.0.0.0:{port}"))
        .stderr(Stdio::null())
        .status()
        .unwrap()
}

/// One HTTP/1.1 exchange on a fresh connection; returns the whole response.
fn http(port: u16, request: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(20)))
        .unwrap();
    stream.write_all(request.as_bytes()).unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    response
}

fn get(port: u16, path: &str) -> String {
    http(
        port,
        &format!("GET {path} HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n"),
    )
}

#[test]
fn runs_reports_health_and_stops_on_sigterm() {
    let tmp = common::temp_dir();
    let port = free_port();
    assert_eq!(health(port).code(), Some(1), "nothing is running yet");

    let server = Server::start(tmp.path(), port);
    assert_eq!(health(port).code(), Some(0));

    let index = get(port, "/");
    assert!(index.starts_with("HTTP/1.1 200"), "{index}");
    assert!(index.ends_with(common::INDEX_HTML));
    let status = get(port, "/api/status");
    let status: serde_json::Value =
        serde_json::from_str(status.split("\r\n\r\n").nth(1).unwrap()).unwrap();
    assert_eq!(
        status,
        serde_json::json!({ "ok": true, "game": null, "authed": false })
    );
    // The data layout is created on start.
    assert_eq!(
        common::list_files(&tmp.path().join("data")),
        ["archive", "cache", "presets"]
    );
    assert_eq!(
        common::list_files(&tmp.path().join("data").join("cache")),
        ["nominatim", "overpass"]
    );

    server.signal("-TERM");
    let (status, log) = server.wait(Duration::from_secs(10));
    assert_eq!(status.code(), Some(0), "{log}");
    assert!(log.contains("starting: bind=127.0.0.1:"), "{log}");
    assert!(log.contains("listening on http://127.0.0.1:"), "{log}");
    assert!(log.contains("SIGTERM received"), "{log}");
    assert!(log.trim_end().ends_with("stopped"), "{log}");
    assert_eq!(health(port).code(), Some(1));
}

#[test]
fn sigint_stops_it_even_with_a_long_poll_hanging() {
    let tmp = common::temp_dir();
    let port = free_port();
    let server = Server::start(tmp.path(), port);

    let body = r#"{"name":"Shutdown","password":"pw","state":{"kept":true}}"#;
    let created = http(
        port,
        &format!(
            "POST /api/game HTTP/1.1\r\nHost: test\r\nContent-Type: application/json\r\n\
             Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        ),
    );
    assert!(created.starts_with("HTTP/1.1 201"), "{created}");
    let json: serde_json::Value =
        serde_json::from_str(created.split("\r\n\r\n").nth(1).unwrap()).unwrap();
    let token = json["token"].as_str().unwrap();

    // A client parked in a 30 s long-poll.
    let mut parked = TcpStream::connect(("127.0.0.1", port)).unwrap();
    parked
        .write_all(
            format!(
                "GET /api/game/state?since=1&wait=30 HTTP/1.1\r\nHost: test\r\n\
                 Authorization: Bearer {token}\r\n\r\n"
            )
            .as_bytes(),
        )
        .unwrap();
    std::thread::sleep(Duration::from_millis(300));

    let started = Instant::now();
    server.signal("-INT");
    let (status, log) = server.wait(Duration::from_secs(15));
    let took = started.elapsed();
    assert_eq!(status.code(), Some(0), "{log}");
    assert!(log.contains("SIGINT received"), "{log}");
    assert!(log.contains("grace period over"), "{log}");
    assert!(
        took >= Duration::from_secs(4) && took < Duration::from_secs(12),
        "{took:?}"
    );
    drop(parked);

    // The game was on disk all along.
    let stored = common::read_json(&tmp.path().join("data").join("game.json"));
    assert_eq!(stored["name"], "Shutdown");
    assert_eq!(stored["state"], serde_json::json!({ "kept": true }));
}

#[test]
fn command_line_and_configuration_errors() {
    let run = |args: &[&str], env: &[(&str, &str)]| {
        let output = Command::new(BIN)
            .args(args)
            .env_clear()
            .envs(env.iter().copied())
            .output()
            .unwrap();
        (
            output.status.code(),
            String::from_utf8_lossy(&output.stdout).into_owned(),
            String::from_utf8_lossy(&output.stderr).into_owned(),
        )
    };

    let (code, stdout, _) = run(&["--help"], &[]);
    assert_eq!(code, Some(0));
    assert!(stdout.contains("--health") && stdout.contains("OVERPASS_ENDPOINTS"));

    let (code, stdout, _) = run(&["--version"], &[]);
    assert_eq!(code, Some(0));
    assert!(stdout.starts_with("hideandseek-server "));

    let (code, _, stderr) = run(&["--frobnicate"], &[]);
    assert_eq!(code, Some(2));
    assert!(stderr.contains("unknown argument"));

    // Bad configuration: say so and exit, do not start half-configured.
    for (name, value) in [
        ("CACHE_TTL_DAYS", "forever"),
        ("OVERPASS_ENDPOINTS", "not-a-url"),
        ("NOMINATIM_URL", "ftp://example.org"),
    ] {
        let (code, _, stderr) = run(&[], &[(name, value)]);
        assert_eq!(code, Some(1), "{name}={value}");
        assert!(
            stderr.contains("configuration error") && stderr.contains(name),
            "{stderr}"
        );
    }

    let (code, _, stderr) = run(&["--health"], &[("BIND", "nonsense")]);
    assert_eq!(code, Some(1));
    assert!(stderr.contains("unhealthy"), "{stderr}");
}
