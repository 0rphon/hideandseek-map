//! The web app itself: everything that is not `/api` or `/healthz`.
//!
//! `tower_http::services::ServeDir` does the serving (and refuses `..`); on top
//! of that no path with a dot-segment (`.git`, `.env`, `..`, …) is ever looked
//! at, and everything is sent with `Cache-Control: no-cache` so browsers
//! revalidate on each load.

use axum::{
    body::Body,
    extract::{Request, State},
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use percent_encoding::percent_decode_str;
use tower::ServiceExt;

use crate::{error::ApiError, Shared};

pub(crate) async fn serve(State(app): State<Shared>, request: Request) -> Response {
    // The router sends `/api/` (with nothing after the slash) here rather
    // than to the API's own fallback; it is still not a file.
    let path = request.uri().path();
    if path == "/api" || path.starts_with("/api/") {
        let mut response = ApiError::not_found().into_response();
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return response;
    }

    let mut response = if is_blocked(path) {
        not_found()
    } else {
        match app.static_files.clone().oneshot(request).await {
            Ok(response) if response.status() == StatusCode::NOT_FOUND => not_found(),
            Ok(response) => response.map(Body::new),
            Err(never) => match never {},
        }
    };
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    response
}

fn not_found() -> Response {
    (StatusCode::NOT_FOUND, "Not found\n").into_response()
}

/// `true` if the (percent-decoded) path has a segment starting with a dot, or
/// cannot be decoded sensibly at all.
fn is_blocked(path: &str) -> bool {
    let Ok(decoded) = percent_decode_str(path).decode_utf8() else {
        return true;
    };
    decoded.contains('\0')
        || decoded
            .split(['/', '\\'])
            .any(|segment| segment.starts_with('.'))
}

#[cfg(test)]
mod tests {
    use super::is_blocked;

    #[test]
    fn ordinary_paths_pass() {
        for path in [
            "/",
            "/index.html",
            "/js/map.js",
            "/langs/de.js",
            "/a.b/c.d.e",
            "/file%20name.txt",
        ] {
            assert!(!is_blocked(path), "{path}");
        }
    }

    #[test]
    fn dot_segments_are_blocked_however_they_are_spelled() {
        for path in [
            "/.env",
            "/.git/config",
            "/js/.hidden",
            "/js/.hidden/file.js",
            "/..",
            "/../etc/passwd",
            "/js/../../etc/passwd",
            "/./index.html",
            "/%2e%2e/etc/passwd",
            "/%2E%2E/etc/passwd",
            "/js/%2egit/config",
            "/js%2f.git/config",
            "/js/..%2f..%2fetc/passwd",
            "/..%5c..%5cetc%5cpasswd",
            "/js\\.git",
            "/x%00.png",
            "/%ff",
        ] {
            assert!(is_blocked(path), "{path}");
        }
    }
}
