use std::sync::Mutex;

/// Abstracts system clipboard access so macOS `NSPasteboard` can be replaced with an in-memory
/// implementation in synthetic and automated E2E sessions.
pub trait ClipboardProvider: Send + Sync {
    fn change_count(&self) -> i64;
    fn read_text(&self) -> Option<String>;
    fn write_text(&self, text: &str) -> bool;
}

/// In-memory clipboard test double used by synthetic sessions and unit tests.
#[derive(Default)]
pub struct InMemoryClipboard {
    state: Mutex<(i64, Option<String>)>,
}

impl InMemoryClipboard {
    pub fn new() -> Self {
        Self::default()
    }
}

impl ClipboardProvider for InMemoryClipboard {
    fn change_count(&self) -> i64 {
        self.state.lock().expect("clipboard lock poisoned").0
    }

    fn read_text(&self) -> Option<String> {
        self.state.lock().expect("clipboard lock poisoned").1.clone()
    }

    fn write_text(&self, text: &str) -> bool {
        let mut guard = self.state.lock().expect("clipboard lock poisoned");
        guard.0 += 1;
        guard.1 = Some(text.to_owned());
        true
    }
}

#[cfg(target_os = "macos")]
pub struct MacOsClipboard;

#[cfg(target_os = "macos")]
impl MacOsClipboard {
    pub fn new() -> Self {
        Self
    }
}

#[cfg(target_os = "macos")]
impl Default for MacOsClipboard {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(target_os = "macos")]
impl ClipboardProvider for MacOsClipboard {
    fn change_count(&self) -> i64 {
        use objc2::rc::autoreleasepool;
        use objc2_app_kit::NSPasteboard;
        autoreleasepool(|_| {
            let pb = NSPasteboard::generalPasteboard();
            pb.changeCount() as i64
        })
    }

    fn read_text(&self) -> Option<String> {
        use objc2::rc::autoreleasepool;
        use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
        autoreleasepool(|_| {
            let pb = NSPasteboard::generalPasteboard();
            let data_type = unsafe { NSPasteboardTypeString };
            pb.stringForType(data_type).map(|s| s.to_string())
        })
    }

    fn write_text(&self, text: &str) -> bool {
        use objc2::rc::autoreleasepool;
        use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
        use objc2_foundation::NSString;
        autoreleasepool(|_| {
            let pb = NSPasteboard::generalPasteboard();
            pb.clearContents();
            let ns_str = NSString::from_str(text);
            let data_type = unsafe { NSPasteboardTypeString };
            pb.setString_forType(&ns_str, data_type)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn in_memory_clipboard_tracks_changes() {
        let cb = InMemoryClipboard::new();
        assert_eq!(cb.change_count(), 0);
        assert_eq!(cb.read_text(), None);

        assert!(cb.write_text("hello mirror"));
        assert_eq!(cb.change_count(), 1);
        assert_eq!(cb.read_text().as_deref(), Some("hello mirror"));
    }
}
