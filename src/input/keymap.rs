/// Maps W3C `KeyboardEvent.code` strings to macOS virtual keycodes (`CGKeyCode` / Carbon `kVK_*`).
///
/// Reference: `<Carbon/HIToolbox/Events.h>`.
pub fn browser_code_to_macos_keycode(code: &str) -> Option<u16> {
    let keycode = match code {
        // Letters (ANSI QWERTY layout physical positions)
        "KeyA" => 0x00,
        "KeyS" => 0x01,
        "KeyD" => 0x02,
        "KeyF" => 0x03,
        "KeyH" => 0x04,
        "KeyG" => 0x05,
        "KeyZ" => 0x06,
        "KeyX" => 0x07,
        "KeyC" => 0x08,
        "KeyV" => 0x09,
        "IntlBackslash" => 0x0A,
        "KeyB" => 0x0B,
        "KeyQ" => 0x0C,
        "KeyW" => 0x0D,
        "KeyE" => 0x0E,
        "KeyR" => 0x0F,
        "KeyY" => 0x10,
        "KeyT" => 0x11,

        // Number row & punctuation
        "Digit1" => 0x12,
        "Digit2" => 0x13,
        "Digit3" => 0x14,
        "Digit4" => 0x15,
        "Digit6" => 0x16,
        "Digit5" => 0x17,
        "Equal" => 0x18,
        "Digit9" => 0x19,
        "Digit7" => 0x1A,
        "Minus" => 0x1B,
        "Digit8" => 0x1C,
        "Digit0" => 0x1D,
        "BracketRight" => 0x1E,
        "KeyO" => 0x1F,
        "KeyU" => 0x20,
        "BracketLeft" => 0x21,
        "KeyI" => 0x22,
        "KeyP" => 0x23,
        "Enter" => 0x24,
        "KeyL" => 0x25,
        "KeyJ" => 0x26,
        "Quote" => 0x27,
        "KeyK" => 0x28,
        "Semicolon" => 0x29,
        "Backslash" => 0x2A,
        "Comma" => 0x2B,
        "Slash" => 0x2C,
        "KeyN" => 0x2D,
        "KeyM" => 0x2E,
        "Period" => 0x2F,
        "Tab" => 0x30,
        "Space" => 0x31,
        "Backquote" => 0x32,
        "Backspace" => 0x33,
        "Escape" => 0x35,
        "IntlYen" => 0x5D,
        "IntlRo" => 0x5E,
        "ContextMenu" => 0x6E,

        // Modifiers
        "MetaRight" | "OSRight" => 0x36,
        "MetaLeft" | "OSLeft" => 0x37,
        "ShiftLeft" => 0x38,
        "CapsLock" => 0x39,
        "AltLeft" => 0x3A,
        "ControlLeft" => 0x3B,
        "ShiftRight" => 0x3C,
        "AltRight" => 0x3D,
        "ControlRight" => 0x3E,

        // Function keys
        "F17" => 0x40,
        "F18" => 0x4F,
        "F19" => 0x50,
        "F20" => 0x5A,
        "F5" => 0x60,
        "F6" => 0x61,
        "F7" => 0x62,
        "F3" => 0x63,
        "F8" => 0x64,
        "F9" => 0x65,
        "F11" => 0x67,
        "F13" => 0x69,
        "F16" => 0x6A,
        "F14" => 0x6B,
        "F10" => 0x6D,
        "F12" => 0x6F,
        "F15" => 0x71,
        "F4" => 0x76,
        "F2" => 0x78,
        "F1" => 0x7A,

        // Navigation cluster
        "Insert" | "Help" => 0x72,
        "Home" => 0x73,
        "PageUp" => 0x74,
        "Delete" => 0x75,
        "End" => 0x77,
        "PageDown" => 0x79,
        "ArrowLeft" => 0x7B,
        "ArrowRight" => 0x7C,
        "ArrowDown" => 0x7D,
        "ArrowUp" => 0x7E,

        // Numpad
        "NumpadDecimal" => 0x41,
        "NumpadMultiply" => 0x43,
        "NumpadAdd" => 0x45,
        "NumLock" => 0x47,
        "NumpadDivide" => 0x4B,
        "NumpadEnter" => 0x4C,
        "NumpadSubtract" => 0x4E,
        "NumpadEqual" => 0x51,
        "Numpad0" => 0x52,
        "Numpad1" => 0x53,
        "Numpad2" => 0x54,
        "Numpad3" => 0x55,
        "Numpad4" => 0x56,
        "Numpad5" => 0x57,
        "Numpad6" => 0x58,
        "Numpad7" => 0x59,
        "Numpad8" => 0x5B,
        "Numpad9" => 0x5C,
        "NumpadComma" => 0x5F,

        _ => return None,
    };

    Some(keycode)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModifierKey {
    ShiftLeft,
    ShiftRight,
    ControlLeft,
    ControlRight,
    AltLeft,
    AltRight,
    MetaLeft,
    MetaRight,
    CapsLock,
}

impl ModifierKey {
    pub fn from_browser_code(code: &str) -> Option<Self> {
        match code {
            "ShiftLeft" => Some(Self::ShiftLeft),
            "ShiftRight" => Some(Self::ShiftRight),
            "ControlLeft" => Some(Self::ControlLeft),
            "ControlRight" => Some(Self::ControlRight),
            "AltLeft" => Some(Self::AltLeft),
            "AltRight" => Some(Self::AltRight),
            "MetaLeft" | "OSLeft" => Some(Self::MetaLeft),
            "MetaRight" | "OSRight" => Some(Self::MetaRight),
            "CapsLock" => Some(Self::CapsLock),
            _ => None,
        }
    }

    pub fn macos_keycode(self) -> u16 {
        match self {
            Self::ShiftLeft => 0x38,
            Self::ShiftRight => 0x3C,
            Self::ControlLeft => 0x3B,
            Self::ControlRight => 0x3E,
            Self::AltLeft => 0x3A,
            Self::AltRight => 0x3D,
            Self::MetaLeft => 0x37,
            Self::MetaRight => 0x36,
            Self::CapsLock => 0x39,
        }
    }
}

/// Pure-logic tracker for held modifier keys so blur/disconnect can emit exact key-up events.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ModifierState {
    pub shift_left: bool,
    pub shift_right: bool,
    pub control_left: bool,
    pub control_right: bool,
    pub alt_left: bool,
    pub alt_right: bool,
    pub meta_left: bool,
    pub meta_right: bool,
    /// Latched state survives keyup and release of held keys.
    pub caps_lock: bool,
    pub caps_lock_down: bool,
}

impl ModifierState {
    pub fn update(&mut self, key: ModifierKey, pressed: bool) {
        match key {
            ModifierKey::ShiftLeft => self.shift_left = pressed,
            ModifierKey::ShiftRight => self.shift_right = pressed,
            ModifierKey::ControlLeft => self.control_left = pressed,
            ModifierKey::ControlRight => self.control_right = pressed,
            ModifierKey::AltLeft => self.alt_left = pressed,
            ModifierKey::AltRight => self.alt_right = pressed,
            ModifierKey::MetaLeft => self.meta_left = pressed,
            ModifierKey::MetaRight => self.meta_right = pressed,
            ModifierKey::CapsLock => {
                if pressed && !self.caps_lock_down {
                    self.caps_lock = !self.caps_lock;
                }
                self.caps_lock_down = pressed;
            }
        }
    }

    pub fn shift(&self) -> bool {
        self.shift_left || self.shift_right
    }

    pub fn control(&self) -> bool {
        self.control_left || self.control_right
    }

    pub fn alt(&self) -> bool {
        self.alt_left || self.alt_right
    }

    pub fn meta(&self) -> bool {
        self.meta_left || self.meta_right
    }

    pub fn any_down(&self) -> bool {
        self.shift() || self.control() || self.alt() || self.meta() || self.caps_lock_down
    }

    /// Clears one held key so its keyup can carry the remaining modifier state.
    pub fn release_next(&mut self) -> Option<ModifierKey> {
        let pairs = [
            (&mut self.shift_left, ModifierKey::ShiftLeft),
            (&mut self.shift_right, ModifierKey::ShiftRight),
            (&mut self.control_left, ModifierKey::ControlLeft),
            (&mut self.control_right, ModifierKey::ControlRight),
            (&mut self.alt_left, ModifierKey::AltLeft),
            (&mut self.alt_right, ModifierKey::AltRight),
            (&mut self.meta_left, ModifierKey::MetaLeft),
            (&mut self.meta_right, ModifierKey::MetaRight),
            (&mut self.caps_lock_down, ModifierKey::CapsLock),
        ];
        for (slot, key) in pairs {
            if *slot {
                *slot = false;
                return Some(key);
            }
        }
        None
    }

    /// Releases all physically held modifiers while preserving the Caps Lock latch.
    pub fn release_all(&mut self) -> Vec<ModifierKey> {
        std::iter::from_fn(|| self.release_next()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_common_browser_codes() {
        assert_eq!(browser_code_to_macos_keycode("KeyA"), Some(0x00));
        assert_eq!(browser_code_to_macos_keycode("Enter"), Some(0x24));
        assert_eq!(browser_code_to_macos_keycode("Escape"), Some(0x35));
        assert_eq!(browser_code_to_macos_keycode("MetaLeft"), Some(0x37));
        assert_eq!(browser_code_to_macos_keycode("ArrowUp"), Some(0x7E));
        assert_eq!(browser_code_to_macos_keycode("UnknownKey"), None);
    }

    #[test]
    fn maps_context_menu_jis_keys_and_command_aliases() {
        for (code, keycode) in [
            ("ContextMenu", 0x6E),
            ("IntlYen", 0x5D),
            ("IntlRo", 0x5E),
            ("NumpadComma", 0x5F),
        ] {
            assert_eq!(browser_code_to_macos_keycode(code), Some(keycode));
            assert_eq!(ModifierKey::from_browser_code(code), None);
        }
        for (code, key, keycode) in [
            ("OSLeft", ModifierKey::MetaLeft, 0x37),
            ("OSRight", ModifierKey::MetaRight, 0x36),
        ] {
            assert_eq!(browser_code_to_macos_keycode(code), Some(keycode));
            assert_eq!(ModifierKey::from_browser_code(code), Some(key));
            assert_eq!(key.macos_keycode(), keycode);
        }
    }

    #[test]
    fn caps_lock_toggles_once_per_physical_press() {
        let key = ModifierKey::from_browser_code("CapsLock").unwrap();
        assert_eq!(key.macos_keycode(), 0x39);
        assert_eq!(browser_code_to_macos_keycode("CapsLock"), Some(0x39));
        let mut state = ModifierState::default();
        state.update(key, true);
        state.update(key, true);
        assert!(state.caps_lock);
        assert!(state.any_down());
        assert_eq!(state.release_all(), [key]);
        assert!(!state.any_down());
        assert!(state.caps_lock);
        state.update(key, true);
        state.update(key, false);
        assert_eq!(state, ModifierState::default());
    }

    #[test]
    fn modifier_state_releases_all_held_keys() {
        let mut state = ModifierState::default();
        state.update(ModifierKey::MetaLeft, true);
        state.update(ModifierKey::ShiftRight, true);
        assert!(state.meta());
        assert!(state.shift());
        assert!(!state.control());

        let released = state.release_all();
        assert_eq!(
            released,
            vec![ModifierKey::ShiftRight, ModifierKey::MetaLeft]
        );
        assert!(!state.meta());
        assert!(!state.shift());
        assert!(state.release_all().is_empty());
    }
}
