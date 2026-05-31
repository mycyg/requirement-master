use tauri::{AppHandle, State};

use crate::config::ConfigState;
use crate::error::{Error, Result};
use crate::operation_locks::{ProjectDriveOpGuard, RequirementOpGuard};
use crate::sync;

#[tauri::command]
pub async fn trigger_sync(
    app: AppHandle,
    state: State<'_, ConfigState>,
    req_id: String,
) -> Result<()> {
    let _active = RequirementOpGuard::acquire(&req_id, "该需求正在同步或交付中，请稍候")?;
    // Clone the shared state — ConfigState::clone is a cheap Arc bump
    // that preserves the underlying Mutex<Config>, so writes elsewhere
    // (set_config, register_device) remain visible to this worker.
    // Explicit ConfigState::clone — (*state).clone() resolves to
    // tauri::State::clone (returns the wrapper, not the inner T).
    sync::sync_requirement(app, ConfigState::clone(state.inner()), req_id.clone()).await
}

#[tauri::command]
pub async fn trigger_drive_sync(
    app: AppHandle,
    state: State<'_, ConfigState>,
    project_id: String,
    op_id: Option<String>,
) -> Result<()> {
    let _active = ProjectDriveOpGuard::acquire(&project_id, "该项目网盘正在上传或同步中，请稍候")?;
    let cfg = state.inner().read();
    if !cfg.drive_sync_enabled || cfg.drive_sync_paused || cfg.drive_sync_mode == "off" {
        return Err(Error::Other(
            "project drive sync is disabled or paused".into(),
        ));
    }
    if cfg.drive_sync_mode == "two_way" {
        return Err(Error::Other(
            "two-way drive sync is not available in this build; use download-only mode".into(),
        ));
    }
    drop(cfg);
    sync::sync_drive_download(
        app,
        ConfigState::clone(state.inner()),
        project_id.clone(),
        op_id,
    )
    .await
}
