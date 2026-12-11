//! The single shared, password-protected game.
//!
//! One game at most. Its state is a JSON object with a version counter;
//! clients write with optimistic concurrency (`baseVersion`) and read with an
//! optional long-poll. Every create/update/reset bumps a `watch` channel that
//! wakes the long-pollers.
//!
//! The state itself is only for those who know the password (the seekers).
//! The map the game is played on – city, play area, transit lines – is kept
//! beside it and is public, so the hiders can look at it too (`/game/map`).

use std::{
    io,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use argon2::{
    password_hash::{phc::PasswordHash, PasswordHasher, PasswordVerifier},
    Argon2,
};
use axum::{
    extract::{FromRequest, Request, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use subtle::ConstantTimeEq;
use tokio::{
    sync::{watch, Mutex, MutexGuard, RwLock},
    time::Instant,
};

use crate::{
    error::{run_to_completion, ApiError, ApiJson, ApiQuery},
    util::{is_valid_id, logln, now_secs, random_hex, sha256, write_atomic},
    validate::{check_password, check_state, clean_name},
    BoxError, Shared,
};

/// Longest long-poll a client may ask for.
const MAX_WAIT_SECS: u64 = 30;
/// How long a login/create may queue behind other password work before the
/// server answers 503 instead.
const AUTH_QUEUE_TIMEOUT: Duration = Duration::from_secs(20);

/// The members of a game state that describe its map: the city, the size of
/// the game, the play area, the transit lines and which administrative levels
/// the game's divisions stand for. Everything else is what was asked and
/// answered during the game, and never leaves the state.
const MAP_KEYS: [&str; 6] = ["v", "city", "size", "gz", "route", "adm"];
/// The members that tell one map from another.
const MAP_IDENTITY_KEYS: [&str; 5] = ["city", "size", "gz", "route", "adm"];

/// The map part of a game state.
fn map_of(state: &Value) -> Value {
    let map = MAP_KEYS
        .iter()
        .filter_map(|&key| Some((key.to_owned(), state.get(key)?.clone())))
        .collect();
    Value::Object(map)
}

/// Whether `state` is still played on `map`.
fn same_map(map: &Value, state: &Value) -> bool {
    MAP_IDENTITY_KEYS
        .iter()
        .all(|&key| map.get(key) == state.get(key))
}

/// Exactly what is stored in `game.json`.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Game {
    id: String,
    name: String,
    created_at: u64,
    updated_at: u64,
    version: u64,
    /// Argon2id PHC string.
    password_hash: String,
    /// Bearer token shared by everyone who knows the password.
    token: String,
    state: Arc<Value>,
    /// The map of the game, as it was when the game was started or last put
    /// on another map. Public (`GET /api/game/map`).
    #[serde(default)]
    map: Arc<Value>,
    /// Counts the maps this game has been played on.
    #[serde(default)]
    map_version: u64,
}

pub(crate) struct GameStore {
    path: PathBuf,
    archive_dir: PathBuf,
    current: RwLock<Option<Game>>,
    /// Bumped on every create/update/reset.
    changes: watch::Sender<u64>,
    /// Serialises all Argon2 work (logins and creation): one hash at a time.
    auth_gate: Mutex<()>,
    login_fail_delay: Duration,
}

impl GameStore {
    pub async fn open(data_dir: &Path, login_fail_delay: Duration) -> Result<Self, BoxError> {
        let path = data_dir.join("game.json");
        let current = match tokio::fs::read(&path).await {
            Ok(bytes) => {
                // Refuse to start rather than run without (and later overwrite) a
                // game file we cannot read.
                let mut game: Game = serde_json::from_slice(&bytes)
                    .map_err(|e| format!("{} is not a valid game file: {e}", path.display()))?;
                if !game.state.is_object() || !is_valid_id(&game.id) || game.token.is_empty() {
                    return Err(format!("{} is not a valid game file", path.display()).into());
                }
                // Written before the map was kept separately
                if !game.map.is_object() {
                    game.map = Arc::new(map_of(&game.state));
                    game.map_version = 1;
                }
                logln!(
                    "game loaded: id={} name={:?} version={}",
                    game.id,
                    game.name,
                    game.version
                );
                Some(game)
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(format!("cannot read {}: {e}", path.display()).into()),
        };
        Ok(Self {
            path,
            archive_dir: data_dir.join("archive"),
            current: RwLock::new(current),
            changes: watch::channel(0).0,
            auth_gate: Mutex::new(()),
            login_fail_delay,
        })
    }

    fn notify(&self) {
        self.changes.send_modify(|n| *n = n.wrapping_add(1));
    }

    async fn persist(&self, game: &Game) -> Result<(), ApiError> {
        let bytes = serde_json::to_vec(game).map_err(|e| ApiError::internal("encode game", e))?;
        write_atomic(self.path.clone(), Bytes::from(bytes))
            .await
            .map_err(|e| ApiError::internal("write game.json", e))
    }

    async fn auth_slot(&self) -> Result<MutexGuard<'_, ()>, ApiError> {
        tokio::time::timeout(AUTH_QUEUE_TIMEOUT, self.auth_gate.lock())
            .await
            .map_err(|_| ApiError::busy("Too many logins in progress, try again shortly.", 5))
    }

    /// 404 when there is no game, 401 when the bearer token is not its token.
    async fn authorize(&self, headers: &HeaderMap) -> Result<(), ApiError> {
        let guard = self.current.read().await;
        let game = guard.as_ref().ok_or_else(no_game)?;
        if token_matches(headers, &game.token) {
            Ok(())
        } else {
            Err(unauthorized())
        }
    }
}

// ── Errors ──────────────────────────────────────────────────────────────────

fn no_game() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "no_game", "There is no active game.")
}

fn unauthorized() -> ApiError {
    ApiError::new(
        StatusCode::UNAUTHORIZED,
        "unauthorized",
        "Missing or invalid game token.",
    )
}

fn bad_password() -> ApiError {
    ApiError::new(StatusCode::UNAUTHORIZED, "bad_password", "Wrong password.")
}

fn game_exists() -> ApiError {
    ApiError::new(
        StatusCode::CONFLICT,
        "game_exists",
        "A game is already active. Reset it before creating a new one.",
    )
}

// ── Token handling ──────────────────────────────────────────────────────────

fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let (scheme, token) = value.split_once(' ')?;
    scheme.eq_ignore_ascii_case("bearer").then(|| token.trim())
}

/// Constant-time comparison (of SHA-256 digests, so not even the length of the
/// expected token influences the timing).
fn token_matches(headers: &HeaderMap, expected: &str) -> bool {
    let Some(presented) = bearer_token(headers) else {
        return false;
    };
    let presented = sha256(presented.as_bytes());
    let expected = sha256(expected.as_bytes());
    bool::from(presented.as_slice().ct_eq(expected.as_slice()))
}

// ── Password hashing (blocking pool) ────────────────────────────────────────

async fn hash_password(password: String) -> Result<String, ApiError> {
    tokio::task::spawn_blocking(move || {
        let hash: PasswordHash = Argon2::default().hash_password(password.as_bytes())?;
        Ok::<_, argon2::password_hash::Error>(hash.to_string())
    })
    .await
    .map_err(|e| ApiError::internal("hash task", e))?
    .map_err(|e| ApiError::internal("hash password", e))
}

async fn verify_password(password: String, phc: String) -> Result<bool, ApiError> {
    tokio::task::spawn_blocking(move || {
        let parsed = PasswordHash::new(&phc)?;
        match Argon2::default().verify_password(password.as_bytes(), &parsed) {
            Ok(()) => Ok(true),
            Err(argon2::password_hash::Error::PasswordInvalid) => Ok(false),
            Err(e) => Err(e),
        }
    })
    .await
    .map_err(|e| ApiError::internal("verify task", e))?
    .map_err(|e| ApiError::internal("verify password", e))
}

// ── Handlers ────────────────────────────────────────────────────────────────

/// `GET /api/status`
pub(crate) async fn status(State(app): State<Shared>, headers: HeaderMap) -> Json<Value> {
    let guard = app.game.current.read().await;
    let (game, authed) = match guard.as_ref() {
        Some(g) => (
            json!({
                "id": g.id,
                "name": g.name,
                "createdAt": g.created_at,
                "updatedAt": g.updated_at,
                "version": g.version,
                "mapVersion": g.map_version,
            }),
            token_matches(&headers, &g.token),
        ),
        None => (Value::Null, false),
    };
    Json(json!({ "ok": true, "game": game, "authed": authed }))
}

#[derive(Deserialize)]
pub(crate) struct CreateRequest {
    name: String,
    password: String,
    state: Value,
}

/// `POST /api/game`
pub(crate) async fn create(
    State(app): State<Shared>,
    ApiJson(req): ApiJson<CreateRequest>,
) -> Result<Response, ApiError> {
    let store = &app.game;
    if store.current.read().await.is_some() {
        return Err(game_exists());
    }
    let name = clean_name(&req.name)?;
    check_password(&req.password)?;
    check_state(&req.state)?;

    let (password, state) = (req.password, req.state);
    let body = run_to_completion(async move {
        let store = &app.game;
        // Hashing is deliberately expensive; never run two at once.
        let _slot = store.auth_slot().await?;
        if store.current.read().await.is_some() {
            return Err(game_exists());
        }
        let password_hash = hash_password(password).await?;
        let now = now_secs();
        let game = Game {
            id: random_hex(8).map_err(|e| ApiError::internal("game id", e))?,
            name,
            created_at: now,
            updated_at: now,
            version: 1,
            password_hash,
            token: random_hex(32).map_err(|e| ApiError::internal("game token", e))?,
            map: Arc::new(map_of(&state)),
            map_version: 1,
            state: Arc::new(state),
        };

        let mut current = store.current.write().await;
        if current.is_some() {
            return Err(game_exists());
        }
        store.persist(&game).await?;
        let body = json!({
            "token": game.token,
            "id": game.id,
            "name": game.name,
            "version": game.version,
        });
        logln!("game created: id={} name={:?}", game.id, game.name);
        *current = Some(game);
        store.notify();
        Ok(body)
    })
    .await?;
    Ok((StatusCode::CREATED, Json(body)).into_response())
}

/// `GET /api/game/map` — no auth on purpose: the hiders have no password, and
/// they need the map to pick a station inside the play area. It holds no
/// questions and no answers (see `MAP_KEYS`).
pub(crate) async fn get_map(State(app): State<Shared>) -> Result<Json<Value>, ApiError> {
    let guard = app.game.current.read().await;
    let game = guard.as_ref().ok_or_else(no_game)?;
    Ok(Json(json!({
        "id": game.id,
        "name": game.name,
        "mapVersion": game.map_version,
        "map": &*game.map,
    })))
}

#[derive(Deserialize)]
pub(crate) struct LoginRequest {
    password: String,
}

/// `POST /api/game/login`
pub(crate) async fn login(
    State(app): State<Shared>,
    ApiJson(req): ApiJson<LoginRequest>,
) -> Result<Json<Value>, ApiError> {
    let store = &app.game;
    if store.current.read().await.is_none() {
        return Err(no_game());
    }
    // A password that could never have been set cannot be right; no need to
    // spend a hash on it.
    if check_password(&req.password).is_err() {
        return Err(bad_password());
    }

    // One attempt at a time, and a failed one holds the queue for a while:
    // a cheap global brake on guessing.
    let _slot = store.auth_slot().await?;
    let (id, password_hash) = {
        let guard = store.current.read().await;
        let game = guard.as_ref().ok_or_else(no_game)?;
        (game.id.clone(), game.password_hash.clone())
    };
    if !verify_password(req.password, password_hash).await? {
        tokio::time::sleep(store.login_fail_delay).await;
        logln!("login failed: wrong password for game {id}");
        return Err(bad_password());
    }

    // The game may have been reset (or replaced) while we were hashing.
    let guard = store.current.read().await;
    match guard.as_ref() {
        Some(game) if game.id == id => Ok(Json(json!({
            "token": game.token,
            "id": game.id,
            "name": game.name,
            "version": game.version,
        }))),
        Some(_) => Err(bad_password()),
        None => Err(no_game()),
    }
}

#[derive(Deserialize)]
pub(crate) struct StateQuery {
    since: Option<u64>,
    wait: Option<u64>,
}

#[derive(Serialize)]
struct StateResponse {
    id: String,
    name: String,
    version: u64,
    state: Arc<Value>,
}

/// `GET /api/game/state?since=<version>&wait=<secs>`
pub(crate) async fn get_state(
    State(app): State<Shared>,
    headers: HeaderMap,
    ApiQuery(query): ApiQuery<StateQuery>,
) -> Result<Response, ApiError> {
    let store = &app.game;
    let deadline = Instant::now() + Duration::from_secs(query.wait.unwrap_or(0).min(MAX_WAIT_SECS));
    // Subscribe before looking so a change between the look and the wait is
    // not missed.
    let mut changes = store.changes.subscribe();

    loop {
        {
            let guard = store.current.read().await;
            let game = guard.as_ref().ok_or_else(no_game)?;
            if !token_matches(&headers, &game.token) {
                return Err(unauthorized());
            }
            if query.since.is_none_or(|since| game.version > since) {
                let body = StateResponse {
                    id: game.id.clone(),
                    name: game.name.clone(),
                    version: game.version,
                    state: Arc::clone(&game.state),
                };
                drop(guard);
                return Ok(Json(body).into_response());
            }
        }
        tokio::select! {
            changed = changes.changed() => {
                if changed.is_err() {
                    return Ok(StatusCode::NO_CONTENT.into_response());
                }
            }
            () = tokio::time::sleep_until(deadline) => {
                return Ok(StatusCode::NO_CONTENT.into_response());
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PutRequest {
    base_version: u64,
    state: Value,
}

/// `PUT /api/game/state`
pub(crate) async fn put_state(
    State(app): State<Shared>,
    request: Request,
) -> Result<Json<Value>, ApiError> {
    let store = &app.game;
    // Check the token before reading (up to 2 MiB of) body.
    store.authorize(request.headers()).await?;
    let headers = request.headers().clone();
    let ApiJson(req) = ApiJson::<PutRequest>::from_request(request, &()).await?;
    check_state(&req.state)?;

    run_to_completion(async move {
        let store = &app.game;
        // Held across the disk write so versions hit the disk in order.
        let mut current = store.current.write().await;
        let game = current.as_ref().ok_or_else(no_game)?;
        if !token_matches(&headers, &game.token) {
            return Err(unauthorized());
        }
        if *game.state == req.state {
            // Nothing to do — also makes a retried PUT idempotent.
            return Ok(Json(json!({ "version": game.version })));
        }
        if req.base_version != game.version {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "conflict",
                "The game state was changed by someone else in the meantime.",
            )
            .with("version", game.version)
            .with("state", Value::clone(&game.state)));
        }

        let mut next = game.clone();
        next.version += 1;
        next.updated_at = now_secs().max(next.updated_at);
        next.state = Arc::new(req.state);
        if !same_map(&next.map, &next.state) {
            next.map = Arc::new(map_of(&next.state));
            next.map_version += 1;
        }
        store.persist(&next).await?;
        let version = next.version;
        *current = Some(next);
        store.notify();
        Ok(Json(json!({ "version": version })))
    })
    .await
}

#[derive(Deserialize)]
pub(crate) struct ResetRequest {
    confirm: String,
}

/// `POST /api/game/reset` — no auth on purpose; typing the game's name is the
/// confirmation, and the JSON content type keeps cross-site forms out.
pub(crate) async fn reset(
    State(app): State<Shared>,
    ApiJson(req): ApiJson<ResetRequest>,
) -> Result<Json<Value>, ApiError> {
    run_to_completion(async move {
        let store = &app.game;
        let mut current = store.current.write().await;
        let game = current.as_ref().ok_or_else(no_game)?;
        if req.confirm.trim() != game.name.trim() {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "confirm_mismatch",
                "The confirmation text does not match the game's name.",
            ));
        }

        let file_name = format!("game-{}-{}.json", now_secs(), game.id);
        let archived = store.archive_dir.join(&file_name);
        match tokio::fs::rename(&store.path, &archived).await {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                // game.json vanished behind our back; archive what we have in memory.
                let bytes =
                    serde_json::to_vec(game).map_err(|e| ApiError::internal("encode game", e))?;
                write_atomic(archived, Bytes::from(bytes))
                    .await
                    .map_err(|e| ApiError::internal("archive game", e))?;
            }
            Err(e) => return Err(ApiError::internal("archive game", e)),
        }
        logln!(
            "game reset: id={} name={:?} archived as archive/{file_name}",
            game.id,
            game.name
        );
        *current = None;
        store.notify();
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn headers(auth: &str) -> HeaderMap {
        let mut map = HeaderMap::new();
        map.insert(header::AUTHORIZATION, HeaderValue::from_str(auth).unwrap());
        map
    }

    #[test]
    fn bearer_parsing() {
        assert_eq!(bearer_token(&headers("Bearer abc")), Some("abc"));
        assert_eq!(bearer_token(&headers("bearer  abc ")), Some("abc"));
        assert_eq!(bearer_token(&headers("Basic abc")), None);
        assert_eq!(bearer_token(&headers("abc")), None);
        assert_eq!(bearer_token(&HeaderMap::new()), None);
    }

    #[test]
    fn token_comparison() {
        assert!(token_matches(&headers("Bearer s3cret"), "s3cret"));
        assert!(!token_matches(&headers("Bearer s3cre"), "s3cret"));
        assert!(!token_matches(&headers("Bearer s3cret0"), "s3cret"));
        assert!(!token_matches(&headers("Bearer "), "s3cret"));
        assert!(!token_matches(&HeaderMap::new(), "s3cret"));
    }

    #[test]
    fn the_map_is_the_setup_part_of_a_state() {
        let state = json!({
            "v": 1, "city": "Berlin", "size": "M", "adm": ["1=4", "2=9"],
            "gz": ["o:R62422"], "route": ["U2", "S1"],
            "q": ["{\"id\":\"a\"}"], "out": ["52.5,13.4"], "ban": ["radar:3"],
            "rd": ["{\"id\":\"round\"}"], "px": ["museum:n1"], "pa": [], "res": [],
            "future": true,
        });
        let map = map_of(&state);
        assert_eq!(
            map,
            json!({
                "v": 1, "city": "Berlin", "size": "M", "adm": ["1=4", "2=9"],
                "gz": ["o:R62422"], "route": ["U2", "S1"],
            })
        );
        assert_eq!(map_of(&json!({ "q": ["x"] })), json!({}));

        assert!(same_map(&map, &state));
        // Questions come and go on the same map …
        assert!(same_map(
            &map,
            &json!({
                "city": "Berlin", "size": "M", "adm": ["1=4", "2=9"],
                "gz": ["o:R62422"], "route": ["U2", "S1"], "q": [],
            })
        ));
        // … another city, size, play area, set (or order) of lines or meaning
        // of the divisions is another map.
        let with = |key: &str, value: Value| {
            let mut other = map.clone();
            other[key] = value;
            other
        };
        for other in [
            with("city", json!("Potsdam")),
            with("size", json!("L")),
            with("gz", json!([])),
            with("route", json!(["S1", "U2"])),
            with("adm", json!(["1=4"])),
            json!({ "city": "Berlin", "size": "M", "gz": ["o:R62422"], "adm": ["1=4", "2=9"] }),
        ] {
            assert!(!same_map(&map, &other), "{other}");
        }
    }

    #[tokio::test]
    async fn password_hash_round_trip() {
        let phc = hash_password("correct horse".into()).await.unwrap();
        assert!(phc.starts_with("$argon2id$"), "{phc}");
        assert!(verify_password("correct horse".into(), phc.clone())
            .await
            .unwrap());
        assert!(!verify_password("wrong horse".into(), phc).await.unwrap());
        assert!(verify_password("x".into(), "not-a-phc-string".into())
            .await
            .is_err());
    }
}
