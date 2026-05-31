//! 派活 / submitter-side Tauri commands. Thin shells over backend HTTP routes.
//!
//! Every command follows the same pattern as `requirements.rs`:
//!   1. Grab the configured `reqwest::Client` (with cookie jar and base url)
//!   2. Build the URL with `http::url`
//!   3. Attach the worker token via `http::with_auth` (so `require_local_client`
//!      gated endpoints — claim, sync, delivery, accept — authorise)
//!   4. Serialise body / parse response as `serde_json::Value`
//!
//! Keeping these as plain JSON pass-throughs means schema drift on the backend
//! doesn't immediately break compilation; the frontend handles shape.

use std::path::PathBuf;

use tauri::{AppHandle, State};

use crate::config::ConfigState;
use crate::error::Result;
use crate::http;
use crate::operation_locks::{ProjectDriveOpGuard, RequirementOpGuard};
use crate::sync::{
    download_response_to_tmp, ensure_dir_inside_root, ensure_parent_inside_root,
    replace_file_preserving_existing, safe_component,
};
use crate::upload::{upload_file_with_progress_id, UploadUrls};

/// Clone the shared `ConfigState` for use in moved closures / futures.
/// `ConfigState::clone` is cheap (Arc bump) and — critically — preserves
/// the shared backing storage, so config writes from any task are
/// immediately visible here. Earlier code wrapped the State in a fresh
/// `Arc<ConfigState>` built from a snapshot, isolating writers from
/// readers and silently breaking auth in long-running workers.
///
/// Use `ConfigState::clone(...)` explicitly because `(*state).clone()`
/// resolves to `tauri::State::clone` (which returns the wrapper, not
/// the inner T).
fn owned_state(state: &State<'_, ConfigState>) -> ConfigState {
    ConfigState::clone(state.inner())
}

// ---------- A. Reference data: projects, members ----------

#[tauri::command]
pub async fn list_my_projects(state: State<'_, ConfigState>) -> Result<serde_json::Value> {
    let client = http::client(&state);
    let url = http::url(&state, "/api/projects?state=active");
    Ok(http::with_auth(client.get(&url), &state)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

#[tauri::command]
pub async fn list_users(
    state: State<'_, ConfigState>,
    search: Option<String>,
) -> Result<serde_json::Value> {
    let client = http::client(&state);
    let q = search.unwrap_or_default();
    let url = http::url(
        &state,
        &format!("/api/users?search={}", urlencoding::encode(&q)),
    );
    Ok(http::with_auth(client.get(&url), &state)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

// ---------- B. Create / edit / dispatch / submit ----------

#[tauri::command]
pub async fn create_requirement(
    state: State<'_, ConfigState>,
    project_id: String,
    body: serde_json::Value,
) -> Result<serde_json::Value> {
    let client = http::client(&state);
    let url = http::url(&state, &format!("/api/projects/{project_id}/requirements"));
    Ok(http::with_auth(client.post(&url), &state)
        .json(&body)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

#[tauri::command]
pub async fn patch_planning(
    state: State<'_, ConfigState>,
    req_id: String,
    body: serde_json::Value,
) -> Result<serde_json::Value> {
    let client = http::client(&state);
    let url = http::url(&state, &format!("/api/requirements/{req_id}/planning"));
    Ok(http::with_auth(client.patch(&url), &state)
        .json(&body)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

#[tauri::command]
pub async fn patch_schedule(
    state: State<'_, ConfigState>,
    req_id: String,
    body: serde_json::Value,
) -> Result<serde_json::Value> {
    let client = http::client(&state);
    let url = http::url(&state, &format!("/api/requirements/{req_id}/schedule"));
    Ok(http::with_auth(client.patch(&url), &state)
        .json(&body)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

#[tauri::command]
pub async fn put_assignees(
    state: State<'_, ConfigState>,
    req_id: String,
    lead_user_id: Option<String>,
    collaborator_user_ids: Vec<String>,
) -> Result<serde_json::Value> {
    let client = http::client(&state);
    let url = http::url(&state, &format!("/api/requirements/{req_id}/assignees"));
    Ok(http::with_auth(client.put(&url), &state)
        .json(&serde_json::json!({
            "lead_user_id": lead_user_id,
            "collaborator_user_ids": collaborator_user_ids,
        }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

#[tauri::command]
pub async fn submit_requirement(
    app: AppHandle,
    state: State<'_, ConfigState>,
    req_id: String,
) -> Result<serde_json::Value> {
    let client = http::client(&state);
    let url = http::url(&state, &format!("/api/requirements/{req_id}/submit"));
    let out = http::with_auth(client.post(&url), &state)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    crate::spec_watch::stop_with_app(&app, &req_id);
    Ok(out)
}

/// Composite: finalize the summary (so backend will accept submit) then submit.
/// This is what the wizard's "立即投递" button calls — skips the AI clarification
/// chat because the wizard already collected structured info.
#[tauri::command]
pub async fn finalize_and_submit(
    app: AppHandle,
    state: State<'_, ConfigState>,
    req_id: String,
    summary_md: Option<String>,
    title: Option<String>,
) -> Result<serde_json::Value> {
    let client = http::client(&state);

    let fin_url = http::url(
        &state,
        &format!("/api/requirements/{req_id}/finalize-summary"),
    );
    http::with_auth(client.post(&fin_url), &state)
        .json(&serde_json::json!({ "summary_md": summary_md, "title": title }))
        .send()
        .await?
        .error_for_status()?;

    let submit_url = http::url(&state, &format!("/api/requirements/{req_id}/submit"));
    let out = http::with_auth(client.post(&submit_url), &state)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    crate::spec_watch::stop_with_app(&app, &req_id);
    Ok(out)
}

#[tauri::command]
pub async fn delete_requirement(
    app: AppHandle,
    state: State<'_, ConfigState>,
    req_id: String,
) -> Result<()> {
    let client = http::client(&state);
    let url = http::url(&state, &format!("/api/requirements/{req_id}"));
    http::with_auth(client.delete(&url), &state)
        .send()
        .await?
        .error_for_status()?;
    crate::spec_watch::stop_with_app(&app, &req_id);
    Ok(())
}

// ---------- G. Admin (managed-by-小光) ----------

#[tauri::command]
pub async fn set_user_admin(
    state: State<'_, ConfigState>,
    user_id: String,
    is_admin: bool,
) -> Result<serde_json::Value> {
    let client = http::client(&state);
    let url = http::url(&state, &format!("/api/users/{user_id}/admin"));
    Ok(http::with_auth(client.put(&url), &state)
        .json(&serde_json::json!({ "is_admin": is_admin }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

// ---------- I. Tray unread badge ----------
// The OS doesn't give us a real red-dot overlay on the tray icon (Win11 has
// no public API for that), so we communicate unread state via the tray
// tooltip: e.g. "需求管理大师 · 3 条新通知". The label appears on hover and
// next to the icon on macOS. Cheap to maintain, no extra icon assets.

#[tauri::command]
pub fn update_tray_unread(app: AppHandle, count: u32) -> Result<()> {
    let title = if count == 0 {
        "需求管理大师".to_string()
    } else {
        format!("需求管理大师 · {count} 条新通知")
    };
    if let Some(tray) = app.tray_by_id("main-tray") {
        let _ = tray.set_tooltip(Some(&title));
        let _ = tray.set_title(Some(&title));
    }
    Ok(())
}

// ---------- H. AI clarification chat (read history + post answer + trigger auto-process) ----------
// The streaming POST /chat itself is hit directly from the React side via
// `useChatStream` (SSE through fetch + ReadableStream — works fine inside the
// Tauri webview). These commands are for the non-streaming round-trips.

#[tauri::command]
pub async fn chat_messages(
    state: State<'_, ConfigState>,
    req_id: String,
) -> Result<serde_json::Value> {
    let client = http::client(&state);
    let url = http::url(&state, &format!("/api/requirements/{req_id}/chat/messages"));
    Ok(http::with_auth(client.get(&url), &state)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

#[tauri::command]
pub async fn post_chat_answer(
    state: State<'_, ConfigState>,
    req_id: String,
    body: serde_json::Value,
) -> Result<serde_json::Value> {
    let client = http::client(&state);
    let url = http::url(&state, &format!("/api/requirements/{req_id}/chat/answer"));
    Ok(http::with_auth(client.post(&url), &state)
        .json(&body)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

#[tauri::command]
pub async fn auto_process(
    app: AppHandle,
    state: State<'_, ConfigState>,
    req_id: String,
) -> Result<serde_json::Value> {
    let client = http::client(&state);
    let url = http::url(&state, &format!("/api/requirements/{req_id}/auto-process"));
    let out = http::with_auth(client.post(&url), &state)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    crate::spec_watch::stop_with_app(&app, &req_id);
    Ok(out)
}

#[tauri::command]
pub async fn delete_user(state: State<'_, ConfigState>, user_id: String) -> Result<()> {
    let client = http::client(&state);
    let url = http::url(&state, &format!("/api/users/{user_id}"));
    http::with_auth(client.delete(&url), &state)
        .send()
        .await?
        .error_for_status()?;
    Ok(())
}

#[tauri::command]
pub async fn create_project(
    state: State<'_, ConfigState>,
    name: String,
    slug: String,
    description: Option<String>,
) -> Result<serde_json::Value> {
    let client = http::client(&state);
    let url = http::url(&state, "/api/projects");
    Ok(http::with_auth(client.post(&url), &state)
        .json(&serde_json::json!({ "name": name, "slug": slug, "description": description }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

#[tauri::command]
pub async fn delete_project(
    state: State<'_, ConfigState>,
    project_id: String,
) -> Result<serde_json::Value> {
    let client = http::client(&state);
    let url = http::url(&state, &format!("/api/projects/{project_id}"));
    Ok(http::with_auth(client.delete(&url), &state)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

// ---------- F. Project Drive (shared per-project files) ----------

#[tauri::command]
pub async fn list_drive_root(
    state: State<'_, ConfigState>,
    project_id: String,
) -> Result<serde_json::Value> {
    let client = http::client(&state);
    let url = http::url(&state, &format!("/api/projects/{project_id}/drive"));
    Ok(http::with_auth(client.get(&url), &state)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

// SECURITY (defense-in-depth): `file_path` comes from the renderer (sourced
// from the @tauri-apps/plugin-dialog picker). It is intentionally NOT
// sync_root-contained — attachments/drive items are arbitrary files the user
// picks from anywhere. The theoretical "forge an arbitrary path via webview
// XSS" vector is closed at the root: tauri.conf.json sets `script-src 'self'`
// and the webview uses zero dangerouslySetInnerHTML, so no injected script can
// run to call this with a forged path. A Rust-owned picker would be marginally
// stronger but is unnecessary while that CSP holds.
#[tauri::command]
pub async fn upload_drive_item(
    app: AppHandle,
    state: State<'_, ConfigState>,
    project_id: String,
    file_path: String,
    op_id: Option<String>,
) -> Result<serde_json::Value> {
    let _active = ProjectDriveOpGuard::acquire(&project_id, "该项目网盘正在上传或同步中，请稍候")?;
    let state_arc = owned_state(&state);
    let path = PathBuf::from(&file_path);
    let filename = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "drop.bin".to_string());
    let mime = mime_guess::from_path(&path)
        .first_or_octet_stream()
        .essence_str()
        .to_string();

    let proj_for_urls = project_id.clone();
    let base = http::base_url(&state_arc);
    let urls = UploadUrls {
        init: {
            let b = base.clone();
            let proj = proj_for_urls.clone();
            move || http::url_from_base(&b, &format!("/api/projects/{proj}/drive/upload/init"))
        },
        chunk: {
            let b = base.clone();
            let proj = proj_for_urls.clone();
            move |idx: usize, upload_id: &str| {
                http::url_from_base(
                    &b,
                    &format!("/api/projects/{proj}/drive/upload/{upload_id}/chunk/{idx}"),
                )
            }
        },
        finalize: {
            let b = base.clone();
            let proj = proj_for_urls.clone();
            move |upload_id: &str| {
                http::url_from_base(
                    &b,
                    &format!("/api/projects/{proj}/drive/upload/{upload_id}/finalize"),
                )
            }
        },
    };

    // Drive init needs `conflict` (auto-rename on duplicate so we never block).
    // `parent_id` omitted = upload to project root.
    let extras = serde_json::json!({ "conflict": "rename" });

    upload_file_with_progress_id(
        &app,
        &state_arc,
        &project_id, // tagged as the "channel" for upload-progress events
        &path,
        &filename,
        Some(&mime),
        urls,
        "drive-upload-progress",
        Some(extras),
        op_id.as_deref(),
    )
    .await
}

// ---------- D. Verification / revision (used by M5's ReviewDelivery) ----------

#[tauri::command]
pub async fn accept_requirement(
    state: State<'_, ConfigState>,
    req_id: String,
    note: Option<String>,
) -> Result<serde_json::Value> {
    let client = http::client(&state);
    let url = http::url(&state, &format!("/api/requirements/{req_id}/accept"));
    let mut req = http::with_auth(client.post(&url), &state);
    if let Some(n) = note {
        req = req.json(&serde_json::json!({ "note_md": n }));
    }
    Ok(req.send().await?.error_for_status()?.json().await?)
}

// ---------- C. Submitter-side attachment upload + listing ----------

#[tauri::command]
pub async fn list_attachments(
    state: State<'_, ConfigState>,
    req_id: String,
) -> Result<serde_json::Value> {
    let client = http::client(&state);
    let url = http::url(&state, &format!("/api/requirements/{req_id}/attachments"));
    Ok(http::with_auth(client.get(&url), &state)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

// SECURITY: see upload_drive_item — `file_path` is picker-sourced and the
// webview CSP (`script-src 'self'`, no dangerouslySetInnerHTML) closes the
// forged-path-via-XSS vector. Defense-in-depth; intentionally not
// sync_root-contained because attachments are arbitrary user files.
#[tauri::command]
pub async fn upload_attachment(
    app: AppHandle,
    state: State<'_, ConfigState>,
    req_id: String,
    file_path: String,
    op_id: Option<String>,
) -> Result<serde_json::Value> {
    let state_arc = owned_state(&state);
    let path = PathBuf::from(&file_path);
    let filename = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "upload.bin".to_string());
    let mime = mime_guess::from_path(&path)
        .first_or_octet_stream()
        .essence_str()
        .to_string();

    let req_for_urls = req_id.clone();
    let base = http::base_url(&state_arc);
    let urls = UploadUrls {
        init: {
            let b = base.clone();
            move || {
                http::url_from_base(&b, &format!("/api/requirements/{req_for_urls}/upload/init"))
            }
        },
        chunk: {
            let b = base.clone();
            let req = req_id.clone();
            move |idx: usize, upload_id: &str| {
                http::url_from_base(
                    &b,
                    &format!("/api/requirements/{req}/upload/{upload_id}/chunk/{idx}"),
                )
            }
        },
        finalize: {
            let b = base.clone();
            let req = req_id.clone();
            move |upload_id: &str| {
                http::url_from_base(
                    &b,
                    &format!("/api/requirements/{req}/upload/{upload_id}/finalize"),
                )
            }
        },
    };

    upload_file_with_progress_id(
        &app,
        &state_arc,
        &req_id,
        &path,
        &filename,
        Some(&mime),
        urls,
        "upload-progress",
        None,
        op_id.as_deref(),
    )
    .await
}

// ---------- E. Spec folder watcher ----------

#[tauri::command]
pub async fn start_spec_watcher(
    app: AppHandle,
    state: State<'_, ConfigState>,
    req_id: String,
) -> Result<String> {
    let state_arc = owned_state(&state);
    let folder = crate::spec_watch::start(app, state_arc, req_id).await?;
    Ok(folder.to_string_lossy().to_string())
}

#[tauri::command]
pub fn stop_spec_watcher(app: AppHandle, req_id: String) {
    crate::spec_watch::stop_with_app(&app, &req_id);
}

#[tauri::command]
pub fn spec_watcher_status(req_id: String) -> bool {
    crate::spec_watch::is_watching(&req_id)
}

#[tauri::command]
pub async fn open_spec_folder(state: State<'_, ConfigState>, req_id: String) -> Result<()> {
    // Re-derive project_slug + code so we don't need to round-trip in JS.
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
        .unwrap_or("unknown");
    let code = meta.get("code").and_then(|v| v.as_str()).unwrap_or(&req_id);

    let sync_root = state.read().sync_root.clone();
    let path = PathBuf::from(&sync_root)
        .join(safe_component(slug, "project")?)
        .join(safe_component(code, "requirement")?)
        .join("spec");
    ensure_dir_inside_root(&PathBuf::from(&sync_root), &path).await?;
    std::fs::create_dir_all(&path)?;
    ensure_dir_inside_root(&PathBuf::from(&sync_root), &path).await?;

    crate::commands::shell::open_folder(state, path.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn download_delivery(
    state: State<'_, ConfigState>,
    req_id: String,
    delivery_id: Option<String>,
) -> Result<serde_json::Value> {
    let _active = RequirementOpGuard::acquire(&req_id, "该需求正在下载交付物，请稍候")?;
    let client = http::client(&state);
    let base = http::base_url(&state);

    // 1. Find the exact delivery the user clicked, or the latest one for
    // legacy callers that only pass req_id.
    let list_url = http::url_from_base(&base, &format!("/api/requirements/{req_id}/deliveries"));
    let deliveries: serde_json::Value = http::with_auth(client.get(&list_url), &state)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let arr = deliveries
        .as_array()
        .ok_or_else(|| crate::error::Error::Other("deliveries response not an array".into()))?;
    let selected = if let Some(target_id) = delivery_id.as_deref() {
        arr.iter()
            .find(|d| d.get("id").and_then(|v| v.as_str()) == Some(target_id))
    } else {
        arr.iter()
            .max_by_key(|d| d.get("round").and_then(|r| r.as_i64()).unwrap_or(0))
    }
    .ok_or_else(|| {
        crate::error::Error::Other(if delivery_id.is_some() {
            "delivery no longer exists".into()
        } else {
            "no deliveries yet".into()
        })
    })?;
    let delivery_id = selected
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| crate::error::Error::Other("delivery missing id".into()))?
        .to_string();
    let round = selected.get("round").and_then(|v| v.as_i64()).unwrap_or(1);
    let expected_size = selected.get("package_size").and_then(|v| v.as_u64());
    let expected_sha = selected
        .get("package_sha256")
        .and_then(|v| v.as_str())
        .filter(|v| !v.is_empty())
        .map(str::to_string);

    // 2. Look up project_slug + code so we know where on disk to drop the zip.
    let req_url = http::url_from_base(&base, &format!("/api/requirements/{req_id}"));
    let req_meta: serde_json::Value = http::with_auth(client.get(&req_url), &state)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let slug = req_meta
        .get("project_slug")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();
    let code = req_meta
        .get("code")
        .and_then(|v| v.as_str())
        .unwrap_or(&req_id)
        .to_string();

    let sync_root = state.read().sync_root.clone();
    let dest_dir = PathBuf::from(&sync_root)
        .join(safe_component(&slug, "project")?)
        .join(safe_component(&code, "requirement")?)
        .join("deliveries");
    ensure_dir_inside_root(&PathBuf::from(&sync_root), &dest_dir).await?;
    tokio::fs::create_dir_all(&dest_dir).await?;
    ensure_dir_inside_root(&PathBuf::from(&sync_root), &dest_dir).await?;
    let dest_path = dest_dir.join(format!("round-{round}.zip"));
    ensure_parent_inside_root(&PathBuf::from(&sync_root), &dest_path).await?;
    if let Ok(meta) = tokio::fs::symlink_metadata(&dest_path).await {
        if meta.file_type().is_symlink() {
            return Err(crate::error::Error::Other(
                "refusing to overwrite symlink delivery package".into(),
            ));
        }
        if meta.is_dir() {
            return Err(crate::error::Error::Other(
                "delivery package path is a directory".into(),
            ));
        }
    }

    // 3. Stream the package to disk.
    let dl_url = http::url_from_base(&base, &format!("/api/deliveries/{delivery_id}/package"));
    let resp = http::with_auth(client.get(&dl_url), &state)
        .send()
        .await?
        .error_for_status()?;
    let tmp_path =
        dest_path.with_extension(format!("zip.{}.download", uuid::Uuid::new_v4().simple()));
    ensure_parent_inside_root(&PathBuf::from(&sync_root), &tmp_path).await?;
    let (downloaded_size, actual_sha) = download_response_to_tmp(resp, &tmp_path).await?;
    if let Some(want) = expected_size {
        if downloaded_size != want {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(crate::error::Error::Other(format!(
                "delivery package size mismatch: expected {want}, got {downloaded_size}"
            )));
        }
    }
    if let Some(want) = expected_sha {
        if actual_sha != want {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(crate::error::Error::Other(
                "delivery package sha256 mismatch".into(),
            ));
        }
    }
    replace_file_preserving_existing(&dest_path, &tmp_path).await?;

    Ok(serde_json::json!({
        "delivery_id": delivery_id,
        "round": round,
        "saved_path": dest_path.to_string_lossy(),
    }))
}

#[tauri::command]
pub async fn request_revision(
    state: State<'_, ConfigState>,
    req_id: String,
    reason_md: String,
) -> Result<serde_json::Value> {
    let client = http::client(&state);
    let url = http::url(&state, &format!("/api/requirements/{req_id}/revisions"));
    Ok(http::with_auth(client.post(&url), &state)
        .json(&serde_json::json!({ "reason_md": reason_md }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}
