use serde::{Deserialize, Serialize};
use thiserror::Error;

pub mod keymap;

#[cfg(target_os = "macos")]
pub mod macos;

#[derive(Debug, Error)]
pub enum InputError {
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
    ReleaseAllModifiers,
}

pub trait InputInjector: Send + Sync {
    fn inject(&self, event: InputEvent) -> Result<(), InputError>;
    fn set_display(&self, _display_id: u32) {}
}

/// Test double used in unit and browser E2E tests without requiring macOS Accessibility TCC.
#[derive(Default)]
pub struct RecordingInputSink {
    events: std::sync::Mutex<Vec<InputEvent>>,
    selected_display: std::sync::atomic::AtomicU32,
}

impl RecordingInputSink {
    pub fn snapshot(&self) -> Vec<InputEvent> {
        self.events.lock().expect("poisoned lock").clone()
    }

    pub fn selected_display(&self) -> u32 {
        self.selected_display
            .load(std::sync::atomic::Ordering::Relaxed)
    }
}

impl InputInjector for RecordingInputSink {
    fn inject(&self, event: InputEvent) -> Result<(), InputError> {
        self.events.lock().expect("poisoned lock").push(event);
        Ok(())
    }

    fn set_display(&self, display_id: u32) {
        self.selected_display
            .store(display_id, std::sync::atomic::Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
