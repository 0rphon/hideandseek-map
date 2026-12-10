//! Input validation shared by games and presets.

use std::io;

use axum::http::StatusCode;
use serde_json::Value;

use crate::error::ApiError;

pub(crate) const MAX_NAME_CHARS: usize = 60;
pub(crate) const MAX_PASSWORD_CHARS: usize = 200;
/// Upper bound for a `state` object, measured as compact JSON.
pub(crate) const MAX_STATE_BYTES: usize = 1024 * 1024;

/// Trim and check a game/preset name: 1–60 characters, no control characters.
pub(crate) fn clean_name(raw: &str) -> Result<String, ApiError> {
    let name = raw.trim();
    let chars = name.chars().count();
    if chars == 0 || chars > MAX_NAME_CHARS {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_name",
            format!("The name must be 1 to {MAX_NAME_CHARS} characters long."),
        ));
    }
    if name.chars().any(char::is_control) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_name",
            "The name must not contain control characters.",
        ));
    }
    Ok(name.to_owned())
}

/// 1–200 characters, taken verbatim (no trimming).
pub(crate) fn check_password(password: &str) -> Result<(), ApiError> {
    let chars = password.chars().count();
    if chars == 0 || chars > MAX_PASSWORD_CHARS {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_password",
            format!("The password must be 1 to {MAX_PASSWORD_CHARS} characters long."),
        ));
    }
    Ok(())
}

/// `state` is opaque to the server but must be a JSON object of sane size.
pub(crate) fn check_state(state: &Value) -> Result<(), ApiError> {
    if !state.is_object() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_state",
            "\"state\" must be a JSON object.",
        ));
    }
    if serialized_len(state) > MAX_STATE_BYTES {
        return Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "state_too_large",
            format!("\"state\" must not exceed {MAX_STATE_BYTES} bytes of JSON."),
        ));
    }
    Ok(())
}

/// Length of the compact JSON encoding without allocating it.
fn serialized_len(value: &Value) -> usize {
    struct Counter(usize);
    impl io::Write for Counter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0 += buf.len();
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    let mut counter = Counter(0);
    match serde_json::to_writer(&mut counter, value) {
        Ok(()) => counter.0,
        Err(_) => usize::MAX,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn names_are_trimmed_and_bounded() {
        assert_eq!(clean_name("  Berlin  ").unwrap(), "Berlin");
        assert_eq!(clean_name(&"ä".repeat(60)).unwrap().chars().count(), 60);
        assert!(clean_name("").is_err());
        assert!(clean_name("   ").is_err());
        assert!(clean_name(&"x".repeat(61)).is_err());
        assert!(clean_name("a\nb").is_err());
        assert!(clean_name("a\u{7f}b").is_err());
        assert!(clean_name("a\u{0}b").is_err());
    }

    #[test]
    fn passwords_are_bounded_but_not_trimmed() {
        assert!(check_password(" ").is_ok());
        assert!(check_password(&"p".repeat(200)).is_ok());
        assert!(check_password("").is_err());
        assert!(check_password(&"p".repeat(201)).is_err());
    }

    #[test]
    fn state_must_be_an_object_of_limited_size() {
        assert!(check_state(&json!({})).is_ok());
        assert!(check_state(&json!({"a": [1, 2, {"b": null}]})).is_ok());
        assert!(check_state(&json!([])).is_err());
        assert!(check_state(&json!("x")).is_err());
        assert!(check_state(&json!(null)).is_err());
        assert!(check_state(&json!(1)).is_err());

        // {"k":"…"} is 8 bytes of framing around the string.
        let fits = json!({"k": "x".repeat(MAX_STATE_BYTES - 8)});
        assert_eq!(serialized_len(&fits), MAX_STATE_BYTES);
        assert!(check_state(&fits).is_ok());
        let too_big = json!({"k": "x".repeat(MAX_STATE_BYTES - 7)});
        assert!(check_state(&too_big).is_err());
    }
}
