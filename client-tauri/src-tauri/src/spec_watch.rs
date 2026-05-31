//! Watch `{sync_root}/{project_slug}/{code}/spec/` per-requirement so the
//! submitter can drop spec files into a folder and have them auto-uploaded
//! as attachments. Append-only — local deletions never delete remote
//! attachments (too easy to misfire when the user clears the folder).
//!
//! Dedup is SHA256-based: before uploading we list existing attachments on
//! the server and skip any with matching sha256. This handles re-saves of
//! the same file (notify often fires multiple events) and resumes after
//! crash without re-uploading.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use notify::{RecursiveMode, Watcher};
use notify_debouncer_full::{new_debouncer, DebounceEventResult, Debouncer, FileIdMap};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};
use tracing::{info, warn};

use crate::config::ConfigState;
use crate::error::{Error, Result};
use crate::http;
use crate::sync::{ensure_dir_inside_root, safe_component};
use crate::upload::{upload_file_with_cancel, UploadProgress, UploadUrls};

type DebouncerHandle = Debouncer<notify::RecommendedWatcher, FileIdMap>;

#[allow(dead_code)]
struct WatcherHandles {
    debouncer: DebouncerHandle,
    pending_watcher: notify::RecommendedWatcher,
}

static WATCHERS: Lazy<Mutex<HashMap<String, WatcherHandles>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static INFLIGHT_SHAS: Lazy<Mutex<HashMap<String, HashMap<String, u64>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static RETRYING_PATHS: Lazy<Mutex<HashMap<String, HashMap<PathBuf, RetryMarker>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static PENDING_PATHS: Lazy<Mutex<HashMap<String, HashMap<PathBuf, u64>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static WATCH_CONTROL: Lazy<Mutex<WatchControl>> = Lazy::new(|| Mutex::new(WatchControl::default()));

const WATCHABLE_STATUSES: &[&str] = &["draft", "clarifying", "summary_ready"];
const MAX_STABILITY_RETRIES: u8 = 5;
const STABILITY_RETRY_DELAY: Duration = Duration::from_secs(3);

#[derive(Default)]
struct WatchControl {
    latest_tokens: HashMap<String, u64>,
    active_generations: HashMap<String, u64>,
    stop_requests: HashSet<String>,
}

#[derive(Clone)]
struct PendingPath {
    path: PathBuf,
    retry_attempt: u8,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RetryState {
    Sleeping,
    Processing,
}

#[derive(Debug, PartialEq, Eq)]
enum RetryDecision {
    Schedule(u8),
    Clear,
}

#[derive(Clone, Copy)]
struct RetryMarker {
    generation: u64,
    attempt: u8,
    state: RetryState,
    queued: bool,
}

enum SnapshotFailure {
    Retry(String),
    Skip(String),
}

impl fmt::Display for SnapshotFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Retry(message) | Self::Skip(message) => f.write_str(message),
        }
    }
}

impl WatchControl {
    fn bump_token(&mut self, req_id: &str) -> u64 {
        let next = self
            .latest_tokens
            .get(req_id)
            .copied()
            .unwrap_or(0)
            .checked_add(1)
            .unwrap_or(u64::MAX);
        self.latest_tokens.insert(req_id.to_string(), next);
        next
    }
}

pub fn spec_folder(state: &ConfigState, project_slug: &str, code: &str) -> Result<PathBuf> {
    let sync_root = state.read().sync_root.clone();
    let root = PathBuf::from(sync_root);
    let folder = root
        .join(safe_component(project_slug, "project")?)
        .join(safe_component(code, "requirement")?)
        .join("spec");
    Ok(folder)
}

pub async fn start(app: AppHandle, state: ConfigState, req_id: String) -> Result<PathBuf> {
    let generation = begin_start(&req_id);

    // Look up project_slug + code so we know what folder to watch.
    let client = http::client(&state);
    let url = http::url(&state, &format!("/api/requirements/{req_id}"));
    let meta: serde_json::Value = http::with_auth(client.get(&url), &state)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let slug = meta
        .get("project_slug")
        .and_then(|v| v.as_str())
        .ok_or_else(|| Error::Other("requirement missing project_slug".into()))?
        .to_string();
    let code = meta
        .get("code")
        .and_then(|v| v.as_str())
        .ok_or_else(|| Error::Other("requirement missing code".into()))?
        .to_string();

    let folder = spec_folder(&state, &slug, &code)?;
    let sync_root = PathBuf::from(state.read().sync_root.clone());
    ensure_dir_inside_root(&sync_root, &folder).await?;
    std::fs::create_dir_all(&folder)?;
    ensure_dir_inside_root(&sync_root, &folder).await?;

    let folder_for_handler = folder.clone();
    let app_for_handler = app.clone();
    let state_for_handler = state.clone();
    let req_for_handler = req_id.clone();
    let generation_for_handler = generation;
    clear_all_pending(&app, &req_id, "error");

    let folder_for_pending = folder.clone();
    let app_for_pending = app.clone();
    let req_for_pending = req_id.clone();
    let generation_for_pending = generation;
    let mut pending_watcher =
        notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
            let event = match result {
                Ok(event) => event,
                Err(e) => {
                    warn!("spec_watch pending event failed: {e}");
                    return;
                }
            };
            let root = match folder_for_pending.canonicalize() {
                Ok(v) => v,
                Err(_) => return,
            };
            let mut paths: Vec<PathBuf> = event
                .paths
                .into_iter()
                .filter(|p| {
                    p.parent()
                        .and_then(|parent| parent.canonicalize().ok())
                        .map(|parent| parent == root)
                        .unwrap_or(false)
                })
                .collect();
            paths.sort();
            paths.dedup();
            for path in paths {
                mark_pending_path(
                    &app_for_pending,
                    &req_for_pending,
                    generation_for_pending,
                    &path,
                );
            }
        })
        .map_err(|e| Error::Other(format!("notify pending init: {e}")))?;

    let mut debouncer = new_debouncer(
        Duration::from_millis(1500),
        None,
        move |result: DebounceEventResult| {
            let events = match result {
                Ok(es) => es,
                Err(errs) => {
                    warn!("spec_watch debounce error: {errs:?}");
                    return;
                }
            };
            // De-dupe paths inside this batch — multiple kinds of events can
            // fire for the same file (modify+chunk-write etc.).
            let root = match folder_for_handler.canonicalize() {
                Ok(v) => v,
                Err(_) => return,
            };
            let mut paths: Vec<PathBuf> = events
                .into_iter()
                .flat_map(|e| e.event.paths.into_iter())
                .filter(|p| {
                    p.parent()
                        .and_then(|parent| parent.canonicalize().ok())
                        .map(|parent| parent == root)
                        .unwrap_or(false)
                })
                .collect();
            paths.sort();
            paths.dedup();
            for path in &paths {
                mark_pending_path(
                    &app_for_handler,
                    &req_for_handler,
                    generation_for_handler,
                    path,
                );
            }

            // Fire off the upload work on tauri's async runtime so we don't
            // block the notify thread (which would lose subsequent events).
            let app = app_for_handler.clone();
            let state = state_for_handler.clone();
            let req = req_for_handler.clone();
            let generation = generation_for_handler;
            tauri::async_runtime::spawn(async move {
                if let Err(e) = process_changes(&app, &state, &req, generation, paths).await {
                    warn!("spec_watch upload failed for {req}: {e}");
                }
            });
        },
    )
    .map_err(|e| Error::Other(format!("notify init: {e}")))?;

    debouncer
        .watcher()
        .watch(&folder, RecursiveMode::NonRecursive)
        .map_err(|e| Error::Other(format!("notify watch: {e}")))?;
    pending_watcher
        .watch(&folder, RecursiveMode::NonRecursive)
        .map_err(|e| Error::Other(format!("notify pending watch: {e}")))?;

    install_watcher(
        &req_id,
        generation,
        WatcherHandles {
            debouncer,
            pending_watcher,
        },
    )?;
    info!("spec_watch started for {req_id} -> {}", folder.display());
    Ok(folder)
}

fn stop_blocking(req_id: &str) {
    let old = {
        let mut control = WATCH_CONTROL.lock();
        let token = control.bump_token(req_id);
        control.active_generations.insert(req_id.to_string(), token);
        control.stop_requests.insert(req_id.to_string());
        WATCHERS.lock().remove(req_id)
    };
    RETRYING_PATHS.lock().remove(req_id);
    // Dropping the debouncer stops the underlying watcher cleanly.
    drop(old);
    let req = req_id.to_string();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(30)).await;
        if stop_requested(&req) {
            INFLIGHT_SHAS.lock().remove(&req);
            RETRYING_PATHS.lock().remove(&req);
            PENDING_PATHS.lock().remove(&req);
        }
    });
}

pub fn stop_with_app(app: &AppHandle, req_id: &str) {
    stop_blocking(req_id);
    clear_all_pending(app, req_id, "error");
}

pub fn is_watching(req_id: &str) -> bool {
    WATCHERS.lock().contains_key(req_id)
}

fn begin_start(req_id: &str) -> u64 {
    let mut control = WATCH_CONTROL.lock();
    control.stop_requests.remove(req_id);
    control.bump_token(req_id)
}

fn install_watcher(req_id: &str, generation: u64, handles: WatcherHandles) -> Result<()> {
    let old = {
        let mut control = WATCH_CONTROL.lock();
        if control.stop_requests.contains(req_id)
            || control.latest_tokens.get(req_id).copied() != Some(generation)
        {
            return Err(Error::Other("watcher start cancelled".into()));
        }
        control
            .active_generations
            .insert(req_id.to_string(), generation);
        WATCHERS.lock().insert(req_id.to_string(), handles)
    };
    drop(old);
    Ok(())
}

fn generation_active(req_id: &str, generation: u64) -> bool {
    let control = WATCH_CONTROL.lock();
    control.active_generations.get(req_id).copied() == Some(generation)
        && !control.stop_requests.contains(req_id)
}

fn stop_requested(req_id: &str) -> bool {
    WATCH_CONTROL.lock().stop_requests.contains(req_id)
}

fn pending_progress_id(generation: u64, path: &Path) -> String {
    let mut h = Sha256::new();
    h.update(path.to_string_lossy().as_bytes());
    format!(
        "spec-watch-pending-{generation}-{}",
        hex::encode(h.finalize())
    )
}

fn emit_pending_progress(app: &AppHandle, req_id: &str, generation: u64, path: &Path, phase: &str) {
    let _ = app.emit(
        "upload-progress",
        UploadProgress {
            req_id: req_id.to_string(),
            op_id: Some(pending_progress_id(generation, path)),
            phase: phase.to_string(),
            sent: 0,
            total: 0,
        },
    );
}

fn mark_pending_path(app: &AppHandle, req_id: &str, generation: u64, path: &Path) {
    if !generation_active(req_id, generation) {
        return;
    }
    let should_emit = {
        let mut pending = PENDING_PATHS.lock();
        let paths = pending.entry(req_id.to_string()).or_default();
        match paths.get(path).copied() {
            Some(existing_generation) if existing_generation == generation => false,
            _ => {
                paths.insert(path.to_path_buf(), generation);
                true
            }
        }
    };
    if should_emit {
        emit_pending_progress(app, req_id, generation, path, "chunk");
    }
}

fn clear_pending_path(app: &AppHandle, req_id: &str, generation: u64, path: &Path, phase: &str) {
    if remove_pending_path(req_id, generation, path) {
        emit_pending_progress(app, req_id, generation, path, phase);
    }
}

fn remove_pending_path(req_id: &str, generation: u64, path: &Path) -> bool {
    let mut pending = PENDING_PATHS.lock();
    let mut remove_req = false;
    let removed = if let Some(paths) = pending.get_mut(req_id) {
        let removed = paths
            .get(path)
            .map(|existing_generation| *existing_generation == generation)
            .unwrap_or(false);
        if removed {
            paths.remove(path);
        }
        remove_req = paths.is_empty();
        removed
    } else {
        false
    };
    if remove_req {
        pending.remove(req_id);
    }
    removed
}

fn clear_pending_batch(
    app: &AppHandle,
    req_id: &str,
    generation: u64,
    paths: &[PendingPath],
    phase: &str,
) {
    for pending in paths {
        clear_pending_path(app, req_id, generation, &pending.path, phase);
    }
}

fn clear_all_pending(app: &AppHandle, req_id: &str, phase: &str) {
    let paths = PENDING_PATHS.lock().remove(req_id).unwrap_or_default();
    for (path, generation) in paths {
        emit_pending_progress(app, req_id, generation, &path, phase);
    }
}

/// Called when files change in the watched folder. For each path:
///   1. Compute SHA256.
///   2. Skip if backend already has an attachment with this SHA.
///   3. Otherwise upload via the shared chunk uploader.
async fn process_changes(
    app: &AppHandle,
    state: &ConfigState,
    req_id: &str,
    generation: u64,
    paths: Vec<PathBuf>,
) -> Result<()> {
    let pending = paths
        .into_iter()
        .map(|path| PendingPath {
            path,
            retry_attempt: 0,
        })
        .collect();
    process_pending_changes(app, state, req_id, generation, pending).await
}

async fn process_pending_changes(
    app: &AppHandle,
    state: &ConfigState,
    req_id: &str,
    generation: u64,
    paths: Vec<PendingPath>,
) -> Result<()> {
    if !generation_active(req_id, generation) {
        clear_pending_batch(app, req_id, generation, &paths, "error");
        return Ok(());
    }
    for pending in &paths {
        mark_pending_path(app, req_id, generation, &pending.path);
    }
    let base = http::base_url(state);

    // If the requirement has moved out of the draft/spec phase while this
    // watcher was open, stop locally before attempting uploads.
    let client = http::client(state);
    let req_url = http::url_from_base(&base, &format!("/api/requirements/{req_id}"));
    let meta: serde_json::Value = match http::with_auth(client.get(&req_url), state)
        .send()
        .await
        .and_then(|response| response.error_for_status())
    {
        Ok(response) => match response.json().await {
            Ok(meta) => meta,
            Err(e) => {
                schedule_batch_retry(app, state, req_id, generation, &paths);
                return Err(e.into());
            }
        },
        Err(e) => {
            schedule_batch_retry(app, state, req_id, generation, &paths);
            return Err(e.into());
        }
    };
    if !generation_active(req_id, generation) {
        clear_pending_batch(app, req_id, generation, &paths, "error");
        return Ok(());
    }
    let status = meta.get("status").and_then(|v| v.as_str()).unwrap_or("");
    if !WATCHABLE_STATUSES.contains(&status) {
        stop_with_app(app, req_id);
        return Ok(());
    }

    // 1. Pull existing attachment SHAs once for the whole batch.
    let url = http::url_from_base(&base, &format!("/api/requirements/{req_id}/attachments"));
    let existing: serde_json::Value = match http::with_auth(client.get(&url), state)
        .send()
        .await
        .and_then(|response| response.error_for_status())
    {
        Ok(response) => match response.json().await {
            Ok(existing) => existing,
            Err(e) => {
                schedule_batch_retry(app, state, req_id, generation, &paths);
                return Err(e.into());
            }
        },
        Err(e) => {
            schedule_batch_retry(app, state, req_id, generation, &paths);
            return Err(e.into());
        }
    };
    if !generation_active(req_id, generation) {
        clear_pending_batch(app, req_id, generation, &paths, "error");
        return Ok(());
    }
    let known_shas: std::collections::HashSet<String> = existing
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.get("sha256").and_then(|s| s.as_str()).map(String::from))
                .collect()
        })
        .unwrap_or_default();

    for pending in paths {
        let path = pending.path;
        if !generation_active(req_id, generation) {
            clear_pending_path(app, req_id, generation, &path, "error");
            return Ok(());
        }
        let snapshot_path = match snapshot_stable_file(&path).await {
            Ok(snapshot) => snapshot,
            Err(SnapshotFailure::Retry(message)) => {
                if pending.retry_attempt >= MAX_STABILITY_RETRIES {
                    warn!(
                        "spec_watch gave up waiting for stable file {} after {} retries: {}",
                        path.display(),
                        MAX_STABILITY_RETRIES,
                        message
                    );
                    clear_pending_path(app, req_id, generation, &path, "error");
                    continue;
                }
                let next_attempt = pending.retry_attempt.saturating_add(1);
                warn!(
                    "spec_watch file not stable yet {} (retry {}/{}): {}",
                    path.display(),
                    next_attempt,
                    MAX_STABILITY_RETRIES,
                    message
                );
                schedule_retry(app, state, req_id, generation, path.clone(), next_attempt);
                continue;
            }
            Err(SnapshotFailure::Skip(message)) => {
                info!("spec_watch skipping {}: {}", path.display(), message);
                clear_pending_path(app, req_id, generation, &path, "error");
                continue;
            }
        };
        let path_for_sha = snapshot_path.clone();
        let sha = match tauri::async_runtime::spawn_blocking(move || sha256_of(&path_for_sha)).await
        {
            Ok(Ok(sha)) => sha,
            Ok(Err(e)) => {
                cleanup_snapshot(&snapshot_path).await;
                clear_pending_path(app, req_id, generation, &path, "error");
                return Err(e);
            }
            Err(e) => {
                cleanup_snapshot(&snapshot_path).await;
                clear_pending_path(app, req_id, generation, &path, "error");
                return Err(Error::Other(format!("sha task failed: {e}")));
            }
        };
        if known_shas.contains(&sha) {
            info!("spec_watch skipping (sha matches): {}", path.display());
            cleanup_snapshot(&snapshot_path).await;
            clear_pending_path(app, req_id, generation, &path, "done");
            continue;
        }
        if !claim_sha(req_id, &sha, generation) {
            info!("spec_watch skipping (sha in flight): {}", path.display());
            cleanup_snapshot(&snapshot_path).await;
            clear_pending_path(app, req_id, generation, &path, "done");
            continue;
        }
        let filename = path
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "drop.bin".to_string());
        let mime = mime_guess::from_path(&path)
            .first_or_octet_stream()
            .essence_str()
            .to_string();

        let req_for_urls = req_id.to_string();
        let urls = UploadUrls {
            init: {
                let b = base.clone();
                let req = req_for_urls.clone();
                move || http::url_from_base(&b, &format!("/api/requirements/{req}/upload/init"))
            },
            chunk: {
                let b = base.clone();
                let req = req_for_urls.clone();
                move |idx: usize, upload_id: &str| {
                    http::url_from_base(
                        &b,
                        &format!("/api/requirements/{req}/upload/{upload_id}/chunk/{idx}"),
                    )
                }
            },
            finalize: {
                let b = base.clone();
                let req = req_for_urls.clone();
                move |upload_id: &str| {
                    http::url_from_base(
                        &b,
                        &format!("/api/requirements/{req}/upload/{upload_id}/finalize"),
                    )
                }
            },
        };

        if !generation_active(req_id, generation) {
            release_sha(req_id, &sha, generation);
            cleanup_snapshot(&snapshot_path).await;
            clear_pending_path(app, req_id, generation, &path, "error");
            return Ok(());
        }
        let req_for_cancel = req_id.to_string();
        let progress_id = pending_progress_id(generation, &path);
        match upload_file_with_cancel(
            app,
            state,
            req_id,
            &snapshot_path,
            &filename,
            Some(&mime),
            urls,
            "upload-progress",
            None,
            Some(progress_id.as_str()),
            move || generation_active(&req_for_cancel, generation),
        )
        .await
        {
            Ok(_) => {
                remove_pending_path(req_id, generation, &path);
                info!("spec_watch uploaded {}", path.display());
            }
            Err(e) => {
                remove_pending_path(req_id, generation, &path);
                release_sha(req_id, &sha, generation);
                warn!("spec_watch upload failed for {}: {e}", path.display());
                if pending.retry_attempt < MAX_STABILITY_RETRIES {
                    schedule_retry(
                        app,
                        state,
                        req_id,
                        generation,
                        path.clone(),
                        pending.retry_attempt.saturating_add(1),
                    );
                }
            }
        }
        cleanup_snapshot(&snapshot_path).await;
    }
    Ok(())
}

fn schedule_batch_retry(
    app: &AppHandle,
    state: &ConfigState,
    req_id: &str,
    generation: u64,
    paths: &[PendingPath],
) {
    if !generation_active(req_id, generation) {
        clear_pending_batch(app, req_id, generation, paths, "error");
        return;
    }
    for pending in paths {
        match batch_retry_decision(pending.retry_attempt) {
            RetryDecision::Schedule(next_attempt) => {
                schedule_retry(
                    app,
                    state,
                    req_id,
                    generation,
                    pending.path.clone(),
                    next_attempt,
                );
            }
            RetryDecision::Clear => {
                warn!(
                    "spec_watch batch retry exhausted for {} after {} attempts",
                    pending.path.display(),
                    MAX_STABILITY_RETRIES
                );
                clear_pending_path(app, req_id, generation, &pending.path, "error");
            }
        }
    }
}

fn batch_retry_decision(retry_attempt: u8) -> RetryDecision {
    let next_attempt = retry_attempt.saturating_add(1);
    if next_attempt > MAX_STABILITY_RETRIES {
        RetryDecision::Clear
    } else {
        RetryDecision::Schedule(next_attempt)
    }
}

fn claim_sha(req_id: &str, sha: &str, generation: u64) -> bool {
    let mut by_req = INFLIGHT_SHAS.lock();
    let seen = by_req.entry(req_id.to_string()).or_default();
    match seen.get(sha).copied() {
        Some(existing_generation) if existing_generation == generation => false,
        _ => {
            seen.insert(sha.to_string(), generation);
            true
        }
    }
}

fn release_sha(req_id: &str, sha: &str, generation: u64) {
    let mut by_req = INFLIGHT_SHAS.lock();
    let mut remove_req = false;
    if let Some(seen) = by_req.get_mut(req_id) {
        if seen.get(sha).copied() == Some(generation) {
            seen.remove(sha);
        }
        remove_req = seen.is_empty();
    }
    if remove_req {
        by_req.remove(req_id);
    }
}

fn sha256_of(path: &std::path::Path) -> Result<String> {
    use std::io::Read;
    let mut f = std::fs::File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex::encode(h.finalize()))
}

fn schedule_retry(
    app: &AppHandle,
    state: &ConfigState,
    req_id: &str,
    generation: u64,
    path: PathBuf,
    stability_attempt: u8,
) {
    if !generation_active(req_id, generation) {
        clear_pending_path(app, req_id, generation, &path, "error");
        return;
    }
    mark_pending_path(app, req_id, generation, &path);
    if stability_attempt > MAX_STABILITY_RETRIES {
        warn!(
            "spec_watch retry suppressed for {} after {} attempts",
            path.display(),
            MAX_STABILITY_RETRIES
        );
        clear_pending_path(app, req_id, generation, &path, "error");
        return;
    }
    let should_spawn = {
        let mut retrying = RETRYING_PATHS.lock();
        let paths = retrying.entry(req_id.to_string()).or_default();
        match paths.get_mut(&path) {
            Some(marker) if marker.generation == generation => {
                marker.attempt = marker.attempt.max(stability_attempt);
                if marker.state == RetryState::Processing {
                    marker.queued = true;
                }
                false
            }
            _ => {
                paths.insert(
                    path.clone(),
                    RetryMarker {
                        generation,
                        attempt: stability_attempt,
                        state: RetryState::Sleeping,
                        queued: false,
                    },
                );
                true
            }
        }
    };
    if !should_spawn {
        info!("spec_watch retry already tracked for {}", path.display());
        return;
    }
    spawn_retry_task(
        app.clone(),
        state.clone(),
        req_id.to_string(),
        generation,
        path,
    );
}

fn spawn_retry_task(
    app: AppHandle,
    state: ConfigState,
    req: String,
    generation: u64,
    path: PathBuf,
) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(STABILITY_RETRY_DELAY).await;
        let attempt = match begin_retry_processing(&req, &path, generation) {
            Some(attempt) => attempt,
            None => {
                clear_pending_path(&app, &req, generation, &path, "error");
                return;
            }
        };
        if !generation_active(&req, generation) {
            clear_pending_path(&app, &req, generation, &path, "error");
            finish_retry_processing(&req, &path, generation, &app, &state);
            return;
        }
        match tokio::fs::metadata(&path).await {
            Ok(meta) if meta.is_file() => {}
            Ok(_) => {
                info!("spec_watch retry skipped non-file {}", path.display());
                clear_pending_path(&app, &req, generation, &path, "error");
                finish_retry_processing(&req, &path, generation, &app, &state);
                return;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                info!("spec_watch retry skipped missing {}", path.display());
                clear_pending_path(&app, &req, generation, &path, "error");
                finish_retry_processing(&req, &path, generation, &app, &state);
                return;
            }
            Err(e) => warn!(
                "spec_watch retry metadata failed for {}; snapshot will re-check: {e}",
                path.display()
            ),
        }
        let pending = PendingPath {
            path: path.clone(),
            retry_attempt: attempt,
        };
        if let Err(e) = process_pending_changes(&app, &state, &req, generation, vec![pending]).await
        {
            warn!("spec_watch retry failed for {req}: {e}");
        }
        finish_retry_processing(&req, &path, generation, &app, &state);
    });
}

fn begin_retry_processing(req_id: &str, path: &Path, generation: u64) -> Option<u8> {
    if !generation_active(req_id, generation) {
        remove_retry_marker(req_id, path, generation);
        return None;
    }
    let mut retrying = RETRYING_PATHS.lock();
    let marker = retrying.get_mut(req_id)?.get_mut(path)?;
    if marker.generation != generation {
        return None;
    }
    marker.state = RetryState::Processing;
    marker.queued = false;
    Some(marker.attempt)
}

fn finish_retry_processing(
    req_id: &str,
    path: &Path,
    generation: u64,
    app: &AppHandle,
    state: &ConfigState,
) {
    let should_spawn = {
        let mut retrying = RETRYING_PATHS.lock();
        let Some(paths) = retrying.get_mut(req_id) else {
            return;
        };
        let Some(marker) = paths.get_mut(path) else {
            return;
        };
        if marker.generation != generation {
            return;
        }
        if marker.queued && marker.attempt <= MAX_STABILITY_RETRIES {
            marker.state = RetryState::Sleeping;
            marker.queued = false;
            true
        } else {
            paths.remove(path);
            let remove_req = paths.is_empty();
            if remove_req {
                retrying.remove(req_id);
            }
            false
        }
    };
    if should_spawn {
        spawn_retry_task(
            app.clone(),
            state.clone(),
            req_id.to_string(),
            generation,
            path.to_path_buf(),
        );
    }
}

fn remove_retry_marker(req_id: &str, path: &Path, generation: u64) {
    let mut retrying = RETRYING_PATHS.lock();
    let mut remove_req = false;
    if let Some(paths) = retrying.get_mut(req_id) {
        if paths
            .get(path)
            .map(|marker| marker.generation == generation)
            .unwrap_or(false)
        {
            paths.remove(path);
        }
        remove_req = paths.is_empty();
    }
    if remove_req {
        retrying.remove(req_id);
    }
}

async fn snapshot_stable_file(path: &Path) -> std::result::Result<PathBuf, SnapshotFailure> {
    let mut last_retry = None;
    for attempt in 0..3 {
        match try_snapshot_stable_file(path).await {
            Ok(snapshot) => return Ok(snapshot),
            Err(SnapshotFailure::Skip(message)) => return Err(SnapshotFailure::Skip(message)),
            Err(SnapshotFailure::Retry(message)) => {
                last_retry = Some(message);
                if attempt < 2 {
                    tokio::time::sleep(Duration::from_millis(600)).await;
                }
            }
        }
    }
    Err(SnapshotFailure::Retry(
        last_retry.unwrap_or_else(|| "file is still changing".into()),
    ))
}

async fn try_snapshot_stable_file(path: &Path) -> std::result::Result<PathBuf, SnapshotFailure> {
    let before = tokio::fs::metadata(path)
        .await
        .map_err(|e| classify_snapshot_io("reading metadata", e))?;
    if !before.is_file() {
        return Err(SnapshotFailure::Skip("not a regular file".into()));
    }
    let before_modified = before.modified().ok();
    tokio::time::sleep(Duration::from_millis(500)).await;
    let after = tokio::fs::metadata(path)
        .await
        .map_err(|e| classify_snapshot_io("checking metadata", e))?;
    if !after.is_file() {
        return Err(SnapshotFailure::Skip("not a regular file".into()));
    }
    if before.len() != after.len() || before_modified != after.modified().ok() {
        return Err(SnapshotFailure::Retry("file changed while waiting".into()));
    }

    let mut snapshot = std::env::temp_dir();
    let suffix = path
        .extension()
        .and_then(|v| v.to_str())
        .map(|ext| format!(".{ext}"))
        .unwrap_or_default();
    snapshot.push(format!(
        "yqgl-spec-upload-{}{}",
        uuid::Uuid::new_v4().simple(),
        suffix
    ));
    if let Err(e) = tokio::fs::copy(path, &snapshot).await {
        cleanup_snapshot(&snapshot).await;
        return Err(classify_snapshot_io("copying snapshot", e));
    }

    let current = match tokio::fs::metadata(path).await {
        Ok(meta) => meta,
        Err(e) => {
            cleanup_snapshot(&snapshot).await;
            return Err(classify_snapshot_io("checking source after snapshot", e));
        }
    };
    if !current.is_file() {
        cleanup_snapshot(&snapshot).await;
        return Err(SnapshotFailure::Skip("not a regular file".into()));
    }
    if current.len() != after.len() || current.modified().ok() != after.modified().ok() {
        cleanup_snapshot(&snapshot).await;
        return Err(SnapshotFailure::Retry(
            "file changed while snapshotting".into(),
        ));
    }
    let copied = match tokio::fs::metadata(&snapshot).await {
        Ok(meta) => meta,
        Err(e) => {
            cleanup_snapshot(&snapshot).await;
            return Err(SnapshotFailure::Retry(format!(
                "checking snapshot metadata: {e}"
            )));
        }
    };
    if copied.len() != current.len() {
        cleanup_snapshot(&snapshot).await;
        return Err(SnapshotFailure::Retry("snapshot size mismatch".into()));
    }
    Ok(snapshot)
}

fn classify_snapshot_io(action: &str, error: std::io::Error) -> SnapshotFailure {
    if error.kind() == std::io::ErrorKind::NotFound {
        SnapshotFailure::Skip(format!("{action}: file no longer exists"))
    } else {
        SnapshotFailure::Retry(format!("{action}: {error}"))
    }
}

async fn cleanup_snapshot(path: &Path) {
    match tokio::fs::remove_file(path).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            warn!(
                "spec_watch failed to remove snapshot {}: {e}",
                path.display()
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batch_retry_decision_clears_after_max_attempts() {
        assert_eq!(
            batch_retry_decision(MAX_STABILITY_RETRIES - 1),
            RetryDecision::Schedule(MAX_STABILITY_RETRIES)
        );
        assert_eq!(
            batch_retry_decision(MAX_STABILITY_RETRIES),
            RetryDecision::Clear
        );
        assert_eq!(
            batch_retry_decision(MAX_STABILITY_RETRIES.saturating_add(1)),
            RetryDecision::Clear
        );
    }
}
