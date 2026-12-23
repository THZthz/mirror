use std::ffi::c_void;
use std::ptr::NonNull;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

use objc2_core_foundation::CGPoint;
use objc2_core_graphics::{
    CGDisplayBounds, CGEvent, CGEventField, CGEventFlags, CGEventSource, CGEventSourceStateID,
    CGEventTapLocation, CGEventType, CGMainDisplayID, CGMouseButton, CGPreflightPostEventAccess,
    CGScrollEventUnit,
};
use tracing::{debug, warn};

use super::keymap::{ModifierKey, ModifierState, browser_code_to_macos_keycode};
use super::{DisplayBounds, InputError, InputEvent, InputInjector};

const DOUBLE_CLICK_WINDOW: Duration = Duration::from_millis(500);
const DOUBLE_CLICK_DISTANCE_PT: f64 = 6.0;

#[link(name = "Carbon", kind = "framework")]
unsafe extern "C" {
    fn TISCopyCurrentKeyboardInputSource() -> *mut c_void;
    fn TISCopyCurrentASCIICapableKeyboardInputSource() -> *mut c_void;
    fn TISSelectInputSource(input_source: *mut c_void) -> i32;
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFEqual(cf1: *const c_void, cf2: *const c_void) -> u8;
    fn CFRelease(cf: *const c_void);
}

/// Owned `TISInputSourceRef` released automatically on drop.
struct OwnedInputSource(NonNull<c_void>);

// SAFETY: `TISInputSourceRef` is an immutable CoreFoundation reference synchronized by `Mutex`.
// Note: Carbon HIToolbox `TIS*` functions are documented as main-thread-only; calling them from
// Tokio worker threads relies on current macOS CLI behavior and should be dispatched to a main
// runloop if AppKit/HIToolbox main-queue assertions are ever enabled in this process.
unsafe impl Send for OwnedInputSource {}

impl OwnedInputSource {
    fn copy_current() -> Option<Self> {
        // SAFETY: Returns a newly retained `TISInputSourceRef` or null.
        NonNull::new(unsafe { TISCopyCurrentKeyboardInputSource() }).map(Self)
    }

    fn copy_ascii_capable() -> Option<Self> {
        // SAFETY: Returns a newly retained `TISInputSourceRef` or null.
        NonNull::new(unsafe { TISCopyCurrentASCIICapableKeyboardInputSource() }).map(Self)
    }

    fn equals(&self, other: &Self) -> bool {
        // SAFETY: Both pointers are valid non-null CFTypeRefs.
        unsafe { CFEqual(self.0.as_ptr(), other.0.as_ptr()) != 0 }
    }

    fn select(&self) -> i32 {
        // SAFETY: Pointer is a valid non-null `TISInputSourceRef`.
        unsafe { TISSelectInputSource(self.0.as_ptr()) }
    }
}

impl Drop for OwnedInputSource {
    fn drop(&mut self) {
        // SAFETY: Matches the retain from `TISCopy*`.
        unsafe { CFRelease(self.0.as_ptr()) };
    }
}

#[derive(Default)]
struct PointerState {
    last_point: (f64, f64),
    left_down: bool,
    right_down: bool,
    middle_down: bool,
    last_click_button: Option<u8>,
    last_click_at: Option<Instant>,
    last_click_point: (f64, f64),
    click_count: i64,
}

struct InjectorState {
    modifiers: ModifierState,
    pointer: PointerState,
    post_event_access: Option<(Instant, bool)>,
    active_sessions: usize,
    saved_input_source: Option<OwnedInputSource>,
}

/// CoreGraphics (`CGEvent`) input injector targeting the currently selected display.
pub struct CoreGraphicsInputInjector {
    state: Mutex<InjectorState>,
    target_display_id: AtomicU32,
}

impl Default for CoreGraphicsInputInjector {
    fn default() -> Self {
        Self::new()
    }
}

impl CoreGraphicsInputInjector {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(InjectorState {
                modifiers: ModifierState::default(),
                pointer: PointerState::default(),
                post_event_access: None,
                active_sessions: 0,
                saved_input_source: None,
            }),
            target_display_id: AtomicU32::new(CGMainDisplayID()),
        }
    }

    fn target_display_bounds(&self) -> DisplayBounds {
        let id = self.target_display_id.load(Ordering::Relaxed);
        let display_id = if id != 0 { id } else { CGMainDisplayID() };
        let rect = CGDisplayBounds(display_id);
        let rect = if rect.size.width > 0.0 && rect.size.height > 0.0 {
            rect
        } else {
            CGDisplayBounds(CGMainDisplayID())
        };
        DisplayBounds {
            origin_x: rect.origin.x,
            origin_y: rect.origin.y,
            width: rect.size.width,
            height: rect.size.height,
        }
    }

    fn cg_modifier_flags(modifiers: &ModifierState) -> CGEventFlags {
        let mut flags = CGEventFlags::empty();
        if modifiers.shift() {
            flags |= CGEventFlags::MaskShift;
        }
        if modifiers.control() {
            flags |= CGEventFlags::MaskControl;
        }
        if modifiers.alt() {
            flags |= CGEventFlags::MaskAlternate;
        }
        if modifiers.meta() {
            flags |= CGEventFlags::MaskCommand;
        }
        flags
    }

    fn event_source() -> Option<objc2_core_foundation::CFRetained<CGEventSource>> {
        CGEventSource::new(CGEventSourceStateID::HIDSystemState)
    }

    fn post_mouse_event(
        event_type: CGEventType,
        point: (f64, f64),
        button: CGMouseButton,
        flags: CGEventFlags,
        click_state: Option<i64>,
    ) -> Result<(), InputError> {
        let source = Self::event_source();
        let event = CGEvent::new_mouse_event(
            source.as_deref(),
            event_type,
            CGPoint::new(point.0, point.1),
            button,
        )
        .ok_or_else(|| {
            InputError::InjectionFailed("CGEventCreateMouseEvent returned null".into())
        })?;
        CGEvent::set_flags(Some(&event), flags);
        if let Some(clicks) = click_state {
            CGEvent::set_integer_value_field(
                Some(&event),
                CGEventField::MouseEventClickState,
                clicks,
            );
        }
        CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
        Ok(())
    }

    fn post_key_event(keycode: u16, pressed: bool, flags: CGEventFlags) -> Result<(), InputError> {
        let source = Self::event_source();
        let event =
            CGEvent::new_keyboard_event(source.as_deref(), keycode, pressed).ok_or_else(|| {
                InputError::InjectionFailed("CGEventCreateKeyboardEvent returned null".into())
            })?;
        CGEvent::set_flags(Some(&event), flags);
        CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
        Ok(())
    }
}

impl InputInjector for CoreGraphicsInputInjector {
    fn post_event_access(&self) -> Option<bool> {
        Some(CGPreflightPostEventAccess())
    }
    fn set_display(&self, display_id: u32) {
        let target = if display_id != 0 {
            display_id
        } else {
            CGMainDisplayID()
        };
        self.target_display_id.store(target, Ordering::Relaxed);
    }

    fn on_session_start(&self) {
        let mut state = self.state.lock().expect("input state lock poisoned");
        state.active_sessions = state.active_sessions.saturating_add(1);
        let (Some(current), Some(ascii)) = (
            OwnedInputSource::copy_current(),
            OwnedInputSource::copy_ascii_capable(),
        ) else {
            debug!("unable to query macOS keyboard input sources on session start");
            return;
        };
        if current.equals(&ascii) {
            return;
        }
        let status = ascii.select();
        if status == 0 {
            if state.saved_input_source.is_none() {
                state.saved_input_source = Some(current);
            }
            debug!("switched macOS input source to ASCII-capable layout for client IME session");
        } else {
            warn!(status, "failed to switch macOS input source to ASCII-capable layout");
        }
    }

    fn on_session_end(&self) {
        let mut state = self.state.lock().expect("input state lock poisoned");
        state.active_sessions = state.active_sessions.saturating_sub(1);
        if state.active_sessions > 0 {
            return;
        }
        if let Some(previous) = state.saved_input_source.take() {
            let status = previous.select();
            if status == 0 {
                debug!("restored previous macOS input source on session end");
            } else {
                warn!(status, "failed to restore previous macOS input source on session end");
            }
        }
    }

    fn inject(&self, event: InputEvent) -> Result<(), InputError> {
        let mut state = self.state.lock().expect("input state lock poisoned");
        // Preflight at a bounded cadence: CGEventPost returns void even when TCC denies it.
        let now = Instant::now();
        if state
            .post_event_access
            .is_none_or(|(checked, _)| now.duration_since(checked) >= Duration::from_secs(1))
        {
            let allowed = CGPreflightPostEventAccess();
            if !allowed && state.post_event_access.is_none_or(|(_, previous)| previous) {
                warn!(
                    "macOS denied Mirror permission to post input events; check Accessibility settings"
                );
            }
            state.post_event_access = Some((now, allowed));
        }
        if state.post_event_access.is_some_and(|(_, allowed)| !allowed) {
            if matches!(event, InputEvent::ReleaseAllModifiers) {
                state.modifiers = ModifierState::default();
                state.pointer = PointerState::default();
            }
            return Err(InputError::PermissionDenied);
        }
        let bounds = self.target_display_bounds();

        match event {
            InputEvent::MouseMove { x, y } => {
                let pt = bounds.map_normalized(x, y);
                state.pointer.last_point = pt;
                let (event_type, button) = if state.pointer.left_down {
                    (CGEventType::LeftMouseDragged, CGMouseButton::Left)
                } else if state.pointer.right_down {
                    (CGEventType::RightMouseDragged, CGMouseButton::Right)
                } else if state.pointer.middle_down {
                    (CGEventType::OtherMouseDragged, CGMouseButton::Center)
                } else {
                    (CGEventType::MouseMoved, CGMouseButton::Left)
                };
                let flags = Self::cg_modifier_flags(&state.modifiers);
                Self::post_mouse_event(event_type, pt, button, flags, None)
            }
            InputEvent::MouseButton {
                button,
                pressed,
                x,
                y,
            } => {
                let pt = bounds.map_normalized(x, y);
                state.pointer.last_point = pt;

                let (event_type, cg_button) = match button {
                    0 => {
                        state.pointer.left_down = pressed;
                        (
                            if pressed {
                                CGEventType::LeftMouseDown
                            } else {
                                CGEventType::LeftMouseUp
                            },
                            CGMouseButton::Left,
                        )
                    }
                    2 => {
                        state.pointer.right_down = pressed;
                        (
                            if pressed {
                                CGEventType::RightMouseDown
                            } else {
                                CGEventType::RightMouseUp
                            },
                            CGMouseButton::Right,
                        )
                    }
                    _ => {
                        state.pointer.middle_down = pressed;
                        (
                            if pressed {
                                CGEventType::OtherMouseDown
                            } else {
                                CGEventType::OtherMouseUp
                            },
                            CGMouseButton::Center,
                        )
                    }
                };

                if pressed {
                    let now = Instant::now();
                    let same_spot = (pt.0 - state.pointer.last_click_point.0)
                        .hypot(pt.1 - state.pointer.last_click_point.1)
                        <= DOUBLE_CLICK_DISTANCE_PT;
                    let within_time = state
                        .pointer
                        .last_click_at
                        .is_some_and(|t| now.duration_since(t) <= DOUBLE_CLICK_WINDOW);

                    if state.pointer.last_click_button == Some(button) && same_spot && within_time {
                        state.pointer.click_count = (state.pointer.click_count + 1).min(3);
                    } else {
                        state.pointer.click_count = 1;
                    }
                    state.pointer.last_click_button = Some(button);
                    state.pointer.last_click_at = Some(now);
                    state.pointer.last_click_point = pt;
                }

                let click_state = Some(state.pointer.click_count.max(1));
                let flags = Self::cg_modifier_flags(&state.modifiers);
                Self::post_mouse_event(event_type, pt, cg_button, flags, click_state)
            }
            InputEvent::MouseWheel { dx, dy } => {
                // Browser wheel deltaY is positive when scrolling down; macOS CGEvent pixel scroll
                // uses negative values to scroll content down (matching natural trackpad/wheel direction).
                let wheel_y = (-dy).round().clamp(i32::MIN as f64, i32::MAX as f64) as i32;
                let wheel_x = (-dx).round().clamp(i32::MIN as f64, i32::MAX as f64) as i32;
                let source = Self::event_source();
                let event = CGEvent::new_scroll_wheel_event2(
                    source.as_deref(),
                    CGScrollEventUnit::Pixel,
                    2,
                    wheel_y,
                    wheel_x,
                    0,
                )
                .ok_or_else(|| {
                    InputError::InjectionFailed(
                        "CGEventCreateScrollWheelEvent2 returned null".into(),
                    )
                })?;
                CGEvent::set_flags(Some(&event), Self::cg_modifier_flags(&state.modifiers));
                CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
                Ok(())
            }
            InputEvent::Key { code, pressed } => {
                let Some(keycode) = browser_code_to_macos_keycode(&code) else {
                    debug!(code = %code, "ignoring unmapped browser key code");
                    return Ok(());
                };
                if let Some(mod_key) = ModifierKey::from_browser_code(&code) {
                    state.modifiers.update(mod_key, pressed);
                }
                let flags = Self::cg_modifier_flags(&state.modifiers);
                Self::post_key_event(keycode, pressed, flags)
            }
            InputEvent::UnicodeText { text } => {
                if text.is_empty() {
                    return Ok(());
                }
                let chunks = chunk_utf16_preserving_surrogates(&text, 20);
                if chunks.len() > 1 {
                    debug!(
                        chunks = chunks.len(),
                        chars = text.chars().count(),
                        "chunking UnicodeText input across multiple CGEvent posts"
                    );
                }
                let source = Self::event_source();
                for chunk in chunks {
                    let down = CGEvent::new_keyboard_event(source.as_deref(), 0, true).ok_or_else(
                        || {
                            InputError::InjectionFailed(
                                "CGEventCreateKeyboardEvent for UnicodeText failed".into(),
                            )
                        },
                    )?;
                    CGEvent::set_flags(Some(&down), CGEventFlags::empty());
                    unsafe {
                        CGEvent::keyboard_set_unicode_string(
                            Some(&down),
                            chunk.len() as _,
                            chunk.as_ptr(),
                        );
                    }
                    CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&down));

                    let up = CGEvent::new_keyboard_event(source.as_deref(), 0, false).ok_or_else(
                        || {
                            InputError::InjectionFailed(
                                "CGEventCreateKeyboardEvent up for UnicodeText failed".into(),
                            )
                        },
                    )?;
                    CGEvent::set_flags(Some(&up), CGEventFlags::empty());
                    CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&up));
                }
                Ok(())
            }
            InputEvent::ReleaseAllModifiers => {
                let released = state.modifiers.release_all();
                let flags = Self::cg_modifier_flags(&state.modifiers);
                for key in released {
                    let _ = Self::post_key_event(key.macos_keycode(), false, flags);
                }
                let pt = state.pointer.last_point;
                if state.pointer.left_down {
                    state.pointer.left_down = false;
                    let _ = Self::post_mouse_event(
                        CGEventType::LeftMouseUp,
                        pt,
                        CGMouseButton::Left,
                        flags,
                        Some(1),
                    );
                }
                if state.pointer.right_down {
                    state.pointer.right_down = false;
                    let _ = Self::post_mouse_event(
                        CGEventType::RightMouseUp,
                        pt,
                        CGMouseButton::Right,
                        flags,
                        Some(1),
                    );
                }
                if state.pointer.middle_down {
                    state.pointer.middle_down = false;
                    let _ = Self::post_mouse_event(
                        CGEventType::OtherMouseUp,
                        pt,
                        CGMouseButton::Center,
                        flags,
                        Some(1),
                    );
                }
                Ok(())
            }
        }
    }
}

/// Splits UTF-8 text into UTF-16 code-unit chunks of at most `max_units` without ever
/// splitting a surrogate pair across chunk boundaries.
fn chunk_utf16_preserving_surrogates(text: &str, max_units: usize) -> Vec<Vec<u16>> {
    let limit = max_units.max(2);
    let mut chunks = Vec::new();
    let mut current = Vec::new();
    let mut unit_buf = [0u16; 2];

    for ch in text.chars() {
        let encoded = ch.encode_utf16(&mut unit_buf);
        if !current.is_empty() && current.len() + encoded.len() > limit {
            chunks.push(current);
            current = Vec::new();
        }
        current.extend_from_slice(encoded);
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf16_chunking_never_splits_surrogate_pairs() {
        let prefix = "a".repeat(19);
        let text = format!("{prefix}😀b");
        let chunks = chunk_utf16_preserving_surrogates(&text, 20);
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[0].len(), 19);
        assert_eq!(chunks[1].len(), 3);
        let roundtrip: Vec<u16> = chunks.into_iter().flatten().collect();
        assert_eq!(String::from_utf16(&roundtrip).unwrap(), text);
    }
}
