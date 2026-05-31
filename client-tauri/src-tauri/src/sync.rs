//! Requirement-level + project-drive-level file sync.
//! Mirrors `client/yqgl_tray.py:480-707` but uses reqwest + tokio + sha2.

use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use anyhow::anyhow;
use futures_util::StreamExt;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};
use tokio::fs;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::config::ConfigState;
use crate::error::Result;
use crate::http;

#[derive(Debug, Serialize, Deserialize)]
pub struct ManifestFile {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub size: Option<u64>,
    #[serde(default)]
    pub mime: Option<String>,
    pub download_url: String,
    #[serde(default)]
    pub role: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Manifest {
    pub code: String,
    pub project_slug: String,
    pub title: Option<String>,
    pub status: String,
    #[serde(default)]
    pub priority: String,
    pub submitter_nickname: String,
    #[serde(default)]
    pub claimed_by_nickname: Option<String>,
    #[serde(default)]
    pub files: Vec<ManifestFile>,
    #[serde(default)]
    pub workspaces: Vec<serde_json::Value>,
    #[serde(default)]
    pub acceptance_items: Vec<serde_json::Value>,
    #[serde(default)]
    pub task_plans: Vec<serde_json::Value>,
    #[serde(default)]
    pub chat: Vec<serde_json::Value>,
    #[serde(default)]
    pub summary_md: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
pub struct SyncProgress {
    pub req_id: String,
    pub phase: String,
    pub percent: u8,
    pub message: Option<String>,
}

pub async fn sync_requirement(app: AppHandle, state: ConfigState, req_id: String) -> Result<()> {
    let client = http::client(&state);
    let base_url = http::base_url(&state);
    let url = http::url_from_base(
        &base_url,
        &format!("/api/requirements/{req_id}/sync-manifest"),
    );

    emit_progress(&app, &req_id, "manifest", 5, "正在拉清单");
    let manifest: Manifest = http::with_auth(client.get(&url), &state)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;

    let cfg = state.read();
    let root = PathBuf::from(&cfg.sync_root)
        .join(safe_component(&manifest.project_slug, "project")?)
        .join(safe_component(&manifest.code, "requirement")?);
    fs::create_dir_all(&root).await?;
    let attach_dir = root.join("attachments");
    fs::create_dir_all(&attach_dir).await?;

    // Write metadata files
    let meta = serde_json::json!({
        "code": manifest.code,
        "title": manifest.title,
        "status": manifest.status,
        "priority": manifest.priority,
        "submitter": manifest.submitter_nickname,
        "claimed_by": manifest.claimed_by_nickname,
        "files": manifest.files.iter().map(|f| serde_json::json!({
            "id": f.id,
            "name": f.name,
            "sha256": f.sha256,
            "size": f.size,
        })).collect::<Vec<_>>(),
    });
    fs::write(
        root.join("metadata.json"),
        serde_json::to_vec_pretty(&meta)?,
    )
    .await?;
    if let Some(md) = &manifest.summary_md {
        fs::write(
            root.join("requirement.md"),
            format!(
                "# {}\n\n{}\n",
                manifest.title.clone().unwrap_or_default(),
                md
            ),
        )
        .await?;
    }
    if !manifest.workspaces.is_empty() {
        fs::write(
            root.join("workspace.md"),
            workspaces_to_md(&manifest.workspaces),
        )
        .await?;
    }

    // Download each file
    let total = manifest.files.len().max(1);
    for (idx, f) in manifest.files.iter().enumerate() {
        let safe_name = safe_component(&f.name, "attachment")?;
        let target = attach_dir.join(&safe_name);
        let percent = 10 + (80 * (idx + 1) / total) as u8;

        // Skip if local sha matches
        if let (Some(want), true) = (&f.sha256, target.exists()) {
            if let Ok(actual) = sha256_file(&target).await {
                if &actual == want {
                    emit_progress(
                        &app,
                        &req_id,
                        "skip",
                        percent,
                        &format!("已是最新：{}", f.name),
                    );
                    continue;
                }
            }
        }

        emit_progress(
            &app,
            &req_id,
            "download",
            percent,
            &format!("下载：{}", safe_name),
        );
        let dl_url = resolve_server_url_base(&base_url, &f.download_url)?;
        // Stream the body chunk-by-chunk — `resp.bytes().await?` buffers
        // the entire file in memory and would OOM on multi-GB attachments.
        let resp = http::with_auth(client.get(&dl_url), &state)
            .send()
            .await?
            .error_for_status()?;
        let tmp = target.with_extension(format!("{}.download", upload_safe_suffix(&f.id)));
        ensure_parent_inside_root(&attach_dir, &tmp).await?;
        let (downloaded_size, actual_sha) = download_response_to_tmp(resp, &tmp).await?;
        if let Some(want) = f.size {
            if downloaded_size != want {
                let _ = fs::remove_file(&tmp).await;
                return Err(anyhow!(
                    "size mismatch for {}: expected {want}, got {downloaded_size}",
                    safe_name
                )
                .into());
            }
        }
        if let Some(want) = &f.sha256 {
            if &actual_sha != want {
                let _ = fs::remove_file(&tmp).await;
                return Err(anyhow!("sha256 mismatch for {}", safe_name).into());
            }
        }
        replace_file_preserving_existing(&target, &tmp).await?;
    }

    // Ack
    let ack_url = http::url_from_base(&base_url, &format!("/api/requirements/{req_id}/sync-ack"));
    http::with_auth(client.post(&ack_url), &state)
        .send()
        .await?
        .error_for_status()?;
    emit_progress(&app, &req_id, "done", 100, "完成");

    Ok(())
}

fn workspaces_to_md(ws: &[serde_json::Value]) -> String {
    let mut out = String::from("# 工作区\n\n");
    for w in ws {
        let nick = w.get("nickname").and_then(|v| v.as_str()).unwrap_or("?");
        let phase = w.get("phase").and_then(|v| v.as_str()).unwrap_or("");
        let pct = w
            .get("progress_percent")
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        out.push_str(&format!("## {nick}\n- 阶段：{phase}\n- 进度：{pct}%\n\n"));
    }
    out
}

fn emit_progress(app: &AppHandle, req_id: &str, phase: &str, percent: u8, msg: &str) {
    let _ = app.emit(
        "sync-progress",
        SyncProgress {
            req_id: req_id.to_string(),
            phase: phase.to_string(),
            percent,
            message: Some(msg.to_string()),
        },
    );
}

/// Sync a project drive (placeholder: full bidirectional + sha256 + conflict handling
/// is in plan §6.5; this initial implementation does single-direction download).
pub async fn sync_drive_download(
    app: AppHandle,
    state: ConfigState,
    project_id: String,
    op_id: Option<String>,
) -> Result<()> {
    ensure_drive_sync_active(&state)?;
    let client = http::client(&state);
    let base_url = http::base_url(&state);
    let url = http::url_from_base(
        &base_url,
        &format!("/api/projects/{project_id}/drive/manifest"),
    );
    let manifest_response =
        send_response_with_cancel(http::with_auth(client.get(&url), &state), || {
            drive_sync_active(&state)
        })
        .await?
        .error_for_status()?;
    let manifest_bytes =
        response_bytes_with_cancel(manifest_response, || drive_sync_active(&state)).await?;
    let manifest: serde_json::Value = serde_json::from_slice(&manifest_bytes)?;
    ensure_drive_sync_active(&state)?;

    let cfg = state.read();
    let slug = manifest
        .get("project_slug")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown");
    let root = PathBuf::from(&cfg.drive_sync_root).join(safe_component(slug, "project")?);
    fs::create_dir_all(&root).await?;

    let items = manifest
        .get("items")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let total = items.len().max(1);
    for (idx, it) in items.iter().enumerate() {
        ensure_drive_sync_active(&state)?;
        let kind = it.get("kind").and_then(|v| v.as_str()).unwrap_or("file");
        let path = it.get("path").and_then(|v| v.as_str()).unwrap_or("");
        let rel = safe_relative_path(path)?;
        let abs = root.join(rel);
        if it.get("deleted_at").and_then(|v| v.as_str()).is_some() {
            remove_drive_tombstone(&root, &abs, &|| drive_sync_active(&state)).await?;
            let pct = (90 * (idx + 1) / total) as u8;
            let _ = app.emit(
                "drive-sync-progress",
                serde_json::json!({
                    "project_id": project_id, "op_id": op_id, "phase": "download", "percent": pct,
                }),
            );
            continue;
        }
        if kind == "folder" {
            ensure_dir_inside_root(&root, &abs).await?;
            fs::create_dir_all(&abs).await?;
            ensure_dir_inside_root(&root, &abs).await?;
            continue;
        }
        let url_field = it
            .get("download_url")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if url_field.is_empty() {
            continue;
        }

        // sha256 cache check
        let want = it.get("sha256").and_then(|v| v.as_str()).unwrap_or("");
        if abs.exists() && !want.is_empty() {
            if let Ok(actual) = sha256_file(&abs).await {
                if actual == want {
                    continue;
                }
            }
        }
        let dl = resolve_server_url_base(&base_url, url_field)?;
        // Stream chunks instead of buffering — see sync_requirement for context.
        let resp = send_response_with_cancel(http::with_auth(client.get(&dl), &state), || {
            drive_sync_active(&state)
        })
        .await?
        .error_for_status()?;
        let item_id = it.get("id").and_then(|v| v.as_str()).unwrap_or("item");
        let want_size = it.get("size_bytes").and_then(|v| v.as_u64());
        let tmp = abs.with_extension(format!("{}.download", upload_safe_suffix(item_id)));
        ensure_parent_inside_root(&root, &tmp).await?;
        let (downloaded_size, actual_sha) =
            download_response_to_tmp_with_cancel(resp, &tmp, || drive_sync_active(&state)).await?;
        if let Err(e) = ensure_drive_sync_active(&state) {
            let _ = fs::remove_file(&tmp).await;
            return Err(e.into());
        }
        if let Some(want) = want_size {
            if downloaded_size != want {
                let _ = fs::remove_file(&tmp).await;
                return Err(anyhow!(
                    "size mismatch for drive item {item_id}: expected {want}, got {downloaded_size}"
                )
                .into());
            }
        }
        if !want.is_empty() {
            if actual_sha != want {
                let _ = fs::remove_file(&tmp).await;
                return Err(anyhow!("sha256 mismatch for drive item {item_id}").into());
            }
        }
        if let Err(e) = ensure_drive_sync_active(&state) {
            let _ = fs::remove_file(&tmp).await;
            return Err(e.into());
        }
        replace_file_preserving_existing(&abs, &tmp).await?;
        let pct = (90 * (idx + 1) / total) as u8;
        let _ = app.emit(
            "drive-sync-progress",
            serde_json::json!({
                "project_id": project_id, "op_id": op_id, "phase": "download", "percent": pct,
            }),
        );
    }
    ensure_drive_sync_active(&state)?;
    let _ = app.emit(
        "drive-sync-progress",
        serde_json::json!({
            "project_id": project_id, "op_id": op_id, "phase": "done", "percent": 100u8,
        }),
    );
    Ok(())
}

async fn remove_drive_tombstone<C>(
    root: &Path,
    target: &Path,
    should_continue: &C,
) -> anyhow::Result<()>
where
    C: Fn() -> bool,
{
    ensure_continue(should_continue)?;
    let meta = match fs::symlink_metadata(target).await {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    ensure_continue(should_continue)?;
    let root_canon = fs::canonicalize(root).await?;
    let parent = target
        .parent()
        .ok_or_else(|| anyhow!("drive tombstone path has no parent"))?;
    let parent_canon = fs::canonicalize(parent).await?;
    if !parent_canon.starts_with(&root_canon) {
        return Err(anyhow!("drive tombstone path escapes sync root"));
    }
    ensure_continue(should_continue)?;
    if meta.is_dir() && !meta.file_type().is_symlink() {
        let target_canon = fs::canonicalize(target).await?;
        if !target_canon.starts_with(&root_canon) {
            return Err(anyhow!("drive tombstone path escapes sync root"));
        }
        remove_dir_tree_with_cancel(target, should_continue).await?;
    } else {
        ensure_continue(should_continue)?;
        fs::remove_file(target).await?;
    }
    Ok(())
}

async fn remove_dir_tree_with_cancel<C>(root: &Path, should_continue: &C) -> anyhow::Result<()>
where
    C: Fn() -> bool,
{
    let mut stack = vec![(root.to_path_buf(), false)];
    while let Some((path, visited)) = stack.pop() {
        ensure_continue(should_continue)?;
        let meta = match fs::symlink_metadata(&path).await {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.into()),
        };
        if meta.is_dir() && !meta.file_type().is_symlink() {
            if visited {
                ensure_continue(should_continue)?;
                fs::remove_dir(&path).await?;
            } else {
                stack.push((path.clone(), true));
                let mut entries = fs::read_dir(&path).await?;
                while let Some(entry) = entries.next_entry().await? {
                    ensure_continue(should_continue)?;
                    stack.push((entry.path(), false));
                }
            }
        } else {
            ensure_continue(should_continue)?;
            fs::remove_file(&path).await?;
        }
    }
    Ok(())
}

fn drive_sync_active(state: &ConfigState) -> bool {
    let cfg = state.read();
    cfg.drive_sync_enabled && !cfg.drive_sync_paused && cfg.drive_sync_mode != "off"
}

fn ensure_drive_sync_active(state: &ConfigState) -> anyhow::Result<()> {
    if drive_sync_active(state) {
        Ok(())
    } else {
        Err(anyhow!("project drive sync stopped or paused"))
    }
}

async fn send_response_with_cancel<C>(
    request: reqwest::RequestBuilder,
    should_continue: C,
) -> anyhow::Result<reqwest::Response>
where
    C: Fn() -> bool,
{
    ensure_continue(&should_continue)?;
    let pending = request.send();
    tokio::pin!(pending);
    loop {
        tokio::select! {
            response = &mut pending => {
                ensure_continue(&should_continue)?;
                return Ok(response?);
            }
            _ = tokio::time::sleep(Duration::from_millis(200)) => {
                ensure_continue(&should_continue)?;
            }
        }
    }
}

async fn response_bytes_with_cancel<C>(
    resp: reqwest::Response,
    should_continue: C,
) -> anyhow::Result<Vec<u8>>
where
    C: Fn() -> bool,
{
    let mut stream = resp.bytes_stream();
    let mut body = Vec::new();
    loop {
        ensure_continue(&should_continue)?;
        let next = stream.next();
        tokio::pin!(next);
        let Some(chunk) = (loop {
            tokio::select! {
                chunk = &mut next => break chunk,
                _ = tokio::time::sleep(Duration::from_millis(200)) => {
                    ensure_continue(&should_continue)?;
                }
            }
        }) else {
            break;
        };
        ensure_continue(&should_continue)?;
        let chunk = chunk?;
        body.extend_from_slice(&chunk);
    }
    ensure_continue(&should_continue)?;
    Ok(body)
}

fn resolve_server_url_base(base_url: &str, raw: &str) -> anyhow::Result<String> {
    let base = Url::parse(base_url)?;
    let target = if raw.starts_with("http://") || raw.starts_with("https://") {
        Url::parse(raw)?
    } else {
        base.join(raw)?
    };
    if target.scheme() != base.scheme()
        || target.host_str() != base.host_str()
        || target.port_or_known_default() != base.port_or_known_default()
    {
        return Err(anyhow!("refusing off-server download url: {raw}"));
    }
    Ok(target.to_string())
}

async fn sha256_file(path: &Path) -> anyhow::Result<String> {
    let mut file = fs::File::open(path).await?;
    let mut hash = Sha256::new();
    let mut buf = vec![0u8; 1024 * 1024];
    loop {
        let n = file.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    Ok(hex::encode(hash.finalize()))
}

pub(crate) async fn download_response_to_tmp(
    resp: reqwest::Response,
    tmp: &Path,
) -> anyhow::Result<(u64, String)> {
    download_response_to_tmp_with_cancel(resp, tmp, || true).await
}

async fn download_response_to_tmp_with_cancel<C>(
    resp: reqwest::Response,
    tmp: &Path,
    should_continue: C,
) -> anyhow::Result<(u64, String)>
where
    C: Fn() -> bool,
{
    let mut stream = resp.bytes_stream();
    let mut file = match fs::File::create(tmp).await {
        Ok(file) => file,
        Err(err) => return Err(err.into()),
    };
    let mut hash = Sha256::new();
    let mut size = 0u64;

    let result: anyhow::Result<(u64, String)> = async {
        loop {
            ensure_continue(&should_continue)?;
            let next = stream.next();
            tokio::pin!(next);
            let Some(chunk) = (loop {
                tokio::select! {
                    chunk = &mut next => break chunk,
                    _ = tokio::time::sleep(Duration::from_millis(200)) => {
                        ensure_continue(&should_continue)?;
                    }
                }
            }) else {
                break;
            };
            ensure_continue(&should_continue)?;
            let chunk = chunk?;
            size += chunk.len() as u64;
            hash.update(&chunk);
            file.write_all(&chunk).await?;
            ensure_continue(&should_continue)?;
        }
        ensure_continue(&should_continue)?;
        file.flush().await?;
        Ok((size, hex::encode(hash.finalize())))
    }
    .await;
    drop(file);
    if result.is_err() {
        let _ = fs::remove_file(tmp).await;
    }
    result
}

fn ensure_continue<C>(should_continue: &C) -> anyhow::Result<()>
where
    C: Fn() -> bool,
{
    if should_continue() {
        Ok(())
    } else {
        Err(anyhow!("operation cancelled"))
    }
}

pub(crate) async fn ensure_parent_inside_root(root: &Path, target: &Path) -> anyhow::Result<()> {
    fs::create_dir_all(root).await?;
    let root_canon = fs::canonicalize(root).await?;
    let parent = target
        .parent()
        .ok_or_else(|| anyhow!("path has no parent"))?;
    let rel_parent = parent
        .strip_prefix(root)
        .map_err(|_| anyhow!("path escapes sync root"))?;
    let mut checked = root_canon.clone();
    for comp in rel_parent.components() {
        match comp {
            Component::Normal(part) => {
                let next = checked.join(part);
                if fs::try_exists(&next).await.unwrap_or(false) {
                    let resolved = fs::canonicalize(&next).await?;
                    if !resolved.starts_with(&root_canon) {
                        return Err(anyhow!("path escapes sync root"));
                    }
                    checked = resolved;
                } else {
                    fs::create_dir_all(&next).await?;
                    let resolved = fs::canonicalize(&next).await?;
                    if !resolved.starts_with(&root_canon) {
                        return Err(anyhow!("path escapes sync root"));
                    }
                    checked = resolved;
                }
            }
            _ => return Err(anyhow!("path escapes sync root")),
        }
    }
    let parent_canon = fs::canonicalize(parent).await?;
    if !parent_canon.starts_with(&root_canon) {
        return Err(anyhow!("path escapes sync root"));
    }
    Ok(())
}

pub(crate) async fn ensure_dir_inside_root(root: &Path, target: &Path) -> anyhow::Result<()> {
    fs::create_dir_all(root).await?;
    let root_canon = fs::canonicalize(root).await?;
    if fs::try_exists(target).await.unwrap_or(false) {
        let target_canon = fs::canonicalize(target).await?;
        if !target_canon.starts_with(&root_canon) {
            return Err(anyhow!("path escapes sync root"));
        }
        return Ok(());
    }
    ensure_parent_inside_root(root, target).await
}

pub(crate) async fn replace_file_preserving_existing(
    target: &Path,
    tmp: &Path,
) -> anyhow::Result<()> {
    if let Ok(meta) = fs::symlink_metadata(target).await {
        if meta.file_type().is_symlink() {
            return reject_replace_and_cleanup_tmp(
                tmp,
                format!("refusing to overwrite symlink {}", target.display()),
            )
            .await;
        }
        if meta.is_dir() {
            return reject_replace_and_cleanup_tmp(
                tmp,
                format!("target path is a directory: {}", target.display()),
            )
            .await;
        }
    }

    let backup = target.with_extension(format!(
        "{}.{}.replace-backup",
        target
            .extension()
            .and_then(|v| v.to_str())
            .unwrap_or("file"),
        uuid::Uuid::new_v4().simple()
    ));
    let had_existing = fs::try_exists(target).await.unwrap_or(false);
    if had_existing {
        if let Err(err) = fs::rename(target, &backup).await {
            let mut details = format!(
                "failed to move existing {} to backup {}: {err}",
                target.display(),
                backup.display()
            );
            if fs::try_exists(tmp).await.unwrap_or(false) {
                if let Err(cleanup_err) = fs::remove_file(tmp).await {
                    details.push_str(&format!(
                        "; also failed to remove temp {}: {cleanup_err}",
                        tmp.display()
                    ));
                }
            }
            return Err(anyhow!(details));
        }
    }

    match fs::rename(tmp, target).await {
        Ok(()) => {
            if had_existing {
                remove_file_with_retries(&backup).await.map_err(|e| {
                    anyhow!(
                        "replaced {} but failed to remove backup {}: {e}",
                        target.display(),
                        backup.display()
                    )
                })?;
            }
            Ok(())
        }
        Err(err) => {
            let mut details = format!(
                "failed to replace {} with {}: {err}",
                target.display(),
                tmp.display()
            );
            if had_existing && fs::try_exists(&backup).await.unwrap_or(false) {
                if let Err(restore_err) = fs::rename(&backup, target).await {
                    details.push_str(&format!(
                        "; also failed to restore backup {}: {restore_err}",
                        backup.display()
                    ));
                }
            }
            if fs::try_exists(tmp).await.unwrap_or(false) {
                if let Err(cleanup_err) = fs::remove_file(tmp).await {
                    details.push_str(&format!(
                        "; also failed to remove temp {}: {cleanup_err}",
                        tmp.display()
                    ));
                }
            }
            Err(anyhow!(details))
        }
    }
}

async fn reject_replace_and_cleanup_tmp(tmp: &Path, reason: String) -> anyhow::Result<()> {
    let mut details = reason;
    if fs::try_exists(tmp).await.unwrap_or(false) {
        if let Err(cleanup_err) = fs::remove_file(tmp).await {
            details.push_str(&format!(
                "; also failed to remove temp {}: {cleanup_err}",
                tmp.display()
            ));
        }
    }
    Err(anyhow!(details))
}

async fn remove_file_with_retries(path: &Path) -> anyhow::Result<()> {
    let mut last_err = None;
    for _ in 0..3 {
        match fs::remove_file(path).await {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
        }
    }
    Err(last_err
        .map(anyhow::Error::from)
        .unwrap_or_else(|| anyhow!("unknown remove-file error")))
}

pub(crate) fn safe_component(raw: &str, fallback: &str) -> anyhow::Result<String> {
    let cleaned = raw.trim();
    if cleaned.chars().any(|c| matches!(c, '/' | '\\' | ':')) {
        return Err(anyhow!("unsafe path component: {raw}"));
    }
    let mut comps = Path::new(cleaned).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(name)), None) => {
            let s = name.to_string_lossy().trim().to_string();
            if s.is_empty() || s == "." || s == ".." {
                Err(anyhow!("unsafe path component: {raw}"))
            } else {
                Ok(s)
            }
        }
        (None, None) if !fallback.is_empty() => Ok(fallback.to_string()),
        _ => Err(anyhow!("unsafe path component: {raw}")),
    }
}

pub(crate) fn safe_relative_path(raw: &str) -> anyhow::Result<PathBuf> {
    let trimmed = raw.trim().trim_start_matches(&['/', '\\'][..]);
    let mut out = PathBuf::new();
    if trimmed.contains(':') {
        return Err(anyhow!("unsafe relative path: {raw}"));
    }
    for part in trimmed.split(|c| c == '/' || c == '\\') {
        let part = part.trim();
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return Err(anyhow!("unsafe relative path: {raw}"));
        }
        out.push(part);
    }
    if out.as_os_str().is_empty() {
        return Err(anyhow!("empty relative path"));
    }
    Ok(out)
}

fn upload_safe_suffix(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(16)
        .collect::<String>()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    fn temp_sync_root() -> PathBuf {
        std::env::temp_dir().join(format!("yqgl-sync-test-{}", uuid::Uuid::new_v4().simple()))
    }

    #[tokio::test]
    async fn drive_tombstone_removes_existing_file() -> anyhow::Result<()> {
        let root = temp_sync_root();
        let target = root.join("folder").join("stale.txt");
        fs::create_dir_all(target.parent().unwrap()).await?;
        fs::write(&target, b"stale").await?;

        remove_drive_tombstone(&root, &target, &|| true).await?;

        assert!(!fs::try_exists(&target).await?);
        let _ = fs::remove_dir_all(&root).await;
        Ok(())
    }

    #[tokio::test]
    async fn drive_tombstone_removes_existing_folder() -> anyhow::Result<()> {
        let root = temp_sync_root();
        let target = root.join("stale-folder");
        fs::create_dir_all(&target).await?;
        fs::write(target.join("old.txt"), b"stale").await?;

        remove_drive_tombstone(&root, &target, &|| true).await?;

        assert!(!fs::try_exists(&target).await?);
        let _ = fs::remove_dir_all(&root).await;
        Ok(())
    }

    #[tokio::test]
    async fn drive_tombstone_stops_when_sync_is_cancelled() -> anyhow::Result<()> {
        let root = temp_sync_root();
        let target = root.join("big-stale-folder");
        fs::create_dir_all(&target).await?;
        for i in 0..20 {
            fs::write(target.join(format!("{i}.txt")), b"stale").await?;
        }
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_for_check = calls.clone();

        let result = remove_drive_tombstone(&root, &target, &move || {
            calls_for_check.fetch_add(1, Ordering::SeqCst) < 4
        })
        .await;

        assert!(result.is_err(), "cancelled tombstone deletion should stop");
        let _ = fs::remove_dir_all(&root).await;
        Ok(())
    }
}
