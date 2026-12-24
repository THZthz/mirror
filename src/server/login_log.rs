use std::collections::VecDeque;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tracing::{debug, warn};

pub const LOGIN_ATTEMPTS_FILENAME: &str = "login-attempts.json";

/// Maximum number of individual login attempt records retained on disk and returned by the API.
/// Lifetime totals in `LoginAttemptCounts` remain exact even after older records are evicted.
pub const MAX_STORED_ATTEMPTS: usize = 500;

const MAX_USER_AGENT_CHARS: usize = 160;
const SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoginAttemptOutcome {
    Succeeded,
    InvalidCredentials,
    RateLimited,
    ConcurrencyLimited,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoginAttemptRecord {
    pub timestamp_ms: u64,
    pub client_ip: String,
    pub outcome: LoginAttemptOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_agent: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoginAttemptCounts {
    pub total: u64,
    pub succeeded: u64,
    pub failed: u64,
    pub blocked: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoginAttemptSnapshot {
    pub started_at_ms: u64,
    pub counts: LoginAttemptCounts,
    pub max_retained: usize,
    /// Attempts ordered newest-first.
    pub attempts: Vec<LoginAttemptRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedLoginLog {
    version: u32,
    started_at_ms: u64,
    counts: LoginAttemptCounts,
    /// Stored chronologically (oldest first) on disk.
    attempts: VecDeque<LoginAttemptRecord>,
}

impl PersistedLoginLog {
    fn new(now_ms: u64) -> Self {
        Self {
            version: SCHEMA_VERSION,
            started_at_ms: now_ms,
            counts: LoginAttemptCounts::default(),
            attempts: VecDeque::new(),
        }
    }

    fn push(&mut self, record: LoginAttemptRecord, max_retained: usize) {
        self.counts.total = self.counts.total.saturating_add(1);
        match record.outcome {
            LoginAttemptOutcome::Succeeded => {
                self.counts.succeeded = self.counts.succeeded.saturating_add(1);
            }
            LoginAttemptOutcome::InvalidCredentials => {
                self.counts.failed = self.counts.failed.saturating_add(1);
            }
            LoginAttemptOutcome::RateLimited | LoginAttemptOutcome::ConcurrencyLimited => {
                self.counts.blocked = self.counts.blocked.saturating_add(1);
            }
        }
        self.attempts.push_back(record);
        while self.attempts.len() > max_retained {
            self.attempts.pop_front();
        }
    }

    fn to_snapshot(&self, max_retained: usize) -> LoginAttemptSnapshot {
        LoginAttemptSnapshot {
            started_at_ms: self.started_at_ms,
            counts: self.counts.clone(),
            max_retained,
            attempts: self.attempts.iter().rev().cloned().collect(),
        }
    }
}

/// Persistent audit log of all login attempts since the backing state file was initialized.
pub struct LoginAttemptStore {
    path: Option<PathBuf>,
    max_retained: usize,
    state: Mutex<PersistedLoginLog>,
    write_lock: Mutex<()>,
}

impl LoginAttemptStore {
    /// Opens an existing login attempt log at `path`, or initializes a new one if absent.
    /// Passing `None` creates an ephemeral in-memory store (used for synthetic test runs).
    pub fn open(path: Option<PathBuf>) -> Self {
        Self::open_with_limit(path, MAX_STORED_ATTEMPTS)
    }

    fn open_with_limit(path: Option<PathBuf>, max_retained: usize) -> Self {
        let max_retained = max_retained.max(1);
        let now_ms = unix_now_ms();
        let (initial_state, needs_persist) = match path.as_deref() {
            Some(file_path) => match load_from_disk(file_path, max_retained) {
                Ok(Some(mut loaded)) => {
                    while loaded.attempts.len() > max_retained {
                        loaded.attempts.pop_front();
                    }
                    debug!(
                        path = %file_path.display(),
                        total = loaded.counts.total,
                        retained = loaded.attempts.len(),
                        "loaded persisted login attempt log"
                    );
                    (loaded, false)
                }
                Ok(None) => (PersistedLoginLog::new(now_ms), true),
                Err(err) => {
                    warn!(
                        path = %file_path.display(),
                        error = %err,
                        "failed to read login attempt log; starting fresh"
                    );
                    (PersistedLoginLog::new(now_ms), true)
                }
            },
            None => (PersistedLoginLog::new(now_ms), false),
        };

        let store = Self {
            path,
            max_retained,
            state: Mutex::new(initial_state),
            write_lock: Mutex::new(()),
        };

        if needs_persist {
            store.persist_current_state();
        }
        store
    }

    pub fn record(
        &self,
        client_ip: impl Into<String>,
        outcome: LoginAttemptOutcome,
        user_agent: Option<&str>,
    ) {
        self.record_at(unix_now_ms(), client_ip.into(), outcome, user_agent);
    }

    fn record_at(
        &self,
        timestamp_ms: u64,
        client_ip: String,
        outcome: LoginAttemptOutcome,
        user_agent: Option<&str>,
    ) {
        let record = LoginAttemptRecord {
            timestamp_ms,
            client_ip,
            outcome,
            user_agent: sanitize_user_agent(user_agent),
        };
        {
            let mut guard = self.state.lock().expect("login log state lock");
            guard.push(record, self.max_retained);
        }
        self.persist_current_state();
    }

    pub fn snapshot(&self) -> LoginAttemptSnapshot {
        let guard = self.state.lock().expect("login log state lock");
        guard.to_snapshot(self.max_retained)
    }

    fn persist_current_state(&self) {
        let Some(path) = self.path.as_deref() else {
            return;
        };
        let _write_guard = self.write_lock.lock().expect("login log write lock");
        let snapshot = {
            let guard = self.state.lock().expect("login log state lock");
            guard.clone()
        };
        if let Err(err) = write_atomic_json(path, &snapshot) {
            warn!(
                path = %path.display(),
                error = %err,
                "failed to persist login attempt log"
            );
        }
    }
}

fn load_from_disk(path: &Path, max_retained: usize) -> std::io::Result<Option<PersistedLoginLog>> {
    match fs::read(path) {
        Ok(bytes) => {
            let mut parsed: PersistedLoginLog = serde_json::from_slice(&bytes).map_err(|err| {
                std::io::Error::new(std::io::ErrorKind::InvalidData, err.to_string())
            })?;
            if parsed.version != SCHEMA_VERSION {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    format!("unsupported login log version {}", parsed.version),
                ));
            }
            while parsed.attempts.len() > max_retained {
                parsed.attempts.pop_front();
            }
            Ok(Some(parsed))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

fn write_atomic_json(path: &Path, payload: &PersistedLoginLog) -> std::io::Result<()> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }

    let serialized = serde_json::to_vec(payload)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err.to_string()))?;

    let tmp_name = format!(
        ".{}.tmp.{}",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("login-attempts.json"),
        std::process::id()
    );
    let tmp_path = path.with_file_name(tmp_name);

    {
        let mut file = open_private_file(&tmp_path)?;
        file.write_all(&serialized)?;
        file.sync_all()?;
    }

    fs::rename(&tmp_path, path)?;
    Ok(())
}

#[cfg(unix)]
fn open_private_file(path: &Path) -> std::io::Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .mode(0o600)
        .open(path)
}

#[cfg(not(unix))]
fn open_private_file(path: &Path) -> std::io::Result<fs::File> {
    fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(path)
}

fn sanitize_user_agent(raw: Option<&str>) -> Option<String> {
    let raw = raw?.trim();
    if raw.is_empty() {
        return None;
    }
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_USER_AGENT_CHARS)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn unix_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn unique_temp_path(label: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(1);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir()
            .join(format!("mirror-login-log-test-{}-{}-{id}", std::process::id(), label))
            .join(LOGIN_ATTEMPTS_FILENAME)
    }

    #[test]
    fn records_all_outcomes_and_persists_across_reopen() {
        let path = unique_temp_path("persist");
        let dir = path.parent().unwrap().to_path_buf();

        let store = LoginAttemptStore::open(Some(path.clone()));
        assert!(path.exists(), "fresh store should initialize backing file");

        store.record_at(
            1_000,
            "192.168.1.10".into(),
            LoginAttemptOutcome::InvalidCredentials,
            Some("Mozilla/5.0 Chrome/135"),
        );
        store.record_at(
            2_000,
            "192.168.1.10".into(),
            LoginAttemptOutcome::RateLimited,
            Some("Mozilla/5.0 Chrome/135"),
        );
        store.record_at(
            3_000,
            "10.0.0.5".into(),
            LoginAttemptOutcome::ConcurrencyLimited,
            None,
        );
        store.record_at(
            4_000,
            "127.0.0.1".into(),
            LoginAttemptOutcome::Succeeded,
            Some("Safari/605"),
        );

        let snap = store.snapshot();
        assert_eq!(
            snap.counts,
            LoginAttemptCounts {
                total: 4,
                succeeded: 1,
                failed: 1,
                blocked: 2,
            }
        );
        assert_eq!(snap.attempts.len(), 4);
        assert_eq!(snap.attempts[0].timestamp_ms, 4_000);
        assert_eq!(snap.attempts[0].outcome, LoginAttemptOutcome::Succeeded);
        assert_eq!(snap.attempts[3].timestamp_ms, 1_000);

        let reopened = LoginAttemptStore::open(Some(path.clone()));
        let reopened_snap = reopened.snapshot();
        assert_eq!(reopened_snap.started_at_ms, snap.started_at_ms);
        assert_eq!(reopened_snap.counts, snap.counts);
        assert_eq!(reopened_snap.attempts, snap.attempts);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn enforces_retention_cap_while_preserving_lifetime_counts() {
        let store = LoginAttemptStore::open_with_limit(None, 3);
        for i in 0..5u64 {
            store.record_at(
                10_000 + i,
                format!("10.0.0.{i}"),
                if i % 2 == 0 {
                    LoginAttemptOutcome::InvalidCredentials
                } else {
                    LoginAttemptOutcome::Succeeded
                },
                None,
            );
        }

        let snap = store.snapshot();
        assert_eq!(snap.max_retained, 3);
        assert_eq!(
            snap.counts,
            LoginAttemptCounts {
                total: 5,
                succeeded: 2,
                failed: 3,
                blocked: 0,
            }
        );
        assert_eq!(snap.attempts.len(), 3);
        assert_eq!(snap.attempts[0].timestamp_ms, 10_004);
        assert_eq!(snap.attempts[1].timestamp_ms, 10_003);
        assert_eq!(snap.attempts[2].timestamp_ms, 10_002);
    }

    #[test]
    fn sanitizes_and_truncates_user_agent() {
        assert_eq!(sanitize_user_agent(None), None);
        assert_eq!(sanitize_user_agent(Some("   \r\n\t ")), None);
        assert_eq!(
            sanitize_user_agent(Some("  Chrome\x00/135\nTest  ")),
            Some("Chrome/135Test".to_owned())
        );
        let long = "A".repeat(MAX_USER_AGENT_CHARS + 50);
        assert_eq!(
            sanitize_user_agent(Some(&long)).unwrap().chars().count(),
            MAX_USER_AGENT_CHARS
        );
    }

    #[test]
    fn recovers_gracefully_from_corrupt_backing_file() {
        let path = unique_temp_path("corrupt");
        let dir = path.parent().unwrap().to_path_buf();
        fs::create_dir_all(&dir).unwrap();
        fs::write(&path, b"{not valid json").unwrap();

        let store = LoginAttemptStore::open(Some(path.clone()));
        let snap = store.snapshot();
        assert_eq!(snap.counts.total, 0);
        assert!(snap.attempts.is_empty());

        let reloaded = LoginAttemptStore::open(Some(path.clone()));
        assert_eq!(reloaded.snapshot().counts.total, 0);

        let _ = fs::remove_dir_all(dir);
    }
}
