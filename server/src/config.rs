//! Runtime configuration. Everything has a default; the environment can
//! override the documented knobs, tests can override all of them.

use std::{fmt, path::PathBuf};

pub const DEFAULT_BIND: &str = "0.0.0.0:8080";

#[derive(Debug, Clone)]
pub struct Config {
    /// `BIND` — listen address.
    pub bind: String,
    /// `DATA_DIR` — game, archive, presets and cache live here.
    pub data_dir: PathBuf,
    /// `STATIC_DIR` — the web app.
    pub static_dir: PathBuf,
    /// `OVERPASS_ENDPOINTS` — comma separated, tried in order.
    pub overpass_endpoints: Vec<String>,
    /// `NOMINATIM_URL` — base URL without trailing slash.
    pub nominatim_url: String,
    /// `CACHE_TTL_DAYS` — 0 means cache entries never expire.
    pub cache_ttl_days: u64,
    /// `OVERPASS_WAIT_SECS` — how long one request waits before answering 202.
    pub overpass_wait_secs: u64,
    /// `OVERPASS_RETRY_BASE_MS` — pause after round N is N times this.
    pub overpass_retry_base_ms: u64,
    /// `NOMINATIM_MIN_INTERVAL_MS` — minimum gap between upstream requests.
    pub nominatim_min_interval_ms: u64,
    /// `HTTP_USER_AGENT` — sent to Overpass and Nominatim.
    pub http_user_agent: String,

    // ── Not read from the environment; fixed by the spec, adjustable in tests ──
    /// How many times the whole endpoint list is tried for one Overpass query.
    pub overpass_rounds: u32,
    /// Upstream Overpass requests allowed in flight at once.
    pub overpass_concurrency: usize,
    /// Timeout for one upstream Overpass request.
    pub overpass_request_timeout_secs: u64,
    /// Timeout for one upstream Nominatim request.
    pub nominatim_request_timeout_secs: u64,
    /// Delay before a failed login is answered.
    pub login_fail_delay_ms: u64,
    /// Maximum number of stored presets.
    pub max_presets: usize,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            bind: DEFAULT_BIND.to_owned(),
            data_dir: PathBuf::from("./data"),
            static_dir: PathBuf::from("./public"),
            overpass_endpoints: vec![
                "https://overpass-api.de/api/interpreter".to_owned(),
                "https://overpass.private.coffee/api/interpreter".to_owned(),
                "https://maps.mail.ru/osm/tools/overpass/api/interpreter".to_owned(),
            ],
            nominatim_url: "https://nominatim.openstreetmap.org".to_owned(),
            cache_ttl_days: 30,
            overpass_wait_secs: 75,
            overpass_retry_base_ms: 2000,
            nominatim_min_interval_ms: 1100,
            http_user_agent:
                "hideandseek-map-server/1.0 (+https://github.com/cniehaus/hideandseek-map)"
                    .to_owned(),
            overpass_rounds: 3,
            overpass_concurrency: 2,
            overpass_request_timeout_secs: 180,
            nominatim_request_timeout_secs: 30,
            login_fail_delay_ms: 750,
            max_presets: 500,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigError(pub String);

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "configuration error: {}", self.0)
    }
}

impl std::error::Error for ConfigError {}

impl Config {
    /// Defaults overridden by the process environment.
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_lookup(|name| std::env::var(name).ok())
    }

    /// Like [`Config::from_env`] but with an arbitrary variable source.
    /// Unset and empty/blank variables both mean "use the default".
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, ConfigError> {
        let get = |name: &str| {
            lookup(name)
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
        };
        let number = |name: &str, default: u64| match get(name) {
            None => Ok(default),
            Some(raw) => raw.parse::<u64>().map_err(|_| {
                ConfigError(format!(
                    "{name} must be a non-negative integer, got {raw:?}"
                ))
            }),
        };

        let mut cfg = Self::default();
        if let Some(v) = get("BIND") {
            cfg.bind = v;
        }
        if let Some(v) = get("DATA_DIR") {
            cfg.data_dir = PathBuf::from(v);
        }
        if let Some(v) = get("STATIC_DIR") {
            cfg.static_dir = PathBuf::from(v);
        }
        if let Some(v) = get("OVERPASS_ENDPOINTS") {
            cfg.overpass_endpoints = v
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect();
        }
        if let Some(v) = get("NOMINATIM_URL") {
            cfg.nominatim_url = v;
        }
        if let Some(v) = get("HTTP_USER_AGENT") {
            cfg.http_user_agent = v;
        }
        cfg.cache_ttl_days = number("CACHE_TTL_DAYS", cfg.cache_ttl_days)?;
        cfg.overpass_wait_secs = number("OVERPASS_WAIT_SECS", cfg.overpass_wait_secs)?;
        cfg.overpass_retry_base_ms = number("OVERPASS_RETRY_BASE_MS", cfg.overpass_retry_base_ms)?;
        cfg.nominatim_min_interval_ms =
            number("NOMINATIM_MIN_INTERVAL_MS", cfg.nominatim_min_interval_ms)?;

        cfg.validate()?;
        Ok(cfg)
    }

    /// Normalise and sanity-check; called by `from_lookup` and `build_app`.
    pub fn validate(&mut self) -> Result<(), ConfigError> {
        if self.overpass_endpoints.is_empty() {
            return Err(ConfigError(
                "OVERPASS_ENDPOINTS must name at least one endpoint".into(),
            ));
        }
        for endpoint in &self.overpass_endpoints {
            check_http_url("OVERPASS_ENDPOINTS", endpoint)?;
        }
        while self.nominatim_url.ends_with('/') {
            self.nominatim_url.pop();
        }
        check_http_url("NOMINATIM_URL", &self.nominatim_url)?;
        if self.nominatim_url.contains(['?', '#']) {
            return Err(ConfigError(
                "NOMINATIM_URL must not contain a query string or fragment".into(),
            ));
        }
        if self.http_user_agent.is_empty()
            || !self
                .http_user_agent
                .bytes()
                .all(|b| (0x20..0x7f).contains(&b))
        {
            return Err(ConfigError(
                "HTTP_USER_AGENT must be non-empty printable ASCII".into(),
            ));
        }
        if self.overpass_rounds == 0 || self.overpass_concurrency == 0 {
            return Err(ConfigError(
                "overpass_rounds and overpass_concurrency must be at least 1".into(),
            ));
        }
        Ok(())
    }

    /// Cache lifetime in seconds; `None` = never expires.
    pub(crate) fn cache_ttl_secs(&self) -> Option<u64> {
        (self.cache_ttl_days > 0).then(|| self.cache_ttl_days.saturating_mul(86_400))
    }
}

fn check_http_url(what: &str, raw: &str) -> Result<(), ConfigError> {
    match reqwest::Url::parse(raw) {
        Ok(url) if matches!(url.scheme(), "http" | "https") && url.has_host() => Ok(()),
        _ => Err(ConfigError(format!(
            "{what}: {raw:?} is not a valid http(s) URL"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn from(vars: &[(&str, &str)]) -> Result<Config, ConfigError> {
        let map: HashMap<String, String> = vars
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        Config::from_lookup(|name| map.get(name).cloned())
    }

    #[test]
    fn defaults_match_the_documented_table() {
        let cfg = from(&[]).unwrap();
        assert_eq!(cfg.bind, "0.0.0.0:8080");
        assert_eq!(cfg.data_dir, PathBuf::from("./data"));
        assert_eq!(cfg.static_dir, PathBuf::from("./public"));
        assert_eq!(
            cfg.overpass_endpoints,
            [
                "https://overpass-api.de/api/interpreter",
                "https://overpass.private.coffee/api/interpreter",
                "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
            ]
        );
        assert_eq!(cfg.nominatim_url, "https://nominatim.openstreetmap.org");
        assert_eq!(cfg.cache_ttl_days, 30);
        assert_eq!(cfg.overpass_wait_secs, 75);
        assert_eq!(cfg.overpass_retry_base_ms, 2000);
        assert_eq!(cfg.nominatim_min_interval_ms, 1100);
        assert_eq!(
            cfg.http_user_agent,
            "hideandseek-map-server/1.0 (+https://github.com/cniehaus/hideandseek-map)"
        );
        assert_eq!(cfg.cache_ttl_secs(), Some(30 * 86_400));
    }

    #[test]
    fn environment_overrides_are_applied() {
        let cfg = from(&[
            ("BIND", "127.0.0.1:9999"),
            ("DATA_DIR", "/data"),
            ("STATIC_DIR", "/public"),
            (
                "OVERPASS_ENDPOINTS",
                " http://a.example/api , http://b.example/api,, ",
            ),
            ("NOMINATIM_URL", "http://nominatim.example/base//"),
            ("CACHE_TTL_DAYS", "0"),
            ("OVERPASS_WAIT_SECS", "5"),
            ("OVERPASS_RETRY_BASE_MS", "10"),
            ("NOMINATIM_MIN_INTERVAL_MS", "0"),
            ("HTTP_USER_AGENT", "test-agent/2"),
        ])
        .unwrap();
        assert_eq!(cfg.bind, "127.0.0.1:9999");
        assert_eq!(cfg.data_dir, PathBuf::from("/data"));
        assert_eq!(cfg.static_dir, PathBuf::from("/public"));
        assert_eq!(
            cfg.overpass_endpoints,
            ["http://a.example/api", "http://b.example/api"]
        );
        assert_eq!(cfg.nominatim_url, "http://nominatim.example/base");
        assert_eq!(cfg.cache_ttl_secs(), None);
        assert_eq!(cfg.overpass_wait_secs, 5);
        assert_eq!(cfg.overpass_retry_base_ms, 10);
        assert_eq!(cfg.nominatim_min_interval_ms, 0);
        assert_eq!(cfg.http_user_agent, "test-agent/2");
    }

    #[test]
    fn blank_variables_fall_back_to_defaults() {
        let cfg = from(&[("BIND", "  "), ("CACHE_TTL_DAYS", "")]).unwrap();
        assert_eq!(cfg.bind, "0.0.0.0:8080");
        assert_eq!(cfg.cache_ttl_days, 30);
    }

    #[test]
    fn bad_values_are_rejected() {
        assert!(from(&[("CACHE_TTL_DAYS", "soon")]).is_err());
        assert!(from(&[("OVERPASS_WAIT_SECS", "-1")]).is_err());
        assert!(from(&[("OVERPASS_ENDPOINTS", " , ")]).is_err());
        assert!(from(&[("OVERPASS_ENDPOINTS", "ftp://x.example/api")]).is_err());
        assert!(from(&[("NOMINATIM_URL", "not a url")]).is_err());
        assert!(from(&[("NOMINATIM_URL", "http://x.example/?a=b")]).is_err());
        assert!(from(&[("HTTP_USER_AGENT", "bad\nagent")]).is_err());
    }
}
