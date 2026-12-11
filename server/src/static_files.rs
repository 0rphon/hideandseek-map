//! The web app itself: everything that is not `/api` or `/healthz`.
//!
//! `tower_http::services::ServeDir` does the serving (and refuses `..`); on top
//! of that no path with a dot-segment (`.git`, `.env`, `..`, …) is ever looked
//! at.
//!
//! Caching. The page is built from some forty scripts, and it does not start
//! if a browser pairs the page of one version with a script of another.
//! Whatever sits between the server and the screen (a CDN, the browser's own
//! cache) may keep a file for longer than it was told to – Cloudflare, for
//! one, tells browsers to keep `.js` and `.css` for hours unless configured
//! otherwise. So nothing is left to that:
//!
//! - the page itself is never stored (`no-store`), and
//! - it names each script and style sheet of the site by its content:
//!   `js/map.js` goes out as `_v/<hash of the file>/js/map.js`. A changed
//!   file is a new address that no cache has seen, and an address that
//!   matches its file may be kept forever.
//!
//! Everything else is sent with `no-cache`, so browsers revalidate each time.

use std::{
    collections::HashMap,
    path::{Component, Path, PathBuf},
    sync::{Mutex, PoisonError},
    time::SystemTime,
};

use axum::{
    body::Body,
    extract::{Request, State},
    http::{header, HeaderValue, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use percent_encoding::percent_decode_str;
use sha2::{Digest, Sha256};
use tower::ServiceExt;
use tower_http::services::ServeDir;

use crate::{error::ApiError, Shared};

/// Where the files named by their content live: `/_v/<stamp>/<file>`
const VERSIONED: &str = "/_v/";

const REVALIDATE: HeaderValue = HeaderValue::from_static("no-cache");
const NEVER_STORE: HeaderValue = HeaderValue::from_static("no-store");
const KEEP_FOREVER: HeaderValue = HeaderValue::from_static("public, max-age=31536000, immutable");

/// The files of the web app.
pub(crate) struct Site {
    root: PathBuf,
    files: ServeDir,
    /// The stamps worked out so far
    stamps: Mutex<HashMap<PathBuf, Stamp>>,
}

/// The stamp of a file, with what the file looked like when it was made
struct Stamp {
    len: u64,
    modified: Option<SystemTime>,
    stamp: String,
}

impl Site {
    pub(crate) fn new(root: &Path) -> Self {
        Self {
            root: root.to_owned(),
            files: ServeDir::new(root),
            stamps: Mutex::new(HashMap::new()),
        }
    }

    /// What a file of the site is named by: the start of its SHA-256.
    /// `None` if there is no such file.
    async fn stamp(&self, file: &str) -> Option<String> {
        let file = Path::new(file);
        if !file.components().all(|c| matches!(c, Component::Normal(_))) {
            return None;
        }
        let path = self.root.join(file);
        let meta = tokio::fs::metadata(&path).await.ok()?;
        if !meta.is_file() {
            return None;
        }
        let (len, modified) = (meta.len(), meta.modified().ok());
        {
            let stamps = self.stamps.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(known) = stamps.get(&path) {
                if known.len == len && known.modified == modified {
                    return Some(known.stamp.clone());
                }
            }
        }
        let content = tokio::fs::read(&path).await.ok()?;
        let stamp: String = Sha256::digest(&content)
            .iter()
            .take(6)
            .map(|byte| format!("{byte:02x}"))
            .collect();
        self.stamps
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(
                path,
                Stamp {
                    len,
                    modified,
                    stamp: stamp.clone(),
                },
            );
        Some(stamp)
    }

    /// index.html, with the scripts and style sheets of the site named by
    /// their content. `None` if there is no index.html.
    async fn page(&self) -> Option<String> {
        let html = tokio::fs::read_to_string(self.root.join("index.html"))
            .await
            .ok()?;
        let mut page = String::with_capacity(html.len() + 2048);
        let mut copied = 0;
        for (at, file) in local_assets(&html) {
            let Some(stamp) = self.stamp(file).await else {
                continue; // not there: the browser will say so
            };
            page.push_str(&html[copied..at]);
            page.push_str(&VERSIONED[1..]);
            page.push_str(&stamp);
            page.push('/');
            copied = at;
        }
        page.push_str(&html[copied..]);
        Some(page)
    }
}

pub(crate) async fn serve(State(app): State<Shared>, mut request: Request) -> Response {
    let site = &app.site;
    // The router sends `/api/` (with nothing after the slash) here rather
    // than to the API's own fallback; it is still not a file.
    let path = request.uri().path();
    if path == "/api" || path.starts_with("/api/") {
        let mut response = ApiError::not_found().into_response();
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, NEVER_STORE);
        return response;
    }
    if is_blocked(path) {
        return cached(not_found(), REVALIDATE);
    }

    // The page
    if matches!(path, "/" | "/index.html")
        && matches!(*request.method(), Method::GET | Method::HEAD)
    {
        if let Some(page) = site.page().await {
            let headers = [(header::CONTENT_TYPE, "text/html; charset=utf-8")];
            return cached((headers, page).into_response(), NEVER_STORE);
        }
    }

    // A file named by its content: serve the file, and let it be kept for
    // good if that is (still) what it holds
    let mut keep = false;
    if let Some(named) = path.strip_prefix(VERSIONED) {
        let Some((stamp, file, uri)) = versioned(named, request.uri()) else {
            return cached(not_found(), REVALIDATE);
        };
        keep = site.stamp(&file).await.is_some_and(|now| now == stamp);
        *request.uri_mut() = uri;
    }

    let response = match site.files.clone().oneshot(request).await {
        Ok(response) if response.status() == StatusCode::NOT_FOUND => not_found(),
        Ok(response) => response.map(Body::new),
        Err(never) => match never {},
    };
    let found = response.status().is_success() || response.status() == StatusCode::NOT_MODIFIED;
    cached(
        response,
        if keep && found {
            KEEP_FOREVER
        } else {
            REVALIDATE
        },
    )
}

fn cached(mut response: Response, how: HeaderValue) -> Response {
    response.headers_mut().insert(header::CACHE_CONTROL, how);
    response
}

/// Takes `<stamp>/<file>` (what follows `/_v/`) apart: the stamp, the file it
/// should belong to, and the address of that file for `ServeDir`.
fn versioned(named: &str, uri: &Uri) -> Option<(String, String, Uri)> {
    let (stamp, file) = named.split_once('/')?;
    if file.is_empty() || file.ends_with('/') {
        return None; // a folder is not a file to keep
    }
    let decoded = percent_decode_str(file).decode_utf8().ok()?.into_owned();
    let mut address = format!("/{file}");
    if let Some(query) = uri.query() {
        address.push('?');
        address.push_str(query);
    }
    Some((stamp.to_owned(), decoded, address.parse().ok()?))
}

/// The scripts and style sheets of the site that a page names: where each
/// `src="…"` / `href="…"` value starts in `html`, and the value.
fn local_assets(html: &str) -> Vec<(usize, &str)> {
    let mut found = Vec::new();
    for attribute in ["src=\"", "href=\""] {
        let mut from = 0;
        while let Some(at) = html[from..].find(attribute) {
            let start = from + at + attribute.len();
            let Some(len) = html[start..].find('"') else {
                break;
            };
            let value = &html[start..start + len];
            let own_word = html[..from + at]
                .chars()
                .next_back()
                .is_some_and(char::is_whitespace);
            if own_word && is_local_asset(value) {
                found.push((start, value));
            }
            from = start + len;
        }
    }
    found.sort_unstable_by_key(|(start, _)| *start);
    found
}

/// `js/map.js`, `style.css` – not `https://…`, `/absolute.js`, `x.js?v=1`
fn is_local_asset(url: &str) -> bool {
    (url.ends_with(".js") || url.ends_with(".css"))
        && !url.starts_with('/')
        && !url.contains([':', '?', '#', '%', '\\'])
        && !is_blocked(url)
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
    use super::{is_blocked, local_assets, versioned};

    #[test]
    fn finds_the_sites_own_scripts_and_style_sheets() {
        let html = concat!(
            "<link rel=\"stylesheet\" href=\"https://unpkg.com/leaflet@1.9.4/dist/leaflet.css\" />\n",
            "<link\n  rel=\"stylesheet\"\n  href=\"style.css\"\n/>\n",
            "<script src=\"langs/de.js\"></script>\n",
            "<script>const src = \"inline.js\"; x.dataset.src=\"data.js\";</script>\n",
            "<a href=\"docs/readme.html\">read</a><img src=\"icon.png\" data-src=\"lazy.js\" />\n",
            "<script src=\"//cdn.example/x.js\"></script><script src=\"/abs.js\"></script>\n",
            "<script src=\"js/a.js?v=1\"></script><script src=\"../up.js\"></script>\n",
            "<script src=\".hidden/x.js\"></script><script src=\"js/%2e%2e/x.js\"></script>\n",
            "<script defer src=\"js/map.js\"></script>",
        );
        let found: Vec<&str> = local_assets(html).into_iter().map(|(_, url)| url).collect();
        assert_eq!(found, ["style.css", "langs/de.js", "js/map.js"]);
        for (at, url) in local_assets(html) {
            assert_eq!(&html[at..at + url.len()], url);
        }
        assert!(local_assets("<script src=\"js/unfinished.js").is_empty());
    }

    #[test]
    fn takes_versioned_addresses_apart() {
        let uri = "/_v/0a1b2c/js/map.js?x=1".parse().unwrap();
        let (stamp, file, address) = versioned("0a1b2c/js/map.js", &uri).unwrap();
        assert_eq!((stamp.as_str(), file.as_str()), ("0a1b2c", "js/map.js"));
        assert_eq!(address.to_string(), "/js/map.js?x=1");

        let (_, file, address) =
            versioned("x/a%20b.js", &"/_v/x/a%20b.js".parse().unwrap()).unwrap();
        assert_eq!(file, "a b.js");
        assert_eq!(address.path(), "/a%20b.js");

        assert!(versioned("no-file", &"/_v/no-file".parse().unwrap()).is_none());
        assert!(versioned("x/", &"/_v/x/".parse().unwrap()).is_none());
        assert!(versioned("x/js/", &"/_v/x/js/".parse().unwrap()).is_none());
        assert!(versioned("x/%ff", &"/_v/x/%ff".parse().unwrap()).is_none());
    }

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
