//! Helpers shared by the two upstream proxies.

use std::error::Error;

use bytes::{Bytes, BytesMut};

use crate::util::one_line;

/// Read a response body, refusing to buffer more than `max` (decompressed) bytes.
pub(crate) async fn read_capped(
    mut response: reqwest::Response,
    max: usize,
) -> Result<Bytes, String> {
    let too_large = || format!("response larger than {} MiB", max / (1024 * 1024));
    if response
        .content_length()
        .is_some_and(|len| len > max as u64)
    {
        return Err(too_large());
    }
    let mut buf = BytesMut::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| describe(&e))? {
        if buf.len() + chunk.len() > max {
            return Err(too_large());
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf.freeze())
}

/// A short, client-presentable description of a failed upstream request.
pub(crate) fn describe(err: &reqwest::Error) -> String {
    let kind = if err.is_timeout() {
        "timed out"
    } else if err.is_connect() {
        "connection failed"
    } else if err.is_redirect() {
        "too many redirects"
    } else if err.is_body() || err.is_decode() {
        "error while reading the response"
    } else {
        "request failed"
    };
    // The innermost cause is the informative bit ("Connection refused",
    // "invalid peer certificate: …").
    let mut cause: Option<&(dyn Error + 'static)> = err.source();
    while let Some(next) = cause.and_then(Error::source) {
        cause = Some(next);
    }
    match cause {
        Some(cause) if !err.is_timeout() => {
            format!("{kind} ({})", one_line(&cause.to_string(), 120))
        }
        _ => kind.to_owned(),
    }
}

/// `host[:port]` of a URL, for log lines and error messages.
pub(crate) fn host_of(url: &str) -> String {
    match reqwest::Url::parse(url) {
        Ok(parsed) => match (parsed.host_str(), parsed.port()) {
            (Some(host), Some(port)) => format!("{host}:{port}"),
            (Some(host), None) => host.to_owned(),
            _ => url.to_owned(),
        },
        Err(_) => url.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_extraction() {
        assert_eq!(
            host_of("https://overpass-api.de/api/interpreter"),
            "overpass-api.de"
        );
        assert_eq!(host_of("http://127.0.0.1:4711/x"), "127.0.0.1:4711");
        assert_eq!(host_of("nonsense"), "nonsense");
    }
}
