#[cfg(target_os = "macos")]
use objc2_core_foundation::CFString;
#[cfg(target_os = "macos")]
use objc2_io_kit::{
    IOPMAssertionCreateWithName, IOPMAssertionDeclareUserActivity, IOPMAssertionID,
    IOPMAssertionRelease, IOPMUserActiveType, kIOPMAssertionLevelOn,
};
#[cfg(target_os = "macos")]
use tracing::{debug, warn};

#[cfg(target_os = "macos")]
const PREVENT_USER_IDLE_DISPLAY_SLEEP: &str = "PreventUserIdleDisplaySleep";

/// Keeps the macOS display awake for the lifetime of an active remote session.
///
/// On acquisition, declares local user activity (`IOPMAssertionDeclareUserActivity`) to wake
/// a sleeping display, then holds a `PreventUserIdleDisplaySleep` assertion until dropped.
pub struct DisplayWakeGuard {
    #[cfg(target_os = "macos")]
    keep_awake_id: Option<IOPMAssertionID>,
    #[cfg(target_os = "macos")]
    user_activity_id: Option<IOPMAssertionID>,
}

impl DisplayWakeGuard {
    pub fn acquire(reason: &str) -> Self {
        #[cfg(target_os = "macos")]
        {
            let name = CFString::from_str(reason);

            let mut activity_id: IOPMAssertionID = 0;
            let wake_rc = unsafe {
                IOPMAssertionDeclareUserActivity(
                    Some(&name),
                    IOPMUserActiveType::Local,
                    &mut activity_id,
                )
            };
            let user_activity_id = if wake_rc == 0 {
                debug!(
                    assertion_id = activity_id,
                    "declared user activity to wake display"
                );
                Some(activity_id)
            } else {
                warn!(
                    code = wake_rc,
                    "IOPMAssertionDeclareUserActivity failed; continuing"
                );
                None
            };

            let assertion_type = CFString::from_str(PREVENT_USER_IDLE_DISPLAY_SLEEP);
            let mut keep_id: IOPMAssertionID = 0;
            let keep_rc = unsafe {
                IOPMAssertionCreateWithName(
                    Some(&assertion_type),
                    kIOPMAssertionLevelOn,
                    Some(&name),
                    &mut keep_id,
                )
            };
            let keep_awake_id = if keep_rc == 0 {
                debug!(
                    assertion_id = keep_id,
                    "acquired PreventUserIdleDisplaySleep assertion"
                );
                Some(keep_id)
            } else {
                warn!(
                    code = keep_rc,
                    "IOPMAssertionCreateWithName failed; display may sleep"
                );
                None
            };

            Self {
                keep_awake_id,
                user_activity_id,
            }
        }

        #[cfg(not(target_os = "macos"))]
        {
            let _ = reason;
            Self {}
        }
    }

    pub fn is_active(&self) -> bool {
        #[cfg(target_os = "macos")]
        {
            self.keep_awake_id.is_some()
        }
        #[cfg(not(target_os = "macos"))]
        {
            false
        }
    }
}

impl Drop for DisplayWakeGuard {
    fn drop(&mut self) {
        #[cfg(target_os = "macos")]
        {
            if let Some(id) = self.keep_awake_id.take() {
                let rc = IOPMAssertionRelease(id);
                debug!(assertion_id = id, rc, "released display sleep assertion");
            }
            if let Some(id) = self.user_activity_id.take() {
                let rc = IOPMAssertionRelease(id);
                debug!(assertion_id = id, rc, "released user activity assertion");
            }
        }
    }
}
