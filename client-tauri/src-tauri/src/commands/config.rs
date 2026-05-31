use tauri::State;

use crate::config::{Config, ConfigState};
use crate::error::{Error, Result};
use crate::http;

#[tauri::command]
pub fn get_config(state: State<'_, ConfigState>) -> Config {
    state.read()
}

fn validate_availability_status(value: &str) -> Result<String> {
    let status = value.trim();
    match status {
        "free" | "busy" | "custom" => Ok(status.to_string()),
        _ => Err(Error::Config("接单状态只能是 free、busy 或 custom".into())),
    }
}

fn clean_availability_text(value: Option<String>) -> Option<String> {
    value.and_then(|v| {
        let trimmed = v.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.chars().take(128).collect())
        }
    })
}

fn validated_root(value: &str, label: &str) -> Result<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(Error::Config(format!("{label}不能为空")));
    }
    Ok(trimmed.to_string())
}

fn endpoint_changed(obj: &serde_json::Map<String, serde_json::Value>, cfg: &Config) -> bool {
    obj.get("server_ip")
        .and_then(|v| v.as_str())
        .is_some_and(|v| v != cfg.server_ip)
        || obj
            .get("server_port")
            .and_then(|v| v.as_u64())
            .is_some_and(|v| v as u16 != cfg.server_port)
        || obj
            .get("server_scheme")
            .and_then(|v| v.as_str())
            .is_some_and(|v| v != cfg.server_scheme)
        || obj
            .get("server_url")
            .and_then(|v| v.as_str())
            .is_some_and(|v| v != cfg.server_url)
}

#[tauri::command]
pub fn set_config(state: State<'_, ConfigState>, patch: serde_json::Value) -> Result<Config> {
    if let Some(obj) = patch.as_object() {
        if let Some(v) = obj.get("sync_root").and_then(|v| v.as_str()) {
            validated_root(v, "需求工作目录")?;
        }
        if let Some(v) = obj.get("drive_sync_root").and_then(|v| v.as_str()) {
            validated_root(v, "项目网盘目录")?;
        }
        if let Some(v) = obj.get("server_port") {
            match v.as_u64() {
                Some(port) if port > 0 && port <= u16::MAX as u64 => {}
                _ => return Err(Error::Config("端口必须是 1-65535 的整数".into())),
            }
        }
        if let Some(v) = obj.get("server_scheme").and_then(|v| v.as_str()) {
            let scheme = v.trim().to_ascii_lowercase();
            if scheme != "http" && scheme != "https" {
                return Err(Error::Config("服务端协议只能是 http 或 https".into()));
            }
        }
        if let Some(v) = obj.get("server_url").and_then(|v| v.as_str()) {
            let raw = v.trim();
            if !raw.is_empty() {
                match reqwest::Url::parse(raw) {
                    Ok(u) if matches!(u.scheme(), "http" | "https") && u.host().is_some() => {}
                    _ => return Err(Error::Config("服务端地址必须是合法的 http(s) URL".into())),
                }
            }
        }
        if let Some(v) = obj.get("availability_status").and_then(|v| v.as_str()) {
            validate_availability_status(v)?;
        }
    }
    let new = state.write(|cfg| {
        if let Some(obj) = patch.as_object() {
            // Identity-affecting fields: clear dedup state so notifications/reminders
            // don't carry over between users or server installations. Detect BEFORE
            // applying the patch by comparing new vs current.
            let endpoint_changed = endpoint_changed(obj, cfg);
            let identity_changed = obj
                .get("nickname")
                .and_then(|v| v.as_str())
                .is_some_and(|v| v != cfg.nickname)
                || endpoint_changed
                || obj
                    .get("client_token")
                    .and_then(|v| v.as_str())
                    .is_some_and(|v| v != cfg.client_token);

            if let Some(v) = obj.get("server_ip").and_then(|v| v.as_str()) {
                cfg.server_ip = v.into();
                cfg.server_url.clear();
            }
            if let Some(v) = obj.get("server_port").and_then(|v| v.as_u64()) {
                cfg.server_port = v as u16;
                cfg.server_url.clear();
            }
            if let Some(v) = obj.get("server_scheme").and_then(|v| v.as_str()) {
                cfg.server_scheme = v.into();
                cfg.server_url.clear();
            }
            if let Some(v) = obj.get("server_url").and_then(|v| v.as_str()) {
                cfg.server_url = v.into();
            }
            if let Some(v) = obj.get("nickname").and_then(|v| v.as_str()) {
                cfg.nickname = v.into();
            }
            if let Some(v) = obj.get("cookie_token").and_then(|v| v.as_str()) {
                cfg.cookie_token = v.into();
            }
            if let Some(v) = obj.get("client_token").and_then(|v| v.as_str()) {
                cfg.client_token = v.into();
            }
            if let Some(v) = obj.get("sync_root").and_then(|v| v.as_str()) {
                cfg.sync_root = v.trim().into();
            }
            if let Some(v) = obj.get("drive_sync_root").and_then(|v| v.as_str()) {
                cfg.drive_sync_root = v.trim().into();
            }
            if let Some(v) = obj.get("drive_sync_enabled").and_then(|v| v.as_bool()) {
                cfg.drive_sync_enabled = v;
            }
            if let Some(v) = obj.get("drive_sync_mode").and_then(|v| v.as_str()) {
                cfg.drive_sync_mode = v.into();
            }
            if let Some(v) = obj.get("drive_sync_paused").and_then(|v| v.as_bool()) {
                cfg.drive_sync_paused = v;
            }
            if let Some(v) = obj.get("availability_status").and_then(|v| v.as_str()) {
                cfg.availability_status =
                    validate_availability_status(v).unwrap_or_else(|_| "free".into());
            }
            if let Some(v) = obj.get("availability_text") {
                cfg.availability_text = if v.is_null() {
                    None
                } else {
                    clean_availability_text(v.as_str().map(|s| s.to_string()))
                };
            }
            if let Some(v) = obj.get("theme").and_then(|v| v.as_str()) {
                cfg.theme = v.into();
            }
            if let Some(v) = obj
                .get("reminder_offsets_minutes")
                .and_then(|v| v.as_array())
            {
                cfg.reminder_offsets_minutes = v.iter().filter_map(|x| x.as_i64()).collect();
            }
            // Coerce any stale `two_way` to `download` — the picker UI was
            // removed and the sync worker hard-rejects it.
            cfg.normalize_drive_mode();
            if endpoint_changed {
                if !obj.contains_key("cookie_token") {
                    cfg.cookie_token.clear();
                }
                if !obj.contains_key("client_token") {
                    cfg.client_token.clear();
                }
            }
            if identity_changed {
                cfg.clear_dedup_state();
            }
        }
    })?;
    // No http::refresh on cfg patch — the long-lived client picks up the new
    // base_url on the next request, and worker token is per-request injected.
    Ok(new)
}

pub(crate) async fn update_availability_status(
    state: ConfigState,
    status: String,
    availability_text: Option<String>,
) -> Result<Config> {
    let status = validate_availability_status(&status)?;
    let availability_text = clean_availability_text(availability_text);
    let client = http::client(&state);
    let url = http::url(&state, "/api/users/me/status");
    http::with_auth(client.put(&url), &state)
        .json(&serde_json::json!({
            "availability_status": status.clone(),
            "availability_text": availability_text.clone(),
        }))
        .send()
        .await?
        .error_for_status()?;
    state.write(|cfg| {
        cfg.availability_status = status;
        cfg.availability_text = availability_text;
    })
}

#[tauri::command]
pub async fn set_availability_status(
    state: State<'_, ConfigState>,
    status: String,
    availability_text: Option<String>,
) -> Result<Config> {
    update_availability_status(ConfigState::clone(state.inner()), status, availability_text).await
}

#[tauri::command]
pub async fn test_server(state: State<'_, ConfigState>) -> Result<serde_json::Value> {
    let client = http::client(&state);
    let url = http::url(&state, "/api/health");
    let resp = client.get(&url).send().await?;
    Ok(serde_json::json!({
        "ok": resp.status().is_success(),
        "status": resp.status().as_u16(),
    }))
}
