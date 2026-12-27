use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, RwLock};

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::cursor::{CursorKind, SyntheticCursorProvider};

pub mod keymap;

#[cfg(target_os = "macos")]
pub mod macos;

#[derive(Debug, Error)]
pub enum InputError {
    #[error("macOS has not granted permission to post keyboard and mouse events")]
    PermissionDenied,
    #[error("accessibility permission denied or CGEvent failed: {0}")]
    InjectionFailed(String),
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DisplayBounds {
    pub origin_x: f64,
    pub origin_y: f64,
    pub width: f64,
    pub height: f64,
}

impl DisplayBounds {
    /// Maps normalized client coordinates `[0.0, 1.0]` to logical CoreGraphics display coordinates.
    pub fn map_normalized(&self, norm_x: f64, norm_y: f64) -> (f64, f64) {
        let x = norm_x.clamp(0.0, 1.0);
        let y = norm_y.clamp(0.0, 1.0);
        (
            self.origin_x + x * self.width,
            self.origin_y + y * self.height,
        )
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum InputEvent {
    MouseMove {
        x: f64,
        y: f64,
    },
    MouseButton {
        button: u8,
        pressed: bool,
        x: f64,
        y: f64,
    },
    MouseWheel {
        dx: f64,
        dy: f64,
    },
    Key {
        code: String,
        pressed: bool,
    },
    UnicodeText {
        text: String,
    },
    /// Release all held keys and pointer buttons, including modifiers.
    ReleaseAllModifiers,
}

pub trait InputInjector: Send + Sync {
    fn inject(&self, event: InputEvent) -> Result<(), InputError>;
    fn set_display(&self, _display_id: u32) {}
    /// Called when an active streaming session begins.
    fn on_session_start(&self) {}
    /// Called when an active streaming session ends.
    fn on_session_end(&self) {}
    /// Whether the platform permits event posting; this is not delivery confirmation.
    fn post_event_access(&self) -> Option<bool> {
        None
    }
}

#[derive(PartialEq, Eq)]
enum SessionState {
    Registered,
    Active,
    Revoked,
}

/// One registration's authority to change host state. The pipeline and async tasks
/// observe cancellation independently of the lock that orders injector operations.
pub(crate) struct SessionInput {
    pub id: u64,
    injector: Arc<dyn InputInjector>,
    state: RwLock<SessionState>,
    stop_flag: AtomicBool,
    stopped: tokio::sync::Notify,
}

impl SessionInput {
    pub fn new(id: u64, injector: Arc<dyn InputInjector>) -> Self {
        Self {
            id,
            injector,
            state: RwLock::new(SessionState::Registered),
            stop_flag: AtomicBool::new(false),
            stopped: tokio::sync::Notify::new(),
        }
    }

    pub fn is_cancelled(&self) -> bool {
        self.stop_flag.load(Ordering::Acquire)
    }

    pub async fn cancelled(&self) {
        let stopped = self.stopped.notified();
        if !self.is_cancelled() {
            stopped.await;
        }
    }

    pub fn start(&self, display_id: u32) -> bool {
        let mut state = self.state.write().expect("session input lock poisoned");
        if self.is_cancelled() || *state != SessionState::Registered {
            return false;
        }
        self.injector.set_display(display_id);
        self.injector.on_session_start();
        *state = SessionState::Active;
        true
    }

    /// Serialize injector calls and short state transitions with revocation.
    pub fn with_active<T>(&self, operation: impl FnOnce(&dyn InputInjector) -> T) -> Option<T> {
        let state = self.state.read().expect("session input lock poisoned");
        (!self.is_cancelled() && *state == SessionState::Active)
            .then(|| operation(self.injector.as_ref()))
    }

    pub fn set_display(&self, display_id: u32) {
        self.with_active(|input| input.set_display(display_id));
    }

    pub fn revoke(&self) {
        self.stop_flag.store(true, Ordering::Release);
        self.stopped.notify_waiters();
        let mut state = self.state.write().expect("session input lock poisoned");
        if std::mem::replace(&mut *state, SessionState::Revoked) == SessionState::Active {
            if let Err(err) = self.injector.inject(InputEvent::ReleaseAllModifiers) {
                tracing::warn!(session_id = self.id, error = %err, "failed to release session input");
            }
            self.injector.on_session_end();
        }
    }
}

/// Aggregate, host-local diagnostics. Never retain keystrokes, coordinates or clipboard data.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct InputStatus {
    pub post_event_access: Option<bool>,
    pub attempted: u64,
    pub injector_ok: u64,
    pub injector_errors: u64,
}

pub struct ObservedInputInjector {
    inner: Arc<dyn InputInjector>,
    attempted: AtomicU64,
    injector_ok: AtomicU64,
    injector_errors: AtomicU64,
}

impl ObservedInputInjector {
    pub fn new(inner: Arc<dyn InputInjector>) -> Self {
        Self {
            inner,
            attempted: AtomicU64::new(0),
            injector_ok: AtomicU64::new(0),
            injector_errors: AtomicU64::new(0),
        }
    }
    pub fn status(&self) -> InputStatus {
        InputStatus {
            post_event_access: self.inner.post_event_access(),
            attempted: self.attempted.load(Ordering::Relaxed),
            injector_ok: self.injector_ok.load(Ordering::Relaxed),
            injector_errors: self.injector_errors.load(Ordering::Relaxed),
        }
    }
}

impl InputInjector for ObservedInputInjector {
    fn inject(&self, event: InputEvent) -> Result<(), InputError> {
        self.attempted.fetch_add(1, Ordering::Relaxed);
        let result = self.inner.inject(event);
        if result.is_ok() {
            self.injector_ok.fetch_add(1, Ordering::Relaxed);
        } else {
            self.injector_errors.fetch_add(1, Ordering::Relaxed);
        }
        result
    }
    fn set_display(&self, display_id: u32) {
        self.inner.set_display(display_id);
    }
    fn on_session_start(&self) {
        self.inner.on_session_start();
    }
    fn on_session_end(&self) {
        self.inner.on_session_end();
    }
    fn post_event_access(&self) -> Option<bool> {
        self.inner.post_event_access()
    }
}

/// Test double used in unit and browser E2E tests without requiring macOS Accessibility TCC.
#[derive(Default)]
pub struct RecordingInputSink {
    events: std::sync::Mutex<Vec<InputEvent>>,
    cursor: Option<Arc<SyntheticCursorProvider>>,
    selected_display: std::sync::atomic::AtomicU32,
    session_starts: AtomicU64,
    session_ends: AtomicU64,
}

impl RecordingInputSink {
    pub(crate) fn with_cursor(cursor: Arc<SyntheticCursorProvider>) -> Self {
        Self {
            cursor: Some(cursor),
            ..Self::default()
        }
    }

    pub fn snapshot(&self) -> Vec<InputEvent> {
        self.events.lock().expect("poisoned lock").clone()
    }

    pub fn selected_display(&self) -> u32 {
        self.selected_display
            .load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn session_starts(&self) -> u64 {
        self.session_starts.load(Ordering::Relaxed)
    }

    pub fn session_ends(&self) -> u64 {
        self.session_ends.load(Ordering::Relaxed)
    }
}

impl InputInjector for RecordingInputSink {
    fn post_event_access(&self) -> Option<bool> {
        Some(true)
    }
    fn inject(&self, event: InputEvent) -> Result<(), InputError> {
        // The synthetic desktop has text on the left, links on the right and a hidden bottom strip.
        if let Some(cursor) = &self.cursor
            && let InputEvent::MouseMove { x, y } = &event
        {
            let kind = if *x < 0.5 {
                CursorKind::Text
            } else {
                CursorKind::Pointer
            };
            cursor.set(*y < 0.9, kind);
        }
        self.events.lock().expect("poisoned lock").push(event);
        Ok(())
    }

    fn set_display(&self, display_id: u32) {
        self.selected_display
            .store(display_id, std::sync::atomic::Ordering::Relaxed);
    }

    fn on_session_start(&self) {
        self.session_starts.fetch_add(1, Ordering::Relaxed);
    }

    fn on_session_end(&self) {
        self.session_ends.fetch_add(1, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn observed_input_reports_acceptance_and_denial_not_raw_events() {
        struct Denied;
        impl InputInjector for Denied {
            fn inject(&self, _: InputEvent) -> Result<(), InputError> {
                Err(InputError::PermissionDenied)
            }
            fn post_event_access(&self) -> Option<bool> {
                Some(false)
            }
        }
        let denied = ObservedInputInjector::new(Arc::new(Denied));
        let event = InputEvent::Key {
            code: "KeyA".into(),
            pressed: true,
        };
        assert!(matches!(
            denied.inject(event.clone()),
            Err(InputError::PermissionDenied)
        ));
        let status = denied.status();
        assert_eq!(
            (
                status.post_event_access,
                status.attempted,
                status.injector_ok,
                status.injector_errors
            ),
            (Some(false), 1, 0, 1)
        );
        let json = serde_json::to_string(&status).unwrap();
        assert!(!json.contains("KeyA"));
        let allowed = ObservedInputInjector::new(Arc::new(RecordingInputSink::default()));
        allowed.inject(event).unwrap();
        let status = allowed.status();
        assert_eq!(
            (
                status.post_event_access,
                status.attempted,
                status.injector_ok,
                status.injector_errors
            ),
            (Some(true), 1, 1, 0)
        );
    }

    #[test]
    fn normalized_coords_map_with_clamping_and_negative_origin() {
        let bounds = DisplayBounds {
            origin_x: -1920.0,
            origin_y: 0.0,
            width: 1920.0,
            height: 1080.0,
        };
        assert_eq!(bounds.map_normalized(0.5, 0.5), (-960.0, 540.0));
        assert_eq!(bounds.map_normalized(-0.2, 1.5), (-1920.0, 1080.0));
    }
}
