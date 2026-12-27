use std::ptr;
use std::sync::Mutex;

use bytes::Bytes;
use objc2::rc::{Retained, autoreleasepool};
use objc2::{AnyThread, ClassType, exception, msg_send, sel};
use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSCursor, NSImage};
use objc2_core_foundation::{CFRetained, CGPoint, CGRect, CGSize};
use objc2_core_graphics::{
    CGBitmapContextCreate, CGBitmapContextCreateImage, CGColorSpace, CGContext, CGDataProvider,
    CGImage, CGImageAlphaInfo, CGInterpolationQuality,
};
use objc2_foundation::NSDictionary;

use super::{CursorKind, CursorProvider, CursorSnapshot, MAX_CURSOR_BYTES, MAX_CURSOR_DIMENSION};

/// Only owned pixel data leaves the sampling thread's autorelease pool.
#[derive(Default)]
pub struct MacOsCursorProvider {
    bitmap: Mutex<Option<CachedBitmap>>,
}

struct CachedBitmap {
    width: u16,
    height: u16,
    pixels: Vec<u8>,
    png: Bytes,
}

impl CursorProvider for MacOsCursorProvider {
    fn snapshot(&self) -> CursorSnapshot {
        // The system-wide queries can be unavailable in a headless login session.
        #[allow(deprecated)]
        let visible = objc2_core_graphics::CGCursorIsVisible();
        let kind = autoreleasepool(|_| exception::catch(|| self.system_cursor()).ok().flatten());
        CursorSnapshot::new(visible, kind.unwrap_or_default())
    }
}

impl MacOsCursorProvider {
    fn system_cursor(&self) -> Option<CursorKind> {
        // currentCursor is process-local. This agent has no AppKit main run loop.
        NSCursor::class().class_method(sel!(currentSystemCursor))?;
        #[allow(deprecated)]
        let cursor = NSCursor::currentSystemCursor()?;
        // SAFETY: -image returns an NSImage. Accept nil even for a nonnull SDK declaration.
        let image: Option<Retained<NSImage>> = unsafe { msg_send![&*cursor, image] };
        let image = image?;
        let size = image.size();
        let hotspot = cursor.hotSpot();
        let (width, hotspot_x) = logical_axis(size.width, hotspot.x)?;
        let (height, hotspot_y) = logical_axis(size.height, hotspot.y)?;
        // SAFETY: AppKit accepts a null proposed rectangle and optional context and hints.
        let source =
            unsafe { image.CGImageForProposedRect_context_hints(ptr::null_mut(), None, None) }?;
        let png_bytes = self.logical_png(&source, width, height)?;
        Some(CursorKind::CustomPng {
            width,
            height,
            hotspot_x,
            hotspot_y,
            png_bytes,
        })
    }

    fn logical_png(&self, source: &CGImage, width: u16, height: u16) -> Option<Bytes> {
        // Rasterize at one pixel per AppKit point, independent of the captured display's scale.
        let bitmap = bitmap_context(width, height)?;
        let rect = CGRect::new(CGPoint::ZERO, CGSize::new(width.into(), height.into()));
        CGContext::clear_rect(Some(&bitmap), rect);
        CGContext::set_interpolation_quality(Some(&bitmap), CGInterpolationQuality::High);
        CGContext::draw_image(Some(&bitmap), rect, Some(source));
        let raster = CGBitmapContextCreateImage(Some(&bitmap))?;
        let provider = CGImage::data_provider(Some(&raster))?;
        let pixels = CGDataProvider::data(Some(&provider))?.to_vec();
        if let Some(last) = self.bitmap.lock().ok()?.as_ref()
            && (last.width, last.height) == (width, height)
            && last.pixels == pixels
        {
            return Some(last.png.clone());
        }

        // SAFETY: initWithCGImage: consumes the allocated receiver and takes a live CGImage.
        let rep: Option<Retained<NSBitmapImageRep>> =
            unsafe { msg_send![NSBitmapImageRep::alloc(), initWithCGImage: &*raster] };
        let rep = rep?;
        let props = NSDictionary::new();
        // SAFETY: An empty property dictionary requests the default PNG encoder settings.
        let data =
            unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &props) }?;
        if data.len() > MAX_CURSOR_BYTES {
            return None;
        }
        let png = Bytes::from(data.to_vec());
        *self.bitmap.lock().ok()? = Some(CachedBitmap {
            width,
            height,
            pixels,
            png: png.clone(),
        });
        Some(png)
    }
}

fn logical_axis(size: f64, hotspot: f64) -> Option<(u16, u16)> {
    if !(1.0..=f64::from(MAX_CURSOR_DIMENSION)).contains(&size) || !hotspot.is_finite() {
        return None;
    }
    let pixels = size.round() as u16;
    Some((pixels, (hotspot.round() as u16).min(pixels - 1)))
}

fn bitmap_context(width: u16, height: u16) -> Option<CFRetained<CGContext>> {
    let space = CGColorSpace::new_device_rgb()?;
    // SAFETY: CoreGraphics allocates and owns the RGBA backing store for a null data pointer.
    unsafe {
        CGBitmapContextCreate(
            ptr::null_mut(),
            width.into(),
            height.into(),
            8,
            usize::from(width) * 4,
            Some(&space),
            CGImageAlphaInfo::PremultipliedLast.0,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn logical_bounds_and_hotspots_are_finite_and_inside_the_image() {
        assert_eq!(logical_axis(16.0, 3.6), Some((16, 4)));
        assert_eq!(logical_axis(16.0, 16.0), Some((16, 15)));
        assert_eq!(logical_axis(16.0, f64::NAN), None);
        for invalid in [0.0, -1.0, 129.0, f64::INFINITY, f64::NAN] {
            assert_eq!(logical_axis(invalid, 0.0), None);
        }
    }

    #[test]
    fn hidpi_bitmap_is_encoded_at_logical_size_and_reused() {
        autoreleasepool(|_| {
            let context = bitmap_context(48, 32).unwrap();
            let source = CGBitmapContextCreateImage(Some(&context)).unwrap();
            let provider = MacOsCursorProvider::default();
            let png = provider.logical_png(&source, 24, 16).unwrap();
            assert!(crate::cursor::valid_cursor_png(24, 16, 4, 7, &png));
            let again = provider.logical_png(&source, 24, 16).unwrap();
            assert_eq!(again.as_ptr(), png.as_ptr());
        });
    }
}
