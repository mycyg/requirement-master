//! Generic 5 MB chunked uploader used by both:
//!   - [`crate::delivery`] (POSTs `/api/requirements/{id}/delivery/{init|chunk|finalize}`)
//!   - [`crate::commands::submitter::upload_attachment`]
//!     (POSTs `/api/requirements/{id}/upload/{init|chunk/idx|finalize}`)
//!
//! Both backend flows speak the same protocol: init → many chunk PUTs → finalize.
//! The only thing that differs is the URL template, which the caller provides
//! via closures. Progress events are emitted under a caller-chosen event name.
//!
//! Keeping a single implementation means bugs (off-by-one chunk size, missing
//! auth header, mismatched content-type) get fixed once for everyone.

use std::path::Path;
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncRead, AsyncReadExt};

use crate::config::ConfigState;
use crate::error::{Error, Result};
use crate::http;

pub const CHUNK_SIZE: usize = 5 * 1024 * 1024;

#[derive(Debug, Serialize, Clone)]
pub struct UploadProgress {
    pub req_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub op_id: Option<String>,
    pub phase: String, // "init" | "chunk" | "finalize" | "done" | "error"
    pub sent: u64,
    pub total: u64,
}

pub struct UploadUrls<F, G, H>
where
    F: Fn() -> String,
    G: Fn(usize, &str) -> String,
    H: Fn(&str) -> String,
{
    pub init: F,
    pub chunk: G,
    pub finalize: H,
}

fn total_chunks_for_size(size: u64) -> Result<usize> {
    if size == 0 {
        return Err(Error::Other("不能上传空文件，请选择有内容的文件。".into()));
    }
    Ok(((size as usize + CHUNK_SIZE - 1) / CHUNK_SIZE).max(1))
}

/// Upload `file_path` to the configured backend, emitting `event_name` progress
/// events tagged with `req_id`. Returns the JSON response from the finalize
/// endpoint (e.g. the created `AttachmentOut` record).
///
/// `init_extras` is merged into the init body before sending — used by callers
/// that need extra fields like `{parent_id, conflict}` for project-drive uploads.
pub async fn upload_file<F, G, H>(
    app: &AppHandle,
    state: &ConfigState,
    req_id: &str,
    file_path: &Path,
    filename: &str,
    mime: Option<&str>,
    urls: UploadUrls<F, G, H>,
    event_name: &str,
    init_extras: Option<serde_json::Value>,
) -> Result<serde_json::Value>
where
    F: Fn() -> String,
    G: Fn(usize, &str) -> String,
    H: Fn(&str) -> String,
{
    upload_file_inner(
        app,
        state,
        req_id,
        file_path,
        filename,
        mime,
        urls,
        event_name,
        init_extras,
        None,
        None::<fn() -> bool>,
    )
    .await
}

pub async fn upload_file_with_progress_id<F, G, H>(
    app: &AppHandle,
    state: &ConfigState,
    req_id: &str,
    file_path: &Path,
    filename: &str,
    mime: Option<&str>,
    urls: UploadUrls<F, G, H>,
    event_name: &str,
    init_extras: Option<serde_json::Value>,
    progress_id: Option<&str>,
) -> Result<serde_json::Value>
where
    F: Fn() -> String,
    G: Fn(usize, &str) -> String,
    H: Fn(&str) -> String,
{
    upload_file_inner(
        app,
        state,
        req_id,
        file_path,
        filename,
        mime,
        urls,
        event_name,
        init_extras,
        progress_id,
        None::<fn() -> bool>,
    )
    .await
}

pub async fn upload_file_with_cancel<F, G, H, C>(
    app: &AppHandle,
    state: &ConfigState,
    req_id: &str,
    file_path: &Path,
    filename: &str,
    mime: Option<&str>,
    urls: UploadUrls<F, G, H>,
    event_name: &str,
    init_extras: Option<serde_json::Value>,
    progress_id: Option<&str>,
    should_continue: C,
) -> Result<serde_json::Value>
where
    F: Fn() -> String,
    G: Fn(usize, &str) -> String,
    H: Fn(&str) -> String,
    C: Fn() -> bool,
{
    upload_file_inner(
        app,
        state,
        req_id,
        file_path,
        filename,
        mime,
        urls,
        event_name,
        init_extras,
        progress_id,
        Some(should_continue),
    )
    .await
}

async fn upload_file_inner<F, G, H, C>(
    app: &AppHandle,
    state: &ConfigState,
    req_id: &str,
    file_path: &Path,
    filename: &str,
    mime: Option<&str>,
    urls: UploadUrls<F, G, H>,
    event_name: &str,
    init_extras: Option<serde_json::Value>,
    progress_id: Option<&str>,
    should_continue: Option<C>,
) -> Result<serde_json::Value>
where
    F: Fn() -> String,
    G: Fn(usize, &str) -> String,
    H: Fn(&str) -> String,
    C: Fn() -> bool,
{
    let result = upload_file_inner_impl(
        app,
        state,
        req_id,
        file_path,
        filename,
        mime,
        urls,
        event_name,
        init_extras,
        progress_id,
        should_continue,
    )
    .await;
    if result.is_err() {
        emit(app, event_name, req_id, progress_id, "error", 0, 0);
    }
    result
}

async fn upload_file_inner_impl<F, G, H, C>(
    app: &AppHandle,
    state: &ConfigState,
    req_id: &str,
    file_path: &Path,
    filename: &str,
    mime: Option<&str>,
    urls: UploadUrls<F, G, H>,
    event_name: &str,
    init_extras: Option<serde_json::Value>,
    progress_id: Option<&str>,
    should_continue: Option<C>,
) -> Result<serde_json::Value>
where
    F: Fn() -> String,
    G: Fn(usize, &str) -> String,
    H: Fn(&str) -> String,
    C: Fn() -> bool,
{
    ensure_not_cancelled(&should_continue)?;
    let size = tokio::fs::metadata(file_path).await?.len();
    let total_chunks = total_chunks_for_size(size)?;

    ensure_not_cancelled(&should_continue)?;
    emit(app, event_name, req_id, progress_id, "init", 0, size);

    let client = http::client(state);

    // init
    ensure_not_cancelled(&should_continue)?;
    let init_url = (urls.init)();
    let mut init_body = serde_json::json!({
        "filename": filename,
        "total_size": size,
        "total_chunks": total_chunks,
        "mime": mime.unwrap_or("application/octet-stream"),
    });
    if let (Some(obj), Some(extras)) = (
        init_body.as_object_mut(),
        init_extras.as_ref().and_then(|v| v.as_object()),
    ) {
        for (k, v) in extras {
            obj.insert(k.clone(), v.clone());
        }
    }
    let init_response = send_with_cancel(
        http::with_auth(client.post(&init_url), state).json(&init_body),
        &should_continue,
    )
    .await?
    .error_for_status()?;
    ensure_not_cancelled(&should_continue)?;
    let init: serde_json::Value = json_with_cancel(init_response, &should_continue).await?;
    ensure_not_cancelled(&should_continue)?;

    let upload_id = init
        .get("upload_id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| Error::Other("init response missing upload_id".into()))?
        .to_string();

    // chunks
    // Use read_exact (not read) — `read` can return fewer bytes than requested
    // even mid-file (Windows file handles, network filesystems, signals).
    // With `total_chunks` fixed up front, a short read on a non-final chunk
    // would silently send a smaller body and truncate the file server-side.
    let mut f = tokio::fs::File::open(file_path).await?;
    let mut sent: u64 = 0;
    for idx in 0..total_chunks {
        ensure_not_cancelled(&should_continue)?;
        let remaining = size.saturating_sub(sent);
        let this_chunk = std::cmp::min(CHUNK_SIZE as u64, remaining) as usize;
        let mut buf = vec![0u8; this_chunk];
        read_exact_with_cancel(&mut f, &mut buf, &should_continue).await?;
        let url = (urls.chunk)(idx, &upload_id);
        ensure_not_cancelled(&should_continue)?;
        send_with_cancel(
            http::with_auth(client.put(&url), state)
                .header("Content-Type", "application/octet-stream")
                .body(buf),
            &should_continue,
        )
        .await?
        .error_for_status()?;
        ensure_not_cancelled(&should_continue)?;
        sent += this_chunk as u64;
        emit(app, event_name, req_id, progress_id, "chunk", sent, size);
    }

    // finalize
    ensure_not_cancelled(&should_continue)?;
    emit(app, event_name, req_id, progress_id, "finalize", sent, size);
    let fin_url = (urls.finalize)(&upload_id);
    let final_response = send_with_cancel(
        http::with_auth(client.post(&fin_url), state),
        &should_continue,
    )
    .await?
    .error_for_status()?;
    ensure_not_cancelled(&should_continue)?;
    let final_body: serde_json::Value = json_with_cancel(final_response, &should_continue).await?;
    ensure_not_cancelled(&should_continue)?;

    emit(app, event_name, req_id, progress_id, "done", size, size);
    Ok(final_body)
}

async fn send_with_cancel<C>(
    request: reqwest::RequestBuilder,
    should_continue: &Option<C>,
) -> Result<reqwest::Response>
where
    C: Fn() -> bool,
{
    ensure_not_cancelled(should_continue)?;
    if should_continue.is_none() {
        return Ok(request.send().await?);
    }

    let pending = request.send();
    tokio::pin!(pending);
    loop {
        tokio::select! {
            response = &mut pending => {
                ensure_not_cancelled(should_continue)?;
                return Ok(response?);
            }
            _ = tokio::time::sleep(Duration::from_millis(200)) => {
                ensure_not_cancelled(should_continue)?;
            }
        }
    }
}

async fn json_with_cancel<T, C>(
    response: reqwest::Response,
    should_continue: &Option<C>,
) -> Result<T>
where
    T: DeserializeOwned,
    C: Fn() -> bool,
{
    ensure_not_cancelled(should_continue)?;
    if should_continue.is_none() {
        return Ok(response.json().await?);
    }

    let pending = response.json();
    tokio::pin!(pending);
    loop {
        tokio::select! {
            body = &mut pending => {
                ensure_not_cancelled(should_continue)?;
                return Ok(body?);
            }
            _ = tokio::time::sleep(Duration::from_millis(200)) => {
                ensure_not_cancelled(should_continue)?;
            }
        }
    }
}

async fn read_exact_with_cancel<R, C>(
    reader: &mut R,
    buf: &mut [u8],
    should_continue: &Option<C>,
) -> Result<()>
where
    R: AsyncRead + Unpin,
    C: Fn() -> bool,
{
    ensure_not_cancelled(should_continue)?;
    if should_continue.is_none() {
        reader.read_exact(buf).await?;
        return Ok(());
    }

    let pending = reader.read_exact(buf);
    tokio::pin!(pending);
    loop {
        tokio::select! {
            result = &mut pending => {
                ensure_not_cancelled(should_continue)?;
                result?;
                return Ok(());
            }
            _ = tokio::time::sleep(Duration::from_millis(200)) => {
                ensure_not_cancelled(should_continue)?;
            }
        }
    }
}

fn ensure_not_cancelled<C>(should_continue: &Option<C>) -> Result<()>
where
    C: Fn() -> bool,
{
    if should_continue.as_ref().map(|f| f()).unwrap_or(true) {
        Ok(())
    } else {
        Err(Error::Other("operation cancelled".into()))
    }
}

fn emit(
    app: &AppHandle,
    event: &str,
    req_id: &str,
    op_id: Option<&str>,
    phase: &str,
    sent: u64,
    total: u64,
) {
    let _ = app.emit(
        event,
        UploadProgress {
            req_id: req_id.to_string(),
            op_id: op_id.map(str::to_string),
            phase: phase.to_string(),
            sent,
            total,
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn total_chunks_rejects_empty_files() {
        let err = total_chunks_for_size(0).expect_err("empty files should be rejected");
        assert!(err.to_string().contains("空文件"));
    }

    #[test]
    fn total_chunks_rounds_non_empty_files() {
        assert_eq!(total_chunks_for_size(1).unwrap(), 1);
        assert_eq!(total_chunks_for_size(CHUNK_SIZE as u64).unwrap(), 1);
        assert_eq!(total_chunks_for_size(CHUNK_SIZE as u64 + 1).unwrap(), 2);
    }
}
