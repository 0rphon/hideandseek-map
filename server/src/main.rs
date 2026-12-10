#![forbid(unsafe_code)]

use std::{future::IntoFuture, process::ExitCode, time::Duration};

use axum::serve::ListenerExt;
use hideandseek_server::{build_app, health_check, log_line, BoxError, Config, DEFAULT_BIND};
use tokio::{net::TcpListener, sync::watch};

/// After SIGTERM/SIGINT, in-flight requests (long-polls, slow upstream waits)
/// get this long before the process exits anyway. All state is written
/// atomically at the time of the change, so nothing is lost by exiting.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(5);

const USAGE: &str = "\
Usage: hideandseek-server [--health | --version | --help]

Without arguments: run the server. Configuration comes from the environment:
  BIND, DATA_DIR, STATIC_DIR, OVERPASS_ENDPOINTS, NOMINATIM_URL, CACHE_TTL_DAYS,
  OVERPASS_WAIT_SECS, OVERPASS_RETRY_BASE_MS, NOMINATIM_MIN_INTERVAL_MS,
  HTTP_USER_AGENT

  --health   GET /healthz on the local server (port taken from BIND);
             exit status 0 if it answers 200, 1 otherwise";

fn main() -> ExitCode {
    match std::env::args().nth(1).as_deref() {
        None => {}
        Some("--health") => {
            let bind = std::env::var("BIND")
                .ok()
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| DEFAULT_BIND.to_owned());
            return match health_check(&bind) {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => {
                    eprintln!("unhealthy: {e}");
                    ExitCode::FAILURE
                }
            };
        }
        Some("--version" | "-V") => {
            println!("hideandseek-server {}", env!("CARGO_PKG_VERSION"));
            return ExitCode::SUCCESS;
        }
        Some("--help" | "-h") => {
            println!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        Some(other) => {
            eprintln!("unknown argument {other:?}\n\n{USAGE}");
            return ExitCode::from(2);
        }
    }

    let config = match Config::from_env() {
        Ok(config) => config,
        Err(e) => {
            log_line(&format!("fatal: {e}"));
            return ExitCode::FAILURE;
        }
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(e) => {
            log_line(&format!("fatal: cannot start the async runtime: {e}"));
            return ExitCode::FAILURE;
        }
    };
    let result = runtime.block_on(run(config));
    // Detached upstream fetches are simply dropped.
    runtime.shutdown_timeout(Duration::from_secs(2));
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            log_line(&format!("fatal: {e}"));
            ExitCode::FAILURE
        }
    }
}

async fn run(config: Config) -> Result<(), BoxError> {
    log_line(&format!(
        "hideandseek-server {} starting: bind={} data_dir={} static_dir={} \
         overpass_endpoints={} nominatim_url={} cache_ttl_days={} overpass_wait_secs={} \
         overpass_retry_base_ms={} nominatim_min_interval_ms={} user_agent={:?}",
        env!("CARGO_PKG_VERSION"),
        config.bind,
        config.data_dir.display(),
        config.static_dir.display(),
        config.overpass_endpoints.join(","),
        config.nominatim_url,
        config.cache_ttl_days,
        config.overpass_wait_secs,
        config.overpass_retry_base_ms,
        config.nominatim_min_interval_ms,
        config.http_user_agent,
    ));

    let app = build_app(config.clone()).await?;
    let listener = TcpListener::bind(&config.bind)
        .await
        .map_err(|e| format!("cannot listen on {}: {e}", config.bind))?;
    log_line(&format!("listening on http://{}", listener.local_addr()?));
    let listener = listener.tap_io(|stream| {
        let _ = stream.set_nodelay(true);
    });

    let (stop_tx, stop_rx) = watch::channel(false);
    tokio::spawn(async move {
        shutdown_signal().await;
        let _ = stop_tx.send(true);
        // Keep the sender alive so the receivers below see the value, not a
        // closed channel.
        std::future::pending::<()>().await;
    });

    let mut graceful = stop_rx.clone();
    let server = axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            let _ = graceful.wait_for(|stop| *stop).await;
        })
        .into_future();
    let mut forced = stop_rx;
    tokio::select! {
        result = server => result?,
        () = async move {
            let _ = forced.wait_for(|stop| *stop).await;
            tokio::time::sleep(SHUTDOWN_GRACE).await;
        } => {
            log_line("grace period over, closing the remaining connections");
        }
    }
    log_line("stopped");
    Ok(())
}

/// Resolves on SIGTERM (docker stop) or SIGINT (Ctrl-C).
async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        match (
            signal(SignalKind::terminate()),
            signal(SignalKind::interrupt()),
        ) {
            (Ok(mut term), Ok(mut int)) => {
                tokio::select! {
                    _ = term.recv() => log_line("SIGTERM received, shutting down"),
                    _ = int.recv() => log_line("SIGINT received, shutting down"),
                }
            }
            _ => {
                log_line("error: cannot install signal handlers");
                std::future::pending::<()>().await;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
        log_line("interrupt received, shutting down");
    }
}
