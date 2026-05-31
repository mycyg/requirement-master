use std::collections::HashSet;

use once_cell::sync::Lazy;
use parking_lot::Mutex;

use crate::error::{Error, Result};

static ACTIVE_REQUIREMENT_OPS: Lazy<Mutex<HashSet<String>>> =
    Lazy::new(|| Mutex::new(HashSet::new()));
static ACTIVE_PROJECT_DRIVE_OPS: Lazy<Mutex<HashSet<String>>> =
    Lazy::new(|| Mutex::new(HashSet::new()));

pub(crate) struct RequirementOpGuard {
    req_id: String,
}

impl RequirementOpGuard {
    pub(crate) fn acquire(req_id: &str, message: &str) -> Result<Self> {
        if !ACTIVE_REQUIREMENT_OPS.lock().insert(req_id.to_string()) {
            return Err(Error::Other(message.into()));
        }
        Ok(Self {
            req_id: req_id.to_string(),
        })
    }
}

impl Drop for RequirementOpGuard {
    fn drop(&mut self) {
        ACTIVE_REQUIREMENT_OPS.lock().remove(&self.req_id);
    }
}

pub(crate) struct ProjectDriveOpGuard {
    project_id: String,
}

impl ProjectDriveOpGuard {
    pub(crate) fn acquire(project_id: &str, message: &str) -> Result<Self> {
        if !ACTIVE_PROJECT_DRIVE_OPS
            .lock()
            .insert(project_id.to_string())
        {
            return Err(Error::Other(message.into()));
        }
        Ok(Self {
            project_id: project_id.to_string(),
        })
    }
}

impl Drop for ProjectDriveOpGuard {
    fn drop(&mut self) {
        ACTIVE_PROJECT_DRIVE_OPS.lock().remove(&self.project_id);
    }
}

#[cfg(test)]
mod tests {
    use super::{ProjectDriveOpGuard, RequirementOpGuard};

    #[test]
    fn requirement_guard_serializes_same_requirement() {
        let first = RequirementOpGuard::acquire("req-lock-test", "busy").unwrap();
        assert!(RequirementOpGuard::acquire("req-lock-test", "busy").is_err());
        drop(first);
        assert!(RequirementOpGuard::acquire("req-lock-test", "busy").is_ok());
    }

    #[test]
    fn project_drive_guard_serializes_per_project() {
        let _first = ProjectDriveOpGuard::acquire("guard-test-project", "busy").unwrap();
        let second = ProjectDriveOpGuard::acquire("guard-test-project", "busy");
        assert!(second.is_err());
        let _other = ProjectDriveOpGuard::acquire("guard-test-other-project", "busy").unwrap();
    }

    #[test]
    fn project_drive_guard_releases_on_drop() {
        {
            let _first = ProjectDriveOpGuard::acquire("guard-test-release", "busy").unwrap();
        }
        let second = ProjectDriveOpGuard::acquire("guard-test-release", "busy");
        assert!(second.is_ok());
    }

    #[test]
    fn project_drive_guard_serializes_upload_sync_download_family() {
        let first = ProjectDriveOpGuard::acquire("project-lock-test", "busy").unwrap();
        assert!(ProjectDriveOpGuard::acquire("project-lock-test", "busy").is_err());
        assert!(ProjectDriveOpGuard::acquire("other-project-lock-test", "busy").is_ok());
        drop(first);
        assert!(ProjectDriveOpGuard::acquire("project-lock-test", "busy").is_ok());
    }
}
