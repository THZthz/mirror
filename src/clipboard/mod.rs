use std::sync::{Arc, Mutex};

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

/// Validated and hashed off the WebSocket reader thread.
pub(crate) struct PreparedImage {
    png: Bytes,
    sha256: [u8; 32],
}

impl PreparedImage {
    pub fn new(png: impl Into<Bytes>) -> Option<Self> {
        let png = png.into();
        if png.len() > MAX_CLIPBOARD_IMAGE_BYTES || !is_valid_png(&png) {
            return None;
        }
        Some(Self {
            sha256: sha256_bytes(&png),
            png,
        })
    }
}

#[derive(Default)]
pub(crate) struct ClipboardState {
    pub write_epoch: u64,
    cache_generation: u64,
    next_id: u64,
    latest: Option<CachedClipboardImage>,
    pending_announcement: bool,
    last_client_sha256: Option<[u8; 32]>,
}

impl ClipboardState {
    pub fn image_id(&self) -> Option<u64> {
        self.latest.as_ref().map(|image| image.id)
    }

    fn cache(&mut self, image: PreparedImage) -> u64 {
        self.cache_generation += 1;
        self.next_id += 1;
        self.pending_announcement = false;
        self.latest = Some(CachedClipboardImage {
            id: self.next_id,
            sha256: image.sha256,
            png: image.png,
        });
        self.next_id
    }

    pub fn store_host_image(&mut self, image: PreparedImage) -> Option<(u64, u32)> {
        if self.last_client_sha256 == Some(image.sha256) {
            return None;
        }
        if let Some(cached) = &self.latest
            && cached.sha256 == image.sha256
        {
            if std::mem::take(&mut self.pending_announcement) {
                self.cache_generation += 1;
                return Some((cached.id, cached.png.len() as u32));
            }
            return None;
        }
        self.last_client_sha256 = None;
        let byte_len = image.png.len() as u32;
        Some((self.cache(image), byte_len))
    }

    pub fn clear_active_image(&mut self) {
        self.cache_generation += 1;
        self.latest = None;
        self.pending_announcement = false;
        self.last_client_sha256 = None;
    }

    fn record_client_upload(&mut self, image: PreparedImage) -> u64 {
        self.write_epoch += 1;
        self.last_client_sha256 = Some(image.sha256);
        self.cache(image)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ClipboardWriteError {
    Superseded,
    Failed,
}

/// Only writers queue for the pasteboard. Readers and revocation never wait for I/O.
pub struct ClipboardImageStore {
    inner: Mutex<ClipboardState>,
    writers: Arc<tokio::sync::Semaphore>,
}

impl Default for ClipboardImageStore {
    fn default() -> Self {
        Self {
            inner: Mutex::default(),
            writers: Arc::new(tokio::sync::Semaphore::new(1)),
        }
    }
}

impl ClipboardImageStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub(crate) fn lock(&self) -> std::sync::MutexGuard<'_, ClipboardState> {
        self.inner
            .lock()
            .expect("clipboard image store lock poisoned")
    }

    /// Returns the id and length when the host image needs a WebSocket announcement.
    pub fn store_host_image(&self, png: impl Into<Bytes>) -> Option<(u64, u32)> {
        let image = PreparedImage::new(png)?;
        self.lock().store_host_image(image)
    }

    /// A cache miss on HTTP GET must not consume the WebSocket notification.
    pub(crate) fn read_host_image(
        &self,
        provider: &dyn ClipboardProvider,
    ) -> Option<CachedClipboardImage> {
        let generation = self.lock().cache_generation;
        let (revision, png) = read_snapshot(provider, None, |cb| cb.read_image_png())?;
        let image = PreparedImage::new(png?)?;
        if provider.change_count() != revision {
            return self.get(None);
        }
        let mut state = self.lock();
        if state.cache_generation == generation && state.latest.is_none() && !self.writing() {
            state.cache(image);
            state.pending_announcement = true;
        }
        state.latest.clone()
    }

    pub(crate) fn writing(&self) -> bool {
        self.writers.available_permits() == 0
    }

    pub(crate) async fn wait_for_writes(&self) {
        let _ = self.writers.acquire().await;
    }

    /// Keep the permit in the blocking task so cancelling the caller cannot let
    /// an in-flight pasteboard write finish after a successor's write.
    pub(crate) async fn write_client<T, R: Send + 'static>(
        self: &Arc<Self>,
        current: impl Fn() -> bool + Send + 'static,
        write: impl FnOnce(u64) -> Option<T> + Send + 'static,
        commit: impl FnOnce(&mut ClipboardState, T) -> R + Send + 'static,
    ) -> Result<R, ClipboardWriteError> {
        if !current() {
            return Err(ClipboardWriteError::Superseded);
        }
        let permit = self
            .writers
            .clone()
            .acquire_owned()
            .await
            .expect("clipboard writer closed");
        let store = Arc::clone(self);
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let epoch = store.lock().write_epoch;
            if !current() {
                return Err(ClipboardWriteError::Superseded);
            }
            let result = write(epoch);
            let mut state = store.lock();
            if !current() || state.write_epoch != epoch {
                return Err(ClipboardWriteError::Superseded);
            }
            Ok(commit(
                &mut state,
                result.ok_or(ClipboardWriteError::Failed)?,
            ))
        })
        .await
        .unwrap_or(Err(ClipboardWriteError::Failed))
    }

    pub(crate) async fn write_client_image(
        self: &Arc<Self>,
        provider: Arc<dyn ClipboardProvider>,
        image: PreparedImage,
        current: impl Fn() -> bool + Send + 'static,
    ) -> Result<u64, ClipboardWriteError> {
        self.write_client(
            current,
            move |_| provider.write_image_png(&image.png).then_some(image),
            ClipboardState::record_client_upload,
        )
        .await
    }

    /// Pre-registers a client upload digest so concurrent host polling does not echo it back.
    ///
    /// Returns the computed digest so callers can roll it back if writing to the host clipboard fails.
    pub fn mark_client_upload_digest(&self, data: &[u8]) -> [u8; 32] {
        let digest = sha256_bytes(data);
        let mut guard = self.lock();
        guard.cache_generation += 1;
        guard.last_client_sha256 = Some(digest);
        digest
    }

    /// Rolls back a pre-registered client upload digest if it is still the active suppression marker.
    pub fn clear_client_upload_digest(&self, expected_digest: [u8; 32]) {
        let mut guard = self.lock();
        if guard.last_client_sha256 == Some(expected_digest) {
            guard.cache_generation += 1;
            guard.last_client_sha256 = None;
        }
    }

    /// Clears the active cached image and client suppression digest when the clipboard switches to text.
    pub fn clear_active_image(&self) {
        self.lock().clear_active_image();
    }

    /// Records an image uploaded by the browser so host clipboard polling will not echo it back.
    pub fn record_client_upload(&self, png: Bytes) -> u64 {
        let image = PreparedImage {
            sha256: sha256_bytes(&png),
            png,
        };
        self.lock().record_client_upload(image)
    }

    /// Returns the latest cached clipboard image, optionally matching a requested `id`.
    pub fn get(&self, expected_id: Option<u64>) -> Option<CachedClipboardImage> {
        let guard = self.lock();
        let latest = guard.latest.as_ref()?;
        if let Some(id) = expected_id
            && latest.id != id
        {
            return None;
        }
        Some(latest.clone())
    }
}

/// An advertised representation is temporarily unavailable at this revision.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClipboardUnavailable;

/// Abstracts system clipboard access so macOS `NSPasteboard` can be replaced with an in-memory
/// implementation in synthetic and automated E2E sessions.
pub trait ClipboardProvider: Send + Sync {
    fn change_count(&self) -> i64;
    fn read_text(&self) -> Option<String>;
    fn write_text(&self, text: &str) -> bool {
        self.write_text_with_count(text).is_some()
    }

    /// Return the revision acquired by this write, never a subsequent change count.
    fn write_text_with_count(&self, text: &str) -> Option<i64>;

    fn read_image_png(&self) -> Option<Vec<u8>> {
        None
    }

    fn write_image_png(&self, _png: &[u8]) -> bool {
        false
    }

    fn read_content(&self) -> Result<Option<ClipboardContent>, ClipboardUnavailable> {
        if let Some(png) = self.read_image_png() {
            return Ok(Some(ClipboardContent::ImagePng(png)));
        }
        Ok(self.read_text().map(ClipboardContent::Text))
    }
}

/// Return a stable count and value together. An unchanged or continuously
/// changing pasteboard leaves the caller's polling cursor untouched.
pub(crate) fn read_snapshot<T>(
    provider: &dyn ClipboardProvider,
    since: Option<i64>,
    read: impl Fn(&dyn ClipboardProvider) -> T,
) -> Option<(i64, T)> {
    for _ in 0..2 {
        let count = provider.change_count();
        if since == Some(count) {
            return None;
        }
        let value = read(provider);
        if provider.change_count() == count {
            return Some((count, value));
        }
    }
    None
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

    #[cfg(test)]
    pub(crate) fn clear(&self) {
        let mut state = self.state.lock().expect("clipboard lock poisoned");
        state.0 += 1;
        state.1 = None;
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

    fn write_text_with_count(&self, text: &str) -> Option<i64> {
        let mut guard = self.state.lock().expect("clipboard lock poisoned");
        guard.0 += 1;
        guard.1 = Some(ClipboardContent::Text(text.to_owned()));
        Some(guard.0)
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

    fn write_text_with_count(&self, text: &str) -> Option<i64> {
        use objc2::rc::autoreleasepool;
        use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
        use objc2_foundation::NSString;
        autoreleasepool(|_| {
            let pb = NSPasteboard::generalPasteboard();
            let ns_str = NSString::from_str(text);
            let data_type = unsafe { NSPasteboardTypeString };
            let count = pb.clearContents();
            pb.setString_forType(&ns_str, data_type)
                .then_some(count as i64)
        })
    }

    fn read_image_png(&self) -> Option<Vec<u8>> {
        match self.read_content().ok()? {
            Some(ClipboardContent::ImagePng(png)) => Some(png),
            _ => None,
        }
    }

    fn read_content(&self) -> Result<Option<ClipboardContent>, ClipboardUnavailable> {
        use objc2::rc::autoreleasepool;
        use objc2_app_kit::{
            NSPasteboard, NSPasteboardTypeFileURL, NSPasteboardTypePNG, NSPasteboardTypeString,
            NSPasteboardTypeTIFF,
        };
        autoreleasepool(|_| {
            let pb = NSPasteboard::generalPasteboard();
            let Some(types) = pb.types() else {
                return Ok(None);
            };
            let png_type = unsafe { NSPasteboardTypePNG };
            if types.containsObject(png_type) {
                let data = pb.dataForType(png_type).ok_or(ClipboardUnavailable)?;
                if data.len() <= MAX_CLIPBOARD_IMAGE_BYTES {
                    let bytes = data.to_vec();
                    if is_valid_png(&bytes) {
                        return Ok(Some(ClipboardContent::ImagePng(bytes)));
                    }
                }
            }

            // Rich text and Finder files can carry a TIFF preview or file icon.
            let string_type = unsafe { NSPasteboardTypeString };
            if types.containsObject(string_type) {
                let text = pb.stringForType(string_type).ok_or(ClipboardUnavailable)?;
                return Ok(Some(ClipboardContent::Text(text.to_string())));
            }
            let tiff_type = unsafe { NSPasteboardTypeTIFF };
            if types.containsObject(tiff_type)
                && !types.containsObject(unsafe { NSPasteboardTypeFileURL })
            {
                let data = pb.dataForType(tiff_type).ok_or(ClipboardUnavailable)?;
                return Ok(tiff_to_png(&data).map(ClipboardContent::ImagePng));
            }
            Ok(None)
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

#[cfg(target_os = "macos")]
fn tiff_to_png(data: &objc2_foundation::NSData) -> Option<Vec<u8>> {
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep};
    use objc2_foundation::NSDictionary;
    if data.len() > MAX_CLIPBOARD_TIFF_BYTES {
        return None;
    }
    let rep = NSBitmapImageRep::imageRepWithData(data)?;
    let props = NSDictionary::new();
    let png =
        unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &props) }?;
    if png.len() > MAX_CLIPBOARD_IMAGE_BYTES {
        return None;
    }
    let bytes = png.to_vec();
    is_valid_png(&bytes).then_some(bytes)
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
    fn snapshot_retries_one_change_and_defers_an_unstable_read() {
        let clipboard = InMemoryClipboard::new();
        clipboard.write_text("first");
        let snapshot = read_snapshot(&clipboard, None, |cb| {
            let text = cb.read_text();
            if text.as_deref() == Some("first") {
                cb.write_text("second");
            }
            text
        });
        assert_eq!(snapshot, Some((2, Some("second".to_owned()))));
        assert_eq!(
            read_snapshot(&clipboard, Some(2), |_| unreachable!()),
            None::<(i64, ())>
        );
        let unstable = read_snapshot(&clipboard, None, |cb| {
            let content = cb.read_content();
            cb.write_text("changing");
            content
        });
        assert!(unstable.is_none());
        assert_eq!(clipboard.change_count(), 4);
    }

    #[test]
    fn http_cache_fill_preserves_one_host_image_announcement() {
        let clipboard = InMemoryClipboard::new();
        let store = ClipboardImageStore::new();
        let image = sample_png();
        clipboard.write_image_png(&image);
        let cached = store.read_host_image(&clipboard).unwrap();
        assert_eq!(
            store.store_host_image(image.clone()),
            Some((cached.id, image.len() as u32))
        );
        assert_eq!(store.store_host_image(image), None);
    }

    #[test]
    fn http_cache_fill_rejects_host_clears_and_changes_during_preparation() {
        struct ChangingClipboard<'a> {
            store: &'a ClipboardImageStore,
            checks: std::sync::atomic::AtomicUsize,
            clear: bool,
        }
        impl ClipboardProvider for ChangingClipboard<'_> {
            fn change_count(&self) -> i64 {
                let check = self
                    .checks
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                i64::from(!self.clear && check >= 2)
            }
            fn read_text(&self) -> Option<String> {
                unreachable!()
            }
            fn write_text_with_count(&self, _: &str) -> Option<i64> {
                unreachable!()
            }
            fn read_image_png(&self) -> Option<Vec<u8>> {
                let image = sample_png();
                if self.clear {
                    self.store.clear_active_image();
                }
                Some(image)
            }
        }
        let store = ClipboardImageStore::new();
        for clear in [true, false] {
            let provider = ChangingClipboard {
                store: &store,
                checks: Default::default(),
                clear,
            };
            assert!(store.read_host_image(&provider).is_none());
            assert!(store.get(None).is_none());
            assert_eq!(store.lock().write_epoch, 0);
        }
    }

    #[tokio::test]
    async fn client_commit_cannot_overwrite_a_newer_write_epoch() {
        let store = Arc::new(ClipboardImageStore::new());
        let concurrent = Arc::clone(&store);
        let result = store
            .write_client(
                || true,
                move |_| {
                    concurrent.record_client_upload(Bytes::from(sample_png()));
                    Some(())
                },
                |state, ()| state.clear_active_image(),
            )
            .await;
        assert_eq!(result, Err(ClipboardWriteError::Superseded));
        assert_eq!(store.get(Some(1)).unwrap().png.as_ref(), sample_png());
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
