//! Named preset maps: `presets/<id>.json`, no authentication by design.
//!
//! Metadata is indexed in memory (loaded once at start-up); the state itself is
//! only read from disk when a single preset is requested.

use std::{
    collections::HashMap,
    io,
    path::{Path, PathBuf},
};

use axum::{
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::RwLock;

use crate::{
    error::{run_to_completion, ApiError, ApiJson, ApiPath},
    util::{is_valid_id, logln, now_secs, random_hex, write_atomic},
    validate::{check_state, clean_name},
    BoxError, Shared,
};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PresetMeta {
    id: String,
    name: String,
    created_at: u64,
    updated_at: u64,
}

/// Exactly what is stored in `presets/<id>.json`.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Preset {
    id: String,
    name: String,
    created_at: u64,
    updated_at: u64,
    state: Value,
}

impl Preset {
    fn meta(&self) -> PresetMeta {
        PresetMeta {
            id: self.id.clone(),
            name: self.name.clone(),
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}

pub(crate) struct PresetStore {
    dir: PathBuf,
    max: usize,
    /// id → metadata. The write lock also serialises all file changes.
    index: RwLock<HashMap<String, PresetMeta>>,
}

impl PresetStore {
    pub fn open(data_dir: &Path, max: usize) -> Result<Self, BoxError> {
        let dir = data_dir.join("presets");
        let mut index = HashMap::new();
        let entries =
            std::fs::read_dir(&dir).map_err(|e| format!("cannot read {}: {e}", dir.display()))?;
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let Some(id) = file_name.to_str().and_then(|n| n.strip_suffix(".json")) else {
                continue;
            };
            if !is_valid_id(id) {
                continue;
            }
            // The file name is the id; whatever the file claims inside is ignored.
            let parsed = std::fs::read(entry.path())
                .map_err(|e| e.to_string())
                .and_then(|bytes| {
                    serde_json::from_slice::<Preset>(&bytes).map_err(|e| e.to_string())
                });
            match parsed {
                Ok(preset) if preset.state.is_object() => {
                    let mut meta = preset.meta();
                    meta.id = id.to_owned();
                    index.insert(id.to_owned(), meta);
                }
                Ok(_) => logln!("warning: skipping preset {id}: state is not an object"),
                Err(e) => logln!("warning: skipping preset {id}: {e}"),
            }
        }
        Ok(Self {
            dir,
            max,
            index: RwLock::new(index),
        })
    }

    pub async fn count(&self) -> usize {
        self.index.read().await.len()
    }

    /// Only ever called with an id that passed `is_valid_id`.
    fn file(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.json"))
    }

    async fn persist(&self, preset: &Preset) -> Result<(), ApiError> {
        let bytes =
            serde_json::to_vec(preset).map_err(|e| ApiError::internal("encode preset", e))?;
        write_atomic(self.file(&preset.id), Bytes::from(bytes))
            .await
            .map_err(|e| ApiError::internal("write preset", e))
    }
}

fn not_found() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "not_found", "No such preset.")
}

/// 409 if another preset (other than `except`) already uses `name`, ignoring case.
fn ensure_name_free(
    index: &HashMap<String, PresetMeta>,
    name: &str,
    except: Option<&str>,
) -> Result<(), ApiError> {
    let wanted = name.to_lowercase();
    let clash = index
        .values()
        .find(|meta| Some(meta.id.as_str()) != except && meta.name.to_lowercase() == wanted);
    match clash {
        Some(meta) => Err(ApiError::new(
            StatusCode::CONFLICT,
            "exists",
            "A preset with this name already exists.",
        )
        .with("id", meta.id.clone())),
        None => Ok(()),
    }
}

/// `GET /api/presets`
pub(crate) async fn list(State(app): State<Shared>) -> Json<Vec<PresetMeta>> {
    let mut items: Vec<PresetMeta> = app.presets.index.read().await.values().cloned().collect();
    items.sort_by_cached_key(|meta| (meta.name.to_lowercase(), meta.id.clone()));
    Json(items)
}

#[derive(Deserialize)]
pub(crate) struct CreateRequest {
    name: String,
    state: Value,
}

/// `POST /api/presets`
pub(crate) async fn create(
    State(app): State<Shared>,
    ApiJson(req): ApiJson<CreateRequest>,
) -> Result<Response, ApiError> {
    let name = clean_name(&req.name)?;
    check_state(&req.state)?;

    let meta = run_to_completion(async move {
        let store = &app.presets;
        let mut index = store.index.write().await;
        ensure_name_free(&index, &name, None)?;
        if index.len() >= store.max {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "too_many",
                format!(
                    "The limit of {} presets is reached; delete one first.",
                    store.max
                ),
            ));
        }
        let id = loop {
            let id = random_hex(8).map_err(|e| ApiError::internal("preset id", e))?;
            if !index.contains_key(&id) {
                break id;
            }
        };
        let now = now_secs();
        let preset = Preset {
            id: id.clone(),
            name,
            created_at: now,
            updated_at: now,
            state: req.state,
        };
        store.persist(&preset).await?;
        let meta = preset.meta();
        logln!("preset created: id={id} name={:?}", meta.name);
        index.insert(id, meta.clone());
        Ok(meta)
    })
    .await?;
    Ok((StatusCode::CREATED, Json(meta)).into_response())
}

/// `GET /api/presets/{id}`
pub(crate) async fn get(
    State(app): State<Shared>,
    ApiPath(id): ApiPath<String>,
) -> Result<Json<Preset>, ApiError> {
    if !is_valid_id(&id) {
        return Err(not_found());
    }
    let store = &app.presets;
    let index = store.index.read().await;
    if !index.contains_key(&id) {
        return Err(not_found());
    }
    let bytes = match tokio::fs::read(store.file(&id)).await {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Err(not_found()),
        Err(e) => return Err(ApiError::internal("read preset", e)),
    };
    drop(index);
    let mut preset: Preset =
        serde_json::from_slice(&bytes).map_err(|e| ApiError::internal("decode preset", e))?;
    preset.id = id;
    Ok(Json(preset))
}

#[derive(Deserialize)]
pub(crate) struct UpdateRequest {
    state: Value,
    #[serde(default)]
    name: Option<String>,
}

/// `PUT /api/presets/{id}`
pub(crate) async fn update(
    State(app): State<Shared>,
    ApiPath(id): ApiPath<String>,
    ApiJson(req): ApiJson<UpdateRequest>,
) -> Result<Json<PresetMeta>, ApiError> {
    if !is_valid_id(&id) {
        return Err(not_found());
    }
    let new_name = req.name.as_deref().map(clean_name).transpose()?;
    check_state(&req.state)?;

    run_to_completion(async move {
        let store = &app.presets;
        let mut index = store.index.write().await;
        let old = index.get(&id).ok_or_else(not_found)?;
        if let Some(name) = &new_name {
            ensure_name_free(&index, name, Some(&id))?;
        }
        let preset = Preset {
            id: id.clone(),
            name: new_name.unwrap_or_else(|| old.name.clone()),
            created_at: old.created_at,
            updated_at: now_secs().max(old.updated_at),
            state: req.state,
        };
        store.persist(&preset).await?;
        let meta = preset.meta();
        index.insert(id, meta.clone());
        Ok(Json(meta))
    })
    .await
}

/// `DELETE /api/presets/{id}`
pub(crate) async fn delete(
    State(app): State<Shared>,
    ApiPath(id): ApiPath<String>,
) -> Result<StatusCode, ApiError> {
    if !is_valid_id(&id) {
        return Err(not_found());
    }
    run_to_completion(async move {
        let store = &app.presets;
        let mut index = store.index.write().await;
        let Some(meta) = index.get(&id) else {
            return Err(not_found());
        };
        match tokio::fs::remove_file(store.file(&id)).await {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(ApiError::internal("delete preset", e)),
        }
        logln!("preset deleted: id={id} name={:?}", meta.name);
        index.remove(&id);
        Ok(StatusCode::NO_CONTENT)
    })
    .await
}
