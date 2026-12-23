use std::sync::Mutex;

use bytes::Bytes;
use sha2::{Digest, Sha256};

/// Upper bound on clipboard PNG payload size (16 MiB) for HTTP transfer and in-memory caching.
pub const MAX_CLIPBOARD_IMAGE_BYTES: usize = 16 * 1024 * 1024;

/// Upper bound on raw macOS TIFF clipboard data (64 MiB) before decoding and PNG conversion.
#[cfg(target_os = "macos")]
const MAX_CLIPBOARD_TIFF_BYTES: usize = 64 * 1024 * 1024;

const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// Returns `true` if `data` starts with the standard 8-byte PNG signature.
pub fn is_valid_png(data: &[u8]) -> bool {
    data.len() >= PNG_SIGNATURE.len() && data.starts_with(&PNG_SIGNATURE)
}

/// Computes a SHA-256 digest of clipboard image bytes for loop-prevention deduplication.
pub fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hasher.finalize().into()
}

/// Snapshot of a single clipboard entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClipboardContent {
    Text(String),
    ImagePng(Vec<u8>),
}

/// Cached clipboard PNG served by the HTTP clipboard endpoint.
#[derive(Debug, Clone)]
pub struct CachedClipboardImage {
    pub id: u64,
    pub sha256: [u8; 32],
    pub png: Bytes,
}

#[derive(Default)]
struct ClipboardImageStoreInner {
    next_id: u64,
    latest: Option<CachedClipboardImage>,
    last_client_sha256: Option<[u8; 32]>,
}

/// Shared in-memory cache coordinating clipboard PNGs between HTTP endpoints and the active WS session.
#[derive(Default)]
pub struct ClipboardImageStore {
    inner: Mutex<ClipboardImageStoreInner>,
}

impl ClipboardImageStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Stores a host-originated PNG if its digest differs from the latest cached or client-written image.
    ///
    /// Returns `Some((image_id, byte_len))` when a new host image should be announced over WebSocket.
    pub fn store_host_image(&self, png: impl Into<Bytes>) -> Option<(u64, u32)> {
        let png = png.into();
        if png.is_empty() || png.len() > MAX_CLIPBOARD_IMAGE_BYTES || !is_valid_png(&png) {
            return None;
        }
        let digest = sha256_bytes(&png);
        let mut guard = self.inner.lock().expect("clipboard image store lock poisoned");
        if guard.last_client_sha256 == Some(digest) {
            return None;
        }
        if let Some(existing) = &guard.latest
            && existing.sha256 == digest
        {
            return None;
        }
        guard.next_id += 1;
        let id = guard.next_id;
        let byte_len = u32::try_from(png.len()).ok()?;
        guard.latest = Some(CachedClipboardImage {
            id,
            sha256: digest,
            png,
        });
        guard.last_client_sha256 = None;
        Some((id, byte_len))
    }

    /// Pre-registers a client upload digest so concurrent host polling does not echo it back.
    ///
    /// Returns the computed digest so callers can roll it back if writing to the host clipboard fails.
    pub fn mark_client_upload_digest(&self, data: &[u8]) -> [u8; 32] {
        let digest = sha256_bytes(data);
        let mut guard = self.inner.lock().expect("clipboard image store lock poisoned");
        guard.last_client_sha256 = Some(digest);
        digest
    }

    /// Rolls back a pre-registered client upload digest if it is still the active suppression marker.
    pub fn clear_client_upload_digest(&self, expected_digest: [u8; 32]) {
        let mut guard = self.inner.lock().expect("clipboard image store lock poisoned");
        if guard.last_client_sha256 == Some(expected_digest) {
            guard.last_client_sha256 = None;
        }
    }

    /// Clears the active cached image and client suppression digest when the clipboard switches to text.
    pub fn clear_active_image(&self) {
        let mut guard = self.inner.lock().expect("clipboard image store lock poisoned");
        guard.latest = None;
        guard.last_client_sha256 = None;
    }

    /// Records an image uploaded by the browser so host clipboard polling will not echo it back.
    pub fn record_client_upload(&self, png: Bytes) -> u64 {
        let digest = sha256_bytes(&png);
        let mut guard = self.inner.lock().expect("clipboard image store lock poisoned");
        guard.next_id += 1;
        let id = guard.next_id;
        guard.last_client_sha256 = Some(digest);
        guard.latest = Some(CachedClipboardImage {
            id,
            sha256: digest,
            png,
        });
        id
    }

    /// Returns the latest cached clipboard image, optionally matching a requested `id`.
    pub fn get(&self, expected_id: Option<u64>) -> Option<CachedClipboardImage> {
        let guard = self.inner.lock().expect("clipboard image store lock poisoned");
        let latest = guard.latest.as_ref()?;
        if let Some(id) = expected_id
            && latest.id != id
        {
            return None;
        }
        Some(latest.clone())
    }
}

/// Abstracts system clipboard access so macOS `NSPasteboard` can be replaced with an in-memory
/// implementation in synthetic and automated E2E sessions.
pub trait ClipboardProvider: Send + Sync {
    fn change_count(&self) -> i64;
    fn read_text(&self) -> Option<String>;
    fn write_text(&self, text: &str) -> bool;

    fn read_image_png(&self) -> Option<Vec<u8>> {
        None
    }

    fn write_image_png(&self, _png: &[u8]) -> bool {
        false
    }

    fn read_content(&self) -> Option<ClipboardContent> {
        if let Some(png) = self.read_image_png() {
            return Some(ClipboardContent::ImagePng(png));
        }
        self.read_text().map(ClipboardContent::Text)
    }
}

/// In-memory clipboard test double used by synthetic sessions and unit tests.
#[derive(Default)]
pub struct InMemoryClipboard {
    state: Mutex<(i64, Option<ClipboardContent>)>,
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
        match &self.state.lock().expect("clipboard lock poisoned").1 {
            Some(ClipboardContent::Text(text)) => Some(text.clone()),
            _ => None,
        }
    }

    fn write_text(&self, text: &str) -> bool {
        let mut guard = self.state.lock().expect("clipboard lock poisoned");
        guard.0 += 1;
        guard.1 = Some(ClipboardContent::Text(text.to_owned()));
        true
    }

    fn read_image_png(&self) -> Option<Vec<u8>> {
        match &self.state.lock().expect("clipboard lock poisoned").1 {
            Some(ClipboardContent::ImagePng(png)) => Some(png.clone()),
            _ => None,
        }
    }

    fn write_image_png(&self, png: &[u8]) -> bool {
        if !is_valid_png(png) || png.len() > MAX_CLIPBOARD_IMAGE_BYTES {
            return false;
        }
        let mut guard = self.state.lock().expect("clipboard lock poisoned");
        guard.0 += 1;
        guard.1 = Some(ClipboardContent::ImagePng(png.to_vec()));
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

    fn read_image_png(&self) -> Option<Vec<u8>> {
        use objc2::rc::autoreleasepool;
        use objc2_app_kit::{
            NSBitmapImageFileType, NSBitmapImageRep, NSPasteboard, NSPasteboardTypeFileURL,
            NSPasteboardTypePNG, NSPasteboardTypeString, NSPasteboardTypeTIFF,
        };
        use objc2_foundation::NSDictionary;
        autoreleasepool(|_| {
            let pb = NSPasteboard::generalPasteboard();
            let png_type = unsafe { NSPasteboardTypePNG };
            if let Some(png_data) = pb.dataForType(png_type) {
                if png_data.len() > MAX_CLIPBOARD_IMAGE_BYTES {
                    return None;
                }
                let bytes = png_data.to_vec();
                if is_valid_png(&bytes) {
                    return Some(bytes);
                }
            }

            // Skip TIFF fallback when Finder placed a file URL (whose TIFF is only a file icon)
            // or when rich-text apps (e.g. spreadsheets/editors) placed plain text alongside a TIFF preview.
            let file_url_type = unsafe { NSPasteboardTypeFileURL };
            if pb.dataForType(file_url_type).is_some() {
                return None;
            }
            let string_type = unsafe { NSPasteboardTypeString };
            if pb.dataForType(string_type).is_some() {
                return None;
            }

            let tiff_type = unsafe { NSPasteboardTypeTIFF };
            let tiff_data = pb.dataForType(tiff_type)?;
            if tiff_data.len() > MAX_CLIPBOARD_TIFF_BYTES {
                return None;
            }
            let rep = NSBitmapImageRep::imageRepWithData(&tiff_data)?;
            let props = NSDictionary::new();
            let png_data = unsafe {
                rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &props)
            }?;
            if png_data.len() > MAX_CLIPBOARD_IMAGE_BYTES {
                return None;
            }
            let bytes = png_data.to_vec();
            if is_valid_png(&bytes) {
                Some(bytes)
            } else {
                None
            }
        })
    }

    fn write_image_png(&self, png: &[u8]) -> bool {
        use objc2::rc::autoreleasepool;
        use objc2_app_kit::{NSPasteboard, NSPasteboardTypePNG};
        use objc2_foundation::NSData;
        if !is_valid_png(png) || png.len() > MAX_CLIPBOARD_IMAGE_BYTES {
            return false;
        }
        autoreleasepool(|_| {
            let pb = NSPasteboard::generalPasteboard();
            pb.clearContents();
            let ns_data = NSData::with_bytes(png);
            let png_type = unsafe { NSPasteboardTypePNG };
            pb.setData_forType(Some(&ns_data), png_type)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_png() -> Vec<u8> {
        // Minimal 1x1 transparent PNG.
        vec![
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H',
            b'D', b'R', 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
            0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, b'I', b'D', b'A', b'T', 0x78,
            0x9C, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
            0x00, 0x00, 0x00, b'I', b'E', b'N', b'D', 0xAE, 0x42, 0x60, 0x82,
        ]
    }

    #[test]
    fn in_memory_clipboard_tracks_text_and_images() {
        let cb = InMemoryClipboard::new();
        assert_eq!(cb.change_count(), 0);
        assert_eq!(cb.read_text(), None);
        assert_eq!(cb.read_image_png(), None);

        assert!(cb.write_text("hello mirror"));
        assert_eq!(cb.change_count(), 1);
        assert_eq!(cb.read_text().as_deref(), Some("hello mirror"));
        assert_eq!(cb.read_image_png(), None);

        let png = sample_png();
        assert!(cb.write_image_png(&png));
        assert_eq!(cb.change_count(), 2);
        assert_eq!(cb.read_text(), None);
        assert_eq!(cb.read_image_png(), Some(png));
        assert!(!cb.write_image_png(b"not a png"));
    }

    #[test]
    fn clipboard_image_store_deduplicates_host_and_client_uploads() {
        let store = ClipboardImageStore::new();
        let png = sample_png();

        let first = store.store_host_image(png.clone());
        assert_eq!(first, Some((1, png.len() as u32)));
        assert_eq!(store.store_host_image(png.clone()), None);
        assert_eq!(store.get(Some(1)).map(|c| c.png.to_vec()), Some(png.clone()));
        assert!(store.get(Some(999)).is_none());

        let mut png2 = png;
        png2.push(0x00);
        let uploaded_id = store.record_client_upload(Bytes::from(png2.clone()));
        assert_eq!(uploaded_id, 2);
        // Host poll observing the client-written image must not re-announce it.
        assert_eq!(store.store_host_image(png2.clone()), None);

        // Switching to text clears active image state so re-copying the same image announces it again.
        store.clear_active_image();
        assert!(store.get(None).is_none());
        assert_eq!(store.store_host_image(png2.clone()), Some((3, png2.len() as u32)));
    }

    #[test]
    fn clipboard_image_store_rolls_back_failed_client_upload_digest() {
        let store = ClipboardImageStore::new();
        let png = sample_png();

        let digest = store.mark_client_upload_digest(&png);
        assert_eq!(store.store_host_image(png.clone()), None);

        store.clear_client_upload_digest(digest);
        assert_eq!(store.store_host_image(png.clone()), Some((1, png.len() as u32)));

        // Clearing an older digest must not erase a newer client upload marker.
        let mut png2 = png;
        png2.push(0x01);
        let _newer = store.mark_client_upload_digest(&png2);
        store.clear_client_upload_digest(digest);
        assert_eq!(store.store_host_image(png2), None);
    }
}
