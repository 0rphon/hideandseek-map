//! Backend for the Jet Lag: Hide & Seek map.
//!
//! * serves the static web app,
//! * proxies Overpass and Nominatim through a disk cache,
//! * holds one shared, password-protected game state that browsers sync,
//! * stores named preset maps.
//!
//! [`build_app`] returns the complete `axum::Router`; `main.rs` only binds a
//! socket around it, and the integration tests run it in-process.

#![forbid(unsafe_code)]

mod cache;
mod config;
mod error;
mod game;
mod health;
mod nominatim;
mod overpass;
mod presets;
mod static_files;
mod upstream;
mod util;
mod validate;

use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use axum::{
    extract::DefaultBodyLimit,
    http::{header, HeaderValue, StatusCode},
    routing::{get, post},
    Router,
};
use tower_http::{
    compression::CompressionLayer, services::ServeDir, set_header::SetResponseHeaderLayer,
};

pub use config::{Config, ConfigError, DEFAULT_BIND};
pub use health::health_check;
pub use util::log_line;

use cache::DiskCache;
use error::ApiError;
use game::GameStore;
use nominatim::Nominatim;
use overpass::{Overpass, OverpassConfig};
use presets::PresetStore;
use util::{logln, sweep_temp_files};

pub type BoxError = Box<dyn std::error::Error + Send + Sync + 'static>;

/// Default limit for request bodies (the Overpass route has a smaller one).
const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;

pub(crate) struct AppState {
    game: GameStore,
    presets: PresetStore,
    overpass: Overpass,
    nominatim: Nominatim,
    static_files: ServeDir,
}

pub(crate) type Shared = Arc<AppState>;

/// Create the data directories, load what is stored there and build the
/// application. Fails on an unusable configuration or data directory.
pub async fn build_app(mut config: Config) -> Result<Router, BoxError> {
    config.validate()?;

    let data = &config.data_dir;
    ensure_data_is_private(data, &config.static_dir)?;
    let overpass_cache = data.join("cache").join("overpass");
    let nominatim_cache = data.join("cache").join("nominatim");
    for dir in [
        data.clone(),
        data.join("archive"),
        data.join("presets"),
        overpass_cache.clone(),
        nominatim_cache.clone(),
    ] {
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("cannot create directory {}: {e}", dir.display()))?;
        sweep_temp_files(&dir);
    }
    // Again now that it exists and every symlink and `..` can be resolved.
    ensure_data_is_private(data, &config.static_dir)?;
    if !config.static_dir.join("index.html").is_file() {
        logln!(
            "warning: no index.html in STATIC_DIR {}",
            config.static_dir.display()
        );
    }

    let client = http_client(&config.http_user_agent)?;
    let ttl = config.cache_ttl_secs();
    let game = GameStore::open(data, Duration::from_millis(config.login_fail_delay_ms)).await?;
    let presets = PresetStore::open(data, config.max_presets)?;
    logln!(
        "data directory {}: {} preset(s)",
        data.display(),
        presets.count().await
    );

    let state = Arc::new(AppState {
        game,
        presets,
        overpass: Overpass::new(
            DiskCache::new(overpass_cache, ttl),
            client.clone(),
            OverpassConfig {
                endpoints: config.overpass_endpoints.clone(),
                wait: Duration::from_secs(config.overpass_wait_secs),
                retry_base: Duration::from_millis(config.overpass_retry_base_ms),
                rounds: config.overpass_rounds,
                concurrency: config.overpass_concurrency,
                request_timeout: Duration::from_secs(config.overpass_request_timeout_secs),
            },
        ),
        nominatim: Nominatim::new(
            DiskCache::new(nominatim_cache, ttl),
            client,
            config.nominatim_url.clone(),
            Duration::from_millis(config.nominatim_min_interval_ms),
            Duration::from_secs(config.nominatim_request_timeout_secs),
        ),
        static_files: ServeDir::new(&config.static_dir),
    });
    Ok(router(state))
}

/// Everything below STATIC_DIR is public, and game.json holds the game's token
/// and password hash: refuse a DATA_DIR that lies inside STATIC_DIR.
fn ensure_data_is_private(data_dir: &Path, static_dir: &Path) -> Result<(), BoxError> {
    let Ok(static_real) = std::fs::canonicalize(static_dir) else {
        return Ok(()); // no static dir, nothing is served
    };
    let data_real = resolve(data_dir);
    if data_real.starts_with(&static_real) {
        return Err(format!(
            "DATA_DIR ({}) is inside STATIC_DIR ({}); its contents would be served to everyone",
            data_real.display(),
            static_real.display()
        )
        .into());
    }
    Ok(())
}

/// `path` with symlinks and `..` resolved as far as it exists; the part that
/// does not exist yet is appended unchanged.
fn resolve(path: &Path) -> PathBuf {
    let mut existing = path;
    let mut missing = Vec::new();
    loop {
        if let Ok(real) = std::fs::canonicalize(existing) {
            return missing
                .iter()
                .rev()
                .fold(real, |path, name| path.join(name));
        }
        match (existing.parent(), existing.file_name()) {
            (Some(parent), Some(name)) => {
                missing.push(name);
                existing = if parent.as_os_str().is_empty() {
                    Path::new(".")
                } else {
                    parent
                };
            }
            _ => return path.to_path_buf(),
        }
    }
}

fn router(state: Shared) -> Router {
    let api = Router::new()
        .route("/status", get(game::status))
        .route("/game", post(game::create))
        .route("/game/login", post(game::login))
        .route("/game/map", get(game::get_map))
        .route("/game/state", get(game::get_state).put(game::put_state))
        .route("/game/reset", post(game::reset))
        .route("/presets", get(presets::list).post(presets::create))
        .route(
            "/presets/{id}",
            get(presets::get)
                .put(presets::update)
                .delete(presets::delete),
        )
        .route(
            "/overpass",
            post(overpass::handle).layer(DefaultBodyLimit::max(overpass::MAX_QUERY_BODY)),
        )
        .route("/overpass/prefetch", post(overpass::prefetch))
        .route("/nominatim/{endpoint}", get(nominatim::handle))
        .fallback(api_not_found)
        .method_not_allowed_fallback(api_method_not_allowed)
        // API answers are live data; nothing in between may keep a copy.
        .layer(SetResponseHeaderLayer::if_not_present(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-store"),
        ));

    Router::new()
        .route("/healthz", get(healthz))
        .nest("/api", api)
        .fallback(static_files::serve)
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .layer(CompressionLayer::new())
        .layer(SetResponseHeaderLayer::overriding(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        ))
        .with_state(state)
}

async fn healthz() -> &'static str {
    "ok"
}

async fn api_not_found() -> ApiError {
    ApiError::not_found()
}

async fn api_method_not_allowed() -> ApiError {
    ApiError::new(
        StatusCode::METHOD_NOT_ALLOWED,
        "method_not_allowed",
        "Method not allowed.",
    )
}

/// TLS client configuration that works in an empty (`scratch`) container:
/// rustls with the `ring` provider and the bundled Mozilla root certificates.
/// No OpenSSL, no system certificate store.
pub fn tls_client_config() -> Result<rustls::ClientConfig, rustls::Error> {
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    // rustls deprecates the ring provider only because it lacks post-quantum
    // key exchange. Its alternative, aws-lc-rs, needs cmake and a C toolchain
    // to build, which the build image deliberately does not have.
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut tls = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots)
        .with_no_client_auth();
    tls.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(tls)
}

fn http_client(user_agent: &str) -> Result<reqwest::Client, BoxError> {
    Ok(reqwest::Client::builder()
        .tls_backend_preconfigured(tls_client_config()?)
        .user_agent(user_agent)
        .gzip(true)
        .connect_timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::limited(3))
        .build()?)
}
