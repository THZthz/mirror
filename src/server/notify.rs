use tracing::debug;

/// Dispatches a non-blocking host security notification for login or session activity.
///
/// Uses `osascript` with `argv` parameter passing on macOS to avoid AppleScript string escaping
/// pitfalls, and silently ignores delivery errors so notifications never block authentication.
pub fn notify_security_event(title: &str, message: &str) {
    #[cfg(target_os = "macos")]
    {
        let title = title.to_owned();
        let message = message.to_owned();
        tokio::spawn(async move {
            let script =
                "on run argv\ndisplay notification (item 1 of argv) with title (item 2 of argv)\nend run";
            match tokio::process::Command::new("osascript")
                .arg("-e")
                .arg(script)
                .arg("--")
                .arg(&message)
                .arg(&title)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .await
            {
                Ok(status) if status.success() => {
                    debug!(%title, "delivered macOS security notification");
                }
                Ok(status) => {
                    debug!(%title, code = ?status.code(), "osascript notification exited non-zero");
                }
                Err(err) => {
                    debug!(%title, error = %err, "failed to spawn osascript notification");
                }
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        debug!(%title, %message, "security notification (non-macOS no-op)");
    }
}
