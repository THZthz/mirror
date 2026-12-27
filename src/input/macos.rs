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

fn cg_modifier_flags(modifiers: &ModifierState) -> CGEventFlags {
    // IOLLEvent.h device masks identify each side independently of the aggregate flags.
    let mut flags = CGEventFlags::empty();
    for (held, aggregate, device) in [
        (modifiers.shift_left, CGEventFlags::MaskShift, 0x0000_0002),
        (modifiers.shift_right, CGEventFlags::MaskShift, 0x0000_0004),
        (
            modifiers.control_left,
            CGEventFlags::MaskControl,
            0x0000_0001,
        ),
        (
            modifiers.control_right,
            CGEventFlags::MaskControl,
            0x0000_2000,
        ),
        (modifiers.alt_left, CGEventFlags::MaskAlternate, 0x0000_0020),
        (
            modifiers.alt_right,
            CGEventFlags::MaskAlternate,
            0x0000_0040,
        ),
        (modifiers.meta_left, CGEventFlags::MaskCommand, 0x0000_0008),
        (modifiers.meta_right, CGEventFlags::MaskCommand, 0x0000_0010),
    ] {
        if held {
            flags |= aggregate | CGEventFlags::from_bits_retain(device);
        }
    }
    flags
}

fn key_classification_flags(code: &str) -> CGEventFlags {
    match code {
        "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown" => {
            CGEventFlags::MaskNumericPad | CGEventFlags::MaskSecondaryFn
        }
        "F1" | "F2" | "F3" | "F4" | "F5" | "F6" | "F7" | "F8" | "F9" | "F10" | "F11" | "F12"
        | "F13" | "F14" | "F15" | "F16" | "F17" | "F18" | "F19" | "F20" | "Home" | "End"
        | "PageUp" | "PageDown" | "Delete" | "Help" | "Insert" => CGEventFlags::MaskSecondaryFn,
        "Numpad0" | "Numpad1" | "Numpad2" | "Numpad3" | "Numpad4" | "Numpad5" | "Numpad6"
        | "Numpad7" | "Numpad8" | "Numpad9" | "NumpadDecimal" | "NumpadAdd" | "NumpadSubtract"
        | "NumpadMultiply" | "NumpadDivide" | "NumpadEnter" | "NumpadEqual" | "NumpadComma"
        | "NumLock" => CGEventFlags::MaskNumericPad,
        _ => CGEventFlags::empty(),
    }
}

#[derive(Clone, Copy, Default)]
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

impl PointerState {
    fn any_down(&self) -> bool {
        self.left_down || self.right_down || self.middle_down
    }
}

struct PressedKey {
    keycode: u16,
    classification: CGEventFlags,
}

#[derive(Default)]
struct InjectorState {
    modifiers: ModifierState,
    pressed_keys: Vec<PressedKey>,
    pointer: PointerState,
    post_event_access: Option<(Instant, bool)>,
    needs_release: bool,
    active_sessions: usize,
    saved_input_source: Option<OwnedInputSource>,
    selected_ascii_source: Option<OwnedInputSource>,
}

impl InjectorState {
    fn record_access(&mut self, now: Instant, allowed: bool) {
        if !allowed {
            if self.post_event_access.is_none_or(|(_, previous)| previous) {
                warn!(
                    "macOS denied Mirror permission to post input events; check Accessibility settings"
                );
            }
            self.needs_release = !self.pressed_keys.is_empty()
                || self.pointer.any_down()
                || self.modifiers != ModifierState::default();
        }
        self.post_event_access = Some((now, allowed));
    }

    fn prepare_input(
        &mut self,
        release: impl FnOnce(&mut Self) -> Result<(), InputError>,
    ) -> Result<(), InputError> {
        if self.post_event_access.is_some_and(|(_, allowed)| !allowed) {
            return Err(InputError::PermissionDenied);
        }
        if self.needs_release {
            release(self)?;
        }
        Ok(())
    }

    fn key_event(
        &mut self,
        code: &str,
        pressed: bool,
        post: impl FnOnce(u16, bool, CGEventFlags) -> Result<(), InputError>,
    ) -> Result<(), InputError> {
        let Some(keycode) = browser_code_to_macos_keycode(code) else {
            debug!(code, "ignoring unmapped browser key code");
            return Ok(());
        };
        if let Some(key) = ModifierKey::from_browser_code(code) {
            let mut next = self.modifiers.clone();
            next.update(key, pressed);
            if !pressed && next == self.modifiers {
                return Ok(());
            }
            post(keycode, pressed, cg_modifier_flags(&next))?;
            self.modifiers = next;
        } else {
            let held = self
                .pressed_keys
                .iter()
                .position(|key| key.keycode == keycode);
            if !pressed && held.is_none() {
                return Ok(());
            }
            let classification = key_classification_flags(code);
            post(
                keycode,
                pressed,
                cg_modifier_flags(&self.modifiers) | classification,
            )?;
            // Repeats and aliases share a single pending keyup per virtual key.
            match (pressed, held) {
                (true, None) => self.pressed_keys.push(PressedKey {
                    keycode,
                    classification,
                }),
                (false, Some(index)) => {
                    self.pressed_keys.remove(index);
                }
                _ => {}
            }
        }
        Ok(())
    }

    fn release_all(
        &mut self,
        mut post_key: impl FnMut(u16, bool, CGEventFlags) -> Result<(), InputError>,
        mut post_mouse: impl FnMut(
            CGEventType,
            (f64, f64),
            CGMouseButton,
            CGEventFlags,
            Option<i64>,
        ) -> Result<(), InputError>,
    ) -> Result<(), InputError> {
        let mut result = Ok(());
        let mut record = |attempt: Result<(), InputError>| {
            if let Err(err) = attempt {
                warn!(error = %err, "failed to post input release");
                if result.is_ok() {
                    result = Err(err);
                }
                return false;
            }
            true
        };
        let flags = cg_modifier_flags(&self.modifiers);
        for index in (0..self.pressed_keys.len()).rev() {
            let key = &self.pressed_keys[index];
            if record(post_key(key.keycode, false, flags | key.classification)) {
                self.pressed_keys.remove(index);
            }
        }
        let pointer = &mut self.pointer;
        for (held, event_type, button) in [
            (
                &mut pointer.left_down,
                CGEventType::LeftMouseUp,
                CGMouseButton::Left,
            ),
            (
                &mut pointer.right_down,
                CGEventType::RightMouseUp,
                CGMouseButton::Right,
            ),
            (
                &mut pointer.middle_down,
                CGEventType::OtherMouseUp,
                CGMouseButton::Center,
            ),
        ] {
            if *held
                && record(post_mouse(
                    event_type,
                    pointer.last_point,
                    button,
                    flags,
                    Some(1),
                ))
            {
                *held = false;
            }
        }
        if !pointer.any_down() {
            *pointer = PointerState::default();
        }
        // Visit each side once. Failed releases still contribute flags to later events.
        let mut pending = self.modifiers.clone();
        while let Some(key) = pending.release_next() {
            let mut next = self.modifiers.clone();
            next.update(key, false);
            if record(post_key(
                key.macos_keycode(),
                false,
                cg_modifier_flags(&next),
            )) {
                self.modifiers = next;
            }
        }
        self.needs_release = result.is_err();
        result
    }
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
            state: Mutex::new(InjectorState::default()),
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
        let mut state = self.state.lock().expect("input state lock poisoned");
        let allowed = CGPreflightPostEventAccess();
        state.record_access(Instant::now(), allowed);
        Some(allowed)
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
        if state.active_sessions > 1 {
            return;
        }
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
            state.saved_input_source = Some(current);
            state.selected_ascii_source = Some(ascii);
            debug!("switched macOS input source to ASCII-capable layout for client IME session");
        } else {
            warn!(
                status,
                "failed to switch macOS input source to ASCII-capable layout"
            );
        }
    }

    fn on_session_end(&self) {
        let mut state = self.state.lock().expect("input state lock poisoned");
        state.active_sessions = state.active_sessions.saturating_sub(1);
        if state.active_sessions > 0 {
            return;
        }
        if let (Some(previous), Some(selected)) = (
            state.saved_input_source.take(),
            state.selected_ascii_source.take(),
        ) && OwnedInputSource::copy_current().is_some_and(|current| current.equals(&selected))
        {
            let status = previous.select();
            if status == 0 {
                debug!("restored previous macOS input source on session end");
            } else {
                warn!(
                    status,
                    "failed to restore previous macOS input source on session end"
                );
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
            state.record_access(now, CGPreflightPostEventAccess());
        }
        state.prepare_input(|state| {
            state.release_all(Self::post_key_event, Self::post_mouse_event)
        })?;

        match event {
            InputEvent::MouseMove { x, y } => {
                let pt = self.target_display_bounds().map_normalized(x, y);
                let (event_type, button) = if state.pointer.left_down {
                    (CGEventType::LeftMouseDragged, CGMouseButton::Left)
                } else if state.pointer.right_down {
                    (CGEventType::RightMouseDragged, CGMouseButton::Right)
                } else if state.pointer.middle_down {
                    (CGEventType::OtherMouseDragged, CGMouseButton::Center)
                } else {
                    (CGEventType::MouseMoved, CGMouseButton::Left)
                };
                let flags = cg_modifier_flags(&state.modifiers);
                Self::post_mouse_event(event_type, pt, button, flags, None)?;
                state.pointer.last_point = pt;
                Ok(())
            }
            InputEvent::MouseButton {
                button,
                pressed,
                x,
                y,
            } => {
                let pt = self.target_display_bounds().map_normalized(x, y);
                let mut pointer = state.pointer;
                pointer.last_point = pt;

                let (event_type, cg_button) = match button {
                    0 => {
                        pointer.left_down = pressed;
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
                        pointer.right_down = pressed;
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
                        pointer.middle_down = pressed;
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
                    let same_spot = (pt.0 - pointer.last_click_point.0)
                        .hypot(pt.1 - pointer.last_click_point.1)
                        <= DOUBLE_CLICK_DISTANCE_PT;
                    let within_time = pointer
                        .last_click_at
                        .is_some_and(|t| now.duration_since(t) <= DOUBLE_CLICK_WINDOW);

                    if pointer.last_click_button == Some(button) && same_spot && within_time {
                        pointer.click_count = (pointer.click_count + 1).min(3);
                    } else {
                        pointer.click_count = 1;
                    }
                    pointer.last_click_button = Some(button);
                    pointer.last_click_at = Some(now);
                    pointer.last_click_point = pt;
                }

                let click_state = Some(pointer.click_count.max(1));
                let flags = cg_modifier_flags(&state.modifiers);
                Self::post_mouse_event(event_type, pt, cg_button, flags, click_state)?;
                state.pointer = pointer;
                Ok(())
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
                CGEvent::set_flags(Some(&event), cg_modifier_flags(&state.modifiers));
                CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
                Ok(())
            }
            InputEvent::Key { code, pressed } => {
                state.key_event(&code, pressed, Self::post_key_event)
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

                    let up = CGEvent::new_keyboard_event(source.as_deref(), 0, false).ok_or_else(
                        || {
                            InputError::InjectionFailed(
                                "CGEventCreateKeyboardEvent up for UnicodeText failed".into(),
                            )
                        },
                    )?;
                    CGEvent::set_flags(Some(&up), CGEventFlags::empty());
                    CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&down));
                    CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&up));
                }
                Ok(())
            }
            InputEvent::ReleaseAllModifiers => {
                state.release_all(Self::post_key_event, Self::post_mouse_event)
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
    fn modifier_flags_include_each_device_bit_and_its_aggregate() {
        use ModifierKey::*;
        for (left, right, aggregate, left_bit, right_bit) in [
            (ShiftLeft, ShiftRight, 0x0002_0000, 0x0002, 0x0004),
            (ControlLeft, ControlRight, 0x0004_0000, 0x0001, 0x2000),
            (AltLeft, AltRight, 0x0008_0000, 0x0020, 0x0040),
            (MetaLeft, MetaRight, 0x0010_0000, 0x0008, 0x0010),
        ] {
            let mut state = ModifierState::default();
            for (key, pressed, expected) in [
                (left, true, aggregate | left_bit),
                (right, true, aggregate | left_bit | right_bit),
                (left, false, aggregate | right_bit),
                (right, false, 0),
            ] {
                state.update(key, pressed);
                assert_eq!(cg_modifier_flags(&state).bits(), expected, "{key:?}");
            }
        }
    }

    #[test]
    fn key_classification_matches_quartz_key_groups() {
        let check = |code: &str, expected| {
            assert!(browser_code_to_macos_keycode(code).is_some(), "{code}");
            assert_eq!(key_classification_flags(code).bits(), expected, "{code}");
        };
        for code in ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"] {
            check(code, 0x00a0_0000);
        }
        for n in 1..=20 {
            check(&format!("F{n}"), 0x0080_0000);
        }
        for code in [
            "Home", "End", "PageUp", "PageDown", "Delete", "Help", "Insert",
        ] {
            check(code, 0x0080_0000);
        }
        for n in 0..=9 {
            check(&format!("Numpad{n}"), 0x0020_0000);
        }
        for code in [
            "NumpadDecimal",
            "NumpadAdd",
            "NumpadSubtract",
            "NumpadMultiply",
            "NumpadDivide",
            "NumpadEnter",
            "NumpadEqual",
            "NumpadComma",
            "NumLock",
        ] {
            check(code, 0x0020_0000);
        }
        for code in [
            "KeyF",
            "Enter",
            "Backspace",
            "Digit1",
            "ContextMenu",
            "OSLeft",
        ] {
            check(code, 0);
        }
        for code in ["F0", "F21", "F01", "Numpad10", "NumpadUnknown", "Arrow"] {
            assert!(key_classification_flags(code).is_empty(), "{code}");
        }
    }

    #[test]
    fn keydown_and_keyup_combine_classification_with_current_modifiers() {
        let mut state = InjectorState::default();
        for (code, pressed, expected) in [
            ("OSRight", true, 0x0010_0010),
            ("ArrowLeft", true, 0x00b0_0010),
            ("AltLeft", true, 0x0018_0030),
            ("ArrowLeft", false, 0x00b8_0030),
            ("MetaRight", false, 0x0008_0020),
            ("AltLeft", false, 0),
        ] {
            state
                .key_event(code, pressed, |key, down, flags| {
                    assert_eq!(Some(key), browser_code_to_macos_keycode(code));
                    assert_eq!(down, pressed);
                    assert_eq!(flags.bits(), expected, "{code}");
                    Ok(())
                })
                .unwrap();
        }
        assert!(state.pressed_keys.is_empty());
        assert_eq!(state.modifiers, ModifierState::default());
    }

    #[test]
    fn unsuccessful_posts_leave_held_keys_unchanged() {
        let mut state = InjectorState::default();
        for code in ["ControlRight", "NumpadComma"] {
            assert!(
                state
                    .key_event(code, true, |_, _, _| Err(InputError::PermissionDenied))
                    .is_err()
            );
        }
        assert!(!state.modifiers.control());
        assert!(state.pressed_keys.is_empty());
        for code in ["ControlRight", "NumpadComma"] {
            state.key_event(code, true, |_, _, _| Ok(())).unwrap();
            assert!(
                state
                    .key_event(code, false, |_, _, _| Err(InputError::PermissionDenied))
                    .is_err()
            );
        }
        assert!(state.modifiers.control_right);
        assert_eq!(state.pressed_keys.len(), 1);
    }

    #[test]
    fn release_all_retries_only_failed_keys_buttons_and_modifiers() {
        let mut state = InjectorState::default();
        for code in [
            "ShiftLeft",
            "ShiftRight",
            "MetaLeft",
            "KeyA",
            "Insert",
            "Help",
            "ArrowUp",
            "KeyA",
        ] {
            state.key_event(code, true, |_, _, _| Ok(())).unwrap();
        }
        state.key_event("Help", false, |_, _, _| Ok(())).unwrap();
        state.pointer = PointerState {
            last_point: (25.0, 45.0),
            left_down: true,
            right_down: true,
            middle_down: true,
            ..PointerState::default()
        };
        let releases = std::cell::RefCell::new(Vec::new());
        let result = state.release_all(
            |key, pressed, flags| {
                assert!(!pressed);
                releases.borrow_mut().push((Some(key), None, flags.bits()));
                if matches!(key, 0x00 | 0x38) {
                    Err(InputError::InjectionFailed("keyboard".into()))
                } else {
                    Ok(())
                }
            },
            |kind, point, button, flags, clicks| {
                assert_eq!(point, (25.0, 45.0));
                assert_eq!(clicks, Some(1));
                releases
                    .borrow_mut()
                    .push((None, Some((kind, button)), flags.bits()));
                if button == CGMouseButton::Right {
                    Err(InputError::InjectionFailed("mouse".into()))
                } else {
                    Ok(())
                }
            },
        );
        assert!(result.is_err());
        let held = 0x0012_000e;
        assert_eq!(
            releases.into_inner(),
            [
                (Some(0x7e), None, held | 0x00a0_0000),
                (Some(0x00), None, held),
                (
                    None,
                    Some((CGEventType::LeftMouseUp, CGMouseButton::Left)),
                    held
                ),
                (
                    None,
                    Some((CGEventType::RightMouseUp, CGMouseButton::Right)),
                    held
                ),
                (
                    None,
                    Some((CGEventType::OtherMouseUp, CGMouseButton::Center)),
                    held
                ),
                (Some(0x38), None, 0x0012_000c),
                (Some(0x3c), None, 0x0012_000a),
                (Some(0x37), None, 0x0002_0002),
            ]
        );
        assert!(state.needs_release);
        let mut keys = Vec::new();
        let mut buttons = Vec::new();
        state
            .release_all(
                |key, pressed, flags| {
                    assert!(!pressed);
                    keys.push((key, flags.bits()));
                    Ok(())
                },
                |_, point, button, flags, _| {
                    assert_eq!(point, (25.0, 45.0));
                    buttons.push((button, flags.bits()));
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(keys, [(0x00, 0x0002_0002), (0x38, 0)]);
        assert_eq!(buttons, [(CGMouseButton::Right, 0x0002_0002)]);
        assert!(!state.needs_release);
        state
            .release_all(|_, _, _| unreachable!(), |_, _, _, _, _| unreachable!())
            .unwrap();
    }

    #[test]
    fn permission_recovery_drains_held_input_before_another_keydown() {
        let mut state = InjectorState::default();
        for code in ["MetaLeft", "KeyA"] {
            state.key_event(code, true, |_, _, _| Ok(())).unwrap();
        }
        state.pointer.middle_down = true;
        state.record_access(Instant::now(), false);
        assert!(matches!(
            state.prepare_input(|_| unreachable!()),
            Err(InputError::PermissionDenied)
        ));
        assert!(state.needs_release);
        state.record_access(Instant::now(), true);
        let mut keys = Vec::new();
        let mut buttons = Vec::new();
        let result = state.prepare_input(|state| {
            state.release_all(
                |key, down, _| {
                    assert!(!down);
                    keys.push(key);
                    if key == 0x37 {
                        return Err(InputError::InjectionFailed("keyboard".into()));
                    }
                    Ok(())
                },
                |_, _, button, _, _| {
                    buttons.push(button);
                    Ok(())
                },
            )
        });
        assert!(result.is_err());
        assert_eq!(keys, [0x00, 0x37]);
        assert_eq!(buttons, [CGMouseButton::Center]);
        assert!(state.needs_release);
        state
            .prepare_input(|state| {
                state.release_all(
                    |key, down, flags| {
                        assert_eq!((key, down, flags.bits()), (0x37, false, 0));
                        Ok(())
                    },
                    |_, _, _, _, _| unreachable!(),
                )
            })
            .unwrap();
        assert!(!state.needs_release);
        state
            .key_event("KeyB", true, |_, _, flags| {
                assert!(flags.is_empty());
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn repeated_keydowns_share_one_release_and_unmatched_keyups_are_ignored() {
        let mut state = InjectorState::default();
        for (code, alias) in [("MetaLeft", "OSLeft"), ("Insert", "Help"), ("KeyB", "KeyB")] {
            state
                .key_event(code, false, |_, _, _| unreachable!())
                .unwrap();
            let mut events = Vec::new();
            for key in [code, alias] {
                state
                    .key_event(key, true, |_, pressed, _| {
                        events.push(pressed);
                        Ok(())
                    })
                    .unwrap();
            }
            state
                .release_all(
                    |_, pressed, _| {
                        events.push(pressed);
                        Ok(())
                    },
                    |_, _, _, _, _| unreachable!(),
                )
                .unwrap();
            state
                .key_event(alias, false, |_, _, _| unreachable!())
                .unwrap();
            assert_eq!(events, [true, true, false]);
        }
    }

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
