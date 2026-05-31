use std::path::PathBuf;

use tauri::{AppHandle, State};

use crate::config::ConfigState;
use crate::delivery;
use crate::error::Result;
use crate::operation_locks::RequirementOpGuard;

#[tauri::command]
pub async fn start_delivery(
    app: AppHandle,
    state: State<'_, ConfigState>,
    req_id: String,
    folder: String,
) -> Result<()> {
    let _active = RequirementOpGuard::acquire(&req_id, "该需求正在同步或交付中，请稍候")?;
    // Share the live ConfigState (cheap Arc-bump clone) so any token
    // update mid-upload propagates instead of being snapshotted.
    delivery::start_delivery(
        app,
        ConfigState::clone(state.inner()),
        req_id.clone(),
        PathBuf::from(folder),
    )
    .await
}
