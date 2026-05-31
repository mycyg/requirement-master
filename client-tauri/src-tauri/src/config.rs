//! Persistent client config. Field names match the old Python `client/yqgl_tray.py`
//! so existing installations migrate without losing tokens or sync state.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use directories::{BaseDirs, ProjectDirs};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Config {
    #[serde(default = "default_server_ip")]
    pub server_ip: String,
    #[serde(default = "default_server_port")]
    pub server_port: u16,
    #[serde(default = "default_scheme")]
    pub server_scheme: String,
    #[serde(default)]
    pub server_url: String,
    #[serde(default)]
    pub nickname: String,
    #[serde(default)]
    pub cookie_token: String,
    #[serde(default)]
    pub client_token: String,
    #[serde(default = "default_sync_root")]
    pub sync_root: String,
    #[serde(default = "default_drive_sync_root")]
    pub drive_sync_root: String,
    #[serde(default)]
    pub drive_sync_enabled: bool,
    #[serde(default = "default_drive_sync_mode")]
    pub drive_sync_mode: String, // "off" | "download" | "two_way"
    #[serde(default)]
    pub drive_sync_paused: bool,
    #[serde(default = "default_availability")]
    pub availability_status: String,
    #[serde(default)]
    pub availability_text: Option<String>,
    #[serde(default = "default_reminder_offsets")]
    pub reminder_offsets_minutes: Vec<i64>,
    #[serde(default)]
    pub known_reqs: serde_json::Value,
    #[serde(default)]
    pub known_revision_requests: serde_json::Value,
    #[serde(default)]
    pub known_reminders: serde_json::Value,
    #[serde(default)]
    pub known_notifications: serde_json::Value,
    #[serde(default = "default_theme")]
    pub theme: String, // "auto" | "light" | "dark"
}

// Empty default — LAN IP varies per deployment; a stale hardcoded one
// sent fresh installs to a dead server. Onboarding's "下一步" button is
// disabled until the user enters & verifies a real IP.
fn default_server_ip() -> String {
    String::new()
}
fn default_server_port() -> u16 {
    8080
}
fn default_scheme() -> String {
    "http".into()
}
#[cfg(target_os = "windows")]
fn default_sync_root() -> String {
    r"D:\工作需求".into()
}
#[cfg(not(target_os = "windows"))]
fn default_sync_root() -> String {
    BaseDirs::new()
        .map(|d| d.home_dir().join("工作需求").to_string_lossy().to_string())
        .unwrap_or_else(|| "工作需求".into())
}
#[cfg(target_os = "windows")]
fn default_drive_sync_root() -> String {
    r"D:\工作需求\项目网盘".into()
}
#[cfg(not(target_os = "windows"))]
fn default_drive_sync_root() -> String {
    PathBuf::from(default_sync_root())
        .join("项目网盘")
        .to_string_lossy()
        .to_string()
}
fn drive_sync_root_for(sync_root: &str) -> String {
    PathBuf::from(sync_root)
        .join("项目网盘")
        .to_string_lossy()
        .to_string()
}
fn default_drive_sync_mode() -> String {
    "download".into()
}
fn default_availability() -> String {
    "free".into()
}
fn default_reminder_offsets() -> Vec<i64> {
    vec![1440, 120, 0]
}
fn default_theme() -> String {
    "auto".into()
}

impl Default for Config {
    fn default() -> Self {
        let mut c = Config {
            server_ip: default_server_ip(),
            server_port: default_server_port(),
            server_scheme: default_scheme(),
            server_url: String::new(),
            nickname: String::new(),
            cookie_token: String::new(),
            client_token: String::new(),
            sync_root: default_sync_root(),
            drive_sync_root: default_drive_sync_root(),
            drive_sync_enabled: false,
            drive_sync_mode: default_drive_sync_mode(),
            drive_sync_paused: false,
            availability_status: default_availability(),
            availability_text: None,
            reminder_offsets_minutes: default_reminder_offsets(),
            known_reqs: serde_json::json!({}),
            known_revision_requests: serde_json::json!({}),
            known_reminders: serde_json::json!({}),
            known_notifications: serde_json::json!({}),
            theme: default_theme(),
        };
        c.recompute_url();
        c
    }
}

impl Config {
    pub fn recompute_url(&mut self) {
        if self.server_url.is_empty() && !self.server_ip.trim().is_empty() {
            self.server_url = format!(
                "{}://{}:{}",
                self.server_scheme, self.server_ip, self.server_port
            );
        }
    }

    /// Force-coerce any stale `two_way` setting back to `download`. The
    /// two-way mode was removed from the tray + UI but old config files
    /// (and `tauri build` packaged dev configs) may still hold the string.
    /// Without this coercion the user would land on Hub, the sync worker
    /// would log a hardcoded English error every 60s, and the picker UI
    /// has no way to set it back. Called from every Config entry point.
    pub fn normalize_drive_mode(&mut self) {
        if self.drive_sync_mode != "off" && self.drive_sync_mode != "download" {
            self.drive_sync_mode = "download".to_string();
        }
    }

    pub fn normalize_local_roots(&mut self) -> bool {
        let mut changed = false;
        let sync_root = self.sync_root.trim().to_string();
        if sync_root.is_empty() {
            self.sync_root = default_sync_root();
            changed = true;
        } else if sync_root != self.sync_root {
            self.sync_root = sync_root;
            changed = true;
        }

        let drive_sync_root = self.drive_sync_root.trim().to_string();
        if drive_sync_root.is_empty() {
            self.drive_sync_root = drive_sync_root_for(&self.sync_root);
            changed = true;
        } else if drive_sync_root != self.drive_sync_root {
            self.drive_sync_root = drive_sync_root;
            changed = true;
        }
        changed
    }

    /// Drop notification/reminder dedup state. Called on logout, nickname
    /// change, or server-URL swap so a re-onboarded user sees fresh
    /// toasts rather than having yesterday's identity's dedup rows
    /// silently suppress legitimate first-time notifications.
    pub fn clear_dedup_state(&mut self) {
        self.known_reqs = serde_json::json!({});
        self.known_revision_requests = serde_json::json!({});
        self.known_reminders = serde_json::json!({});
        self.known_notifications = serde_json::json!({});
    }

    pub fn base_url(&self) -> String {
        if !self.server_url.is_empty() {
            self.server_url.trim_end_matches('/').to_string()
        } else {
            format!(
                "{}://{}:{}",
                self.server_scheme, self.server_ip, self.server_port
            )
        }
    }

    /// Used by the Tauri setup hook to decide whether to route to onboarding.
    /// Kept on the Rust side so we can short-circuit window creation later.
    #[allow(dead_code)]
    pub fn is_complete(&self) -> bool {
        !self.nickname.is_empty() && !self.cookie_token.is_empty() && !self.client_token.is_empty()
    }
}

pub fn config_dir() -> Result<PathBuf> {
    let dirs = ProjectDirs::from("com", "mycyg", "yqgl")
        .ok_or_else(|| Error::Config("cannot resolve config dir".into()))?;
    Ok(dirs.config_dir().to_path_buf())
}

pub fn config_path() -> Result<PathBuf> {
    Ok(config_dir()?.join("config.json"))
}

fn parse_config(raw: &str) -> serde_json::Result<Config> {
    serde_json::from_str::<Config>(raw.trim_start_matches('\u{feff}'))
}

pub fn load() -> Result<Config> {
    let path = config_path()?;
    if !path.exists() {
        if let Some(legacy) = legacy_config_candidates().into_iter().find(|p| p.exists()) {
            if let Ok(raw) = fs::read_to_string(&legacy) {
                match parse_config(&raw) {
                    Ok(mut cfg) => {
                        let roots_changed = cfg.normalize_local_roots();
                        let drive_mode_before = cfg.drive_sync_mode.clone();
                        cfg.recompute_url();
                        cfg.normalize_drive_mode();
                        if let Some(parent) = path.parent() {
                            fs::create_dir_all(parent)?;
                        }
                        let backup = legacy.with_file_name("config.migrated-to-tauri.json");
                        let _ = fs::copy(&legacy, backup);
                        save(&cfg)?;
                        if roots_changed || drive_mode_before != cfg.drive_sync_mode {
                            tracing::info!("legacy config roots or drive mode were normalized during migration");
                        }
                        return Ok(cfg);
                    }
                    Err(e) => {
                        tracing::warn!(
                            "legacy config parse failed ({e}); falling back to defaults"
                        );
                    }
                }
            }
        }
        return Ok(Config::default());
    }
    let raw = fs::read_to_string(&path)?;
    // On parse failure, preserve the broken file as `config.broken-{ts}.json`
    // BEFORE falling back to defaults. Silent default-reset would log the
    // user out and a fresh onboarding revokes the existing device record
    // on the server — irreversible. Keeping the backup lets a human
    // (or a future repair tool) recover the tokens.
    let cfg = match parse_config(&raw) {
        Ok(mut c) => {
            let roots_changed = c.normalize_local_roots();
            let drive_mode_before = c.drive_sync_mode.clone();
            c.recompute_url();
            c.normalize_drive_mode();
            if roots_changed || drive_mode_before != c.drive_sync_mode {
                save(&c)?;
            }
            c
        }
        Err(e) => {
            tracing::warn!(
                "config.json parse failed ({e}); preserving as .broken backup and using defaults"
            );
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let backup = path.with_file_name(format!("config.broken-{ts}.json"));
            let _ = fs::copy(&path, &backup);
            Config::default()
        }
    };
    // Keep the user's chosen server URL intact. Team installs default to the
    // 192.168.5.x subnet; legacy configs can be corrected from Settings.
    Ok(cfg)
}

fn legacy_config_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(appdata) = std::env::var_os("APPDATA") {
        out.push(PathBuf::from(appdata).join("yqgl").join("config.json"));
    }
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME") {
        out.push(PathBuf::from(xdg).join("yqgl").join("config.json"));
    }
    if let Some(base) = BaseDirs::new() {
        out.push(base.config_dir().join("yqgl").join("config.json"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_local_roots_repairs_blank_and_trims_existing_values() {
        let mut cfg = Config {
            sync_root: "   ".to_string(),
            drive_sync_root: r"  D:\TeamDrive  ".to_string(),
            ..Config::default()
        };

        assert!(cfg.normalize_local_roots());
        assert_eq!(cfg.sync_root, default_sync_root());
        assert_eq!(cfg.drive_sync_root, r"D:\TeamDrive");
    }

    #[test]
    fn normalize_local_roots_is_noop_for_valid_defaults() {
        let mut cfg = Config::default();
        assert!(!cfg.normalize_local_roots());
    }

    #[test]
    fn normalize_local_roots_derives_blank_drive_root_from_custom_sync_root() {
        let mut cfg = Config {
            sync_root: "  custom-sync-root  ".to_string(),
            drive_sync_root: String::new(),
            ..Config::default()
        };

        assert!(cfg.normalize_local_roots());
        assert_eq!(cfg.sync_root, "custom-sync-root");
        assert_eq!(cfg.drive_sync_root, drive_sync_root_for("custom-sync-root"));
    }

    #[test]
    fn parse_config_accepts_utf8_bom_from_legacy_installer() {
        let raw = "\u{feff}{\"server_url\":\"http://192.168.5.53:8080\",\"nickname\":\"team\"}";
        let cfg = parse_config(raw).expect("config with BOM should parse");
        assert_eq!(cfg.server_url, "http://192.168.5.53:8080");
        assert_eq!(cfg.nickname, "team");
    }

    #[test]
    fn save_to_path_replaces_existing_config_file() {
        let dir = std::env::temp_dir().join(format!("yqgl-config-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("temp config dir");
        let path = dir.join("config.json");
        fs::write(&path, "{\"nickname\":\"old\"}").expect("seed config");

        let cfg = Config {
            nickname: "new".into(),
            ..Config::default()
        };
        save_to_path(&cfg, &path).expect("replace existing config");

        let saved = fs::read_to_string(&path).expect("read saved config");
        assert!(saved.contains("\"nickname\": \"new\""));
        assert!(!path.with_extension("json.tmp").exists());
        fs::remove_dir_all(&dir).expect("cleanup temp config dir");
    }

    #[test]
    fn config_state_write_keeps_memory_unchanged_when_save_fails() {
        let state = ConfigState {
            inner: Arc::new(Mutex::new(Config {
                nickname: "old".into(),
                ..Config::default()
            })),
        };

        let result = state.write_with_saver(
            |cfg| cfg.nickname = "new".into(),
            |_| Err(Error::Config("simulated save failure".into())),
        );

        assert!(result.is_err());
        assert_eq!(state.read().nickname, "old");
    }
}

pub fn save(cfg: &Config) -> Result<()> {
    let path = config_path()?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    save_to_path(cfg, &path)
}

fn save_to_path(cfg: &Config, path: &Path) -> Result<()> {
    let pretty = serde_json::to_string_pretty(cfg)?;
    // Atomic write — write to .tmp then rename. A crash or power-loss
    // mid-write would otherwise leave config.json half-truncated; the
    // next `load()` falls back to `unwrap_or_default()` which silently
    // logs the user out and re-onboarding revokes the server-side device
    // token (one-way data loss).
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, pretty)?;
    replace_file(&tmp, path)?;
    Ok(())
}

#[cfg(target_os = "windows")]
fn replace_file(tmp: &Path, path: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    let tmp_w: Vec<u16> = tmp.as_os_str().encode_wide().chain(Some(0)).collect();
    let path_w: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let ok = unsafe {
        MoveFileExW(
            tmp_w.as_ptr(),
            path_w.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn replace_file(tmp: &Path, path: &Path) -> Result<()> {
    fs::rename(tmp, path)?;
    Ok(())
}

/// Shared mutable handle held in tauri::State.
///
/// Stores the inner Mutex behind an Arc + impls Clone so that workers
/// (SSE, reminders, spec_watch, uploads) and per-command snapshots all
/// share the SAME underlying Config. The previous design wrapped a
/// per-clone `Mutex<Config>` — writes via `set_config` in one task
/// were invisible to any other task holding a separate clone. That
/// meant `register_device` writing `client_token` into the tauri-managed
/// state did NOT propagate to the SSE / reminders loops, which kept
/// auth-empty until the app was restarted.
#[derive(Clone)]
pub struct ConfigState {
    inner: Arc<Mutex<Config>>,
}

impl ConfigState {
    pub fn from_disk() -> Self {
        // On a TRANSIENT IO failure (file locked by an antivirus
        // scanner, brief perm error, etc.) the previous `unwrap_or_default()`
        // silently dropped the user's tokens. Differentiate:
        //  - "file doesn't exist" → defaults, fine
        //  - "parse error" → defaults (load() already backs up the
        //    broken file to .broken-{ts}.json)
        //  - other (IO/lock/perms) → ALSO default but back the file up
        //    AND log loudly so it's recoverable. Never silently nuke.
        let cfg = match load() {
            Ok(c) => c,
            Err(e) => {
                tracing::error!(
                    "config load failed ({e}); using defaults. \
                     Your saved tokens are preserved if the original \
                     config.json is still readable on disk."
                );
                // Best-effort backup of whatever is on disk so the user
                // can recover by hand if needed.
                if let Ok(path) = config_path() {
                    if path.exists() {
                        let ts = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map(|d| d.as_secs())
                            .unwrap_or(0);
                        let backup = path.with_file_name(format!("config.recover-{ts}.json"));
                        let _ = fs::copy(&path, &backup);
                    }
                }
                Config::default()
            }
        };
        ConfigState {
            inner: Arc::new(Mutex::new(cfg)),
        }
    }
    pub fn read(&self) -> Config {
        self.inner.lock().clone()
    }
    pub fn write<F: FnOnce(&mut Config)>(&self, f: F) -> Result<Config> {
        self.write_with_saver(f, save)
    }

    fn write_with_saver<F, S>(&self, f: F, saver: S) -> Result<Config>
    where
        F: FnOnce(&mut Config),
        S: FnOnce(&Config) -> Result<()>,
    {
        let mut guard = self.inner.lock();
        let mut next = guard.clone();
        f(&mut next);
        next.recompute_url();
        saver(&next)?;
        *guard = next.clone();
        Ok(next)
    }
}
