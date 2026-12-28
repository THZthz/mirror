use std::sync::Mutex;

use bytes::Bytes;
use sha2::{Digest, Sha256};

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::MacOsCursorProvider;

pub const MAX_CURSOR_DIMENSION: u16 = 128;
pub const MAX_CURSOR_BYTES: usize = 64 * 1024;
// Signature, IHDR, IDAT framing and IEND.
const MIN_PNG_BYTES: usize = 8 + 25 + 12 + 12;

/// Both peers use the same recency order for references to custom shapes.
pub const CURSOR_CACHE_SIZE: usize = 32;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum CursorKind {
    #[default]
    Default,
    Text,
    Pointer,
    Grab,
    Grabbing,
    Crosshair,
    ResizeEW,
    ResizeNS,
    ResizeNWSE,
    ResizeNESW,
    NotAllowed,
    None,
    CustomPng {
        width: u16,
        height: u16,
        hotspot_x: u16,
        hotspot_y: u16,
        png_bytes: Bytes,
    },
}

impl CursorKind {
    pub const LAST_CSS_KIND: u8 = 11;

    pub fn css_kind(&self) -> u8 {
        match self {
            Self::Default | Self::CustomPng { .. } => 0,
            Self::Text => 1,
            Self::Pointer => 2,
            Self::Grab => 3,
            Self::Grabbing => 4,
            Self::Crosshair => 5,
            Self::ResizeEW => 6,
            Self::ResizeNS => 7,
            Self::ResizeNWSE => 8,
            Self::ResizeNESW => 9,
            Self::NotAllowed => 10,
            Self::None => Self::LAST_CSS_KIND,
        }
    }
}

/// Check the PNG envelope and the actual raster bounds before passing it to a decoder.
pub(crate) fn valid_cursor_png(width: u16, height: u16, x: u16, y: u16, png: &[u8]) -> bool {
    width <= MAX_CURSOR_DIMENSION
        && height <= MAX_CURSOR_DIMENSION
        && x < width
        && y < height
        && (MIN_PNG_BYTES..=MAX_CURSOR_BYTES).contains(&png.len())
        && png.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
        && png[16..20] == u32::from(width).to_be_bytes()
        && png[20..24] == u32::from(height).to_be_bytes()
        && png.ends_with(b"\0\0\0\0IEND\xaeB\x60\x82")
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CursorSnapshot {
    pub visible: bool,
    shape_id: u64,
    kind: CursorKind,
}

impl CursorSnapshot {
    pub fn new(visible: bool, kind: CursorKind) -> Self {
        // Keep keyword identities distinct for change detection. Only images use IDs on the wire.
        let shape_id = match &kind {
            CursorKind::CustomPng {
                width,
                height,
                hotspot_x,
                hotspot_y,
                png_bytes,
            } => {
                if !valid_cursor_png(*width, *height, *hotspot_x, *hotspot_y, png_bytes) {
                    return Self::new(visible, CursorKind::Default);
                }
                let mut hash = Sha256::new();
                for value in [width, height, hotspot_x, hotspot_y] {
                    hash.update(value.to_be_bytes());
                }
                hash.update(png_bytes);
                let mut id = [0; 8];
                id.copy_from_slice(&hash.finalize()[..8]);
                u64::from_be_bytes(id) | (1 << 63)
            }
            _ => u64::from(kind.css_kind()),
        };
        Self {
            visible,
            shape_id,
            kind,
        }
    }

    pub fn shape_id(&self) -> u64 {
        self.shape_id
    }

    pub fn kind(&self) -> &CursorKind {
        &self.kind
    }
}

impl Default for CursorSnapshot {
    fn default() -> Self {
        Self::new(true, CursorKind::Default)
    }
}

pub trait CursorProvider: Send + Sync {
    fn snapshot(&self) -> CursorSnapshot;
}

#[derive(Default)]
pub struct SyntheticCursorProvider(Mutex<CursorSnapshot>);

impl SyntheticCursorProvider {
    pub fn set(&self, visible: bool, kind: CursorKind) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = CursorSnapshot::new(visible, kind);
    }
}

impl CursorProvider for SyntheticCursorProvider {
    fn snapshot(&self) -> CursorSnapshot {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

#[cfg(test)]
pub(crate) fn test_png() -> Bytes {
    // Opaque 3×2 black and white checkerboard.
    hex::decode(concat!(
        "89504e470d0a1a0a0000000d49484452000000030000000208020000001216f14d",
        "0000001349444154789c63606060f8ffff3f039c0292004ac908f8d298518d0000000049454e44ae426082"
    ))
    .unwrap()
    .into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identity_tracks_pixels_and_hotspot_independently_of_visibility() {
        let shape = |hotspot_x, png_bytes| CursorKind::CustomPng {
            width: 3,
            height: 2,
            hotspot_x,
            hotspot_y: 1,
            png_bytes,
        };
        let provider = SyntheticCursorProvider::default();
        provider.set(true, shape(0, test_png()));
        let id = provider.snapshot().shape_id();
        assert_ne!(id, 0);
        provider.set(false, shape(0, test_png()));
        assert_eq!(id, provider.snapshot().shape_id());
        assert!(!provider.snapshot().visible);
        provider.set(true, shape(1, test_png()));
        assert_ne!(id, provider.snapshot().shape_id());
        let mut pixels = test_png().to_vec();
        pixels[44] ^= 1;
        provider.set(true, shape(0, pixels.into()));
        assert_ne!(id, provider.snapshot().shape_id());
        for invalid in [shape(3, test_png()), shape(0, Bytes::new())] {
            provider.set(true, invalid);
            assert_eq!(provider.snapshot(), CursorSnapshot::default());
        }
    }
}
