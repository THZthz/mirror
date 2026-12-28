use std::panic::UnwindSafe;
use std::ptr;
use std::sync::{LazyLock, Mutex};

use bytes::Bytes;
use objc2::rc::{Retained, autoreleasepool};
use objc2::runtime::Sel;
use objc2::{AnyThread, ClassType, exception, msg_send, sel};
use objc2_app_kit::{
    NSBitmapImageFileType, NSBitmapImageRep, NSCursor, NSCursorFrameResizeDirections as Directions,
    NSCursorFrameResizePosition as Position, NSImage,
};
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
    last: Mutex<CursorKind>,
    custom: Mutex<Option<(Bitmap, Bytes)>>,
}

#[derive(PartialEq, Eq)]
struct Bitmap {
    width: u16,
    height: u16,
    pixels: Vec<u8>,
}

#[derive(PartialEq, Eq)]
struct CursorSignature {
    hotspot_x: u16,
    hotspot_y: u16,
    bitmap: Bitmap,
}

// WindowServer can return a fresh NSCursor wrapper for the same system shape.
static STANDARD_CURSORS: LazyLock<Vec<(CursorSignature, CursorKind)>> =
    LazyLock::new(standard_cursors);

impl CursorProvider for MacOsCursorProvider {
    fn snapshot(&self) -> CursorSnapshot {
        // The system-wide queries can be unavailable in a headless login session.
        #[allow(deprecated)]
        let visible = objc2_core_graphics::CGCursorIsVisible();
        let kind = autoreleasepool(|_| exception::catch(|| self.system_cursor()).ok().flatten());
        self.snapshot_from_sample(visible, kind)
    }
}

impl MacOsCursorProvider {
    fn snapshot_from_sample(&self, visible: bool, kind: Option<CursorKind>) -> CursorSnapshot {
        let mut last = self.last.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(kind) = kind {
            *last = kind;
        }
        CursorSnapshot::new(visible, last.clone())
    }

    fn system_cursor(&self) -> Option<CursorKind> {
        // currentCursor is process-local. This agent has no AppKit main run loop.
        NSCursor::class().class_method(sel!(currentSystemCursor))?;
        #[allow(deprecated)]
        let cursor = NSCursor::currentSystemCursor()?;
        let (signature, raster) = rasterize(&cursor)?;
        self.classify(signature, &STANDARD_CURSORS, || encode_png(&raster))
    }

    fn classify(
        &self,
        signature: CursorSignature,
        standards: &[(CursorSignature, CursorKind)],
        encode: impl FnOnce() -> Option<Bytes>,
    ) -> Option<CursorKind> {
        if let Some((_, kind)) = standards.iter().find(|(known, _)| *known == signature) {
            return Some(kind.clone());
        }
        let CursorSignature {
            hotspot_x,
            hotspot_y,
            bitmap,
        } = signature;
        let (width, height) = (bitmap.width, bitmap.height);
        let cached = self
            .custom
            .lock()
            .ok()?
            .as_ref()
            .filter(|(last, _)| *last == bitmap)
            .map(|(_, png)| png.clone());
        let png_bytes = match cached {
            Some(png) => png,
            None => {
                let png = encode()?;
                *self.custom.lock().ok()? = Some((bitmap, png.clone()));
                png
            }
        };
        Some(CursorKind::CustomPng {
            width,
            height,
            hotspot_x,
            hotspot_y,
            png_bytes,
        })
    }
}

type CursorGetter = fn() -> Option<Retained<NSCursor>>;

fn named_cursors(mut visit: impl FnMut(Sel, CursorKind, CursorGetter)) {
    macro_rules! named {
        ($name:ident, $kind:ident) => {
            visit(sel!($name), CursorKind::$kind, || {
                // SAFETY: These class getters return NSCursor, or nil without a display.
                unsafe { msg_send![NSCursor::class(), $name] }
            });
        };
    }
    named!(arrowCursor, Default);
    named!(IBeamCursor, Text);
    named!(IBeamCursorForVerticalLayout, Text);
    named!(pointingHandCursor, Pointer);
    named!(openHandCursor, Grab);
    named!(closedHandCursor, Grabbing);
    named!(crosshairCursor, Crosshair);
    named!(operationNotAllowedCursor, NotAllowed);
    named!(resizeLeftRightCursor, ResizeEW);
    named!(resizeLeftCursor, ResizeEW);
    named!(resizeRightCursor, ResizeEW);
    named!(columnResizeCursor, ResizeEW);
    named!(resizeUpDownCursor, ResizeNS);
    named!(resizeUpCursor, ResizeNS);
    named!(resizeDownCursor, ResizeNS);
    named!(rowResizeCursor, ResizeNS);
}

fn standard_signature(
    get: impl FnOnce() -> Option<Retained<NSCursor>> + UnwindSafe,
) -> Option<CursorSignature> {
    // A missing or unavailable cursor must not prevent matching the other shapes.
    exception::catch(|| {
        let cursor = get()?;
        Some(rasterize(&cursor)?.0)
    })
    .ok()
    .flatten()
}

fn standard_cursors() -> Vec<(CursorSignature, CursorKind)> {
    let mut table = Vec::new();
    named_cursors(|name, kind, get| {
        if NSCursor::class().class_method(name).is_some()
            && let Some(signature) = standard_signature(get)
        {
            table.push((signature, kind));
        }
    });

    if NSCursor::class()
        .class_method(sel!(frameResizeCursorFromPosition:inDirections:))
        .is_some()
    {
        for (position, kind) in [
            (Position::Left, CursorKind::ResizeEW),
            (Position::Right, CursorKind::ResizeEW),
            (Position::Top, CursorKind::ResizeNS),
            (Position::Bottom, CursorKind::ResizeNS),
            (Position::TopLeft, CursorKind::ResizeNWSE),
            (Position::BottomRight, CursorKind::ResizeNWSE),
            (Position::TopRight, CursorKind::ResizeNESW),
            (Position::BottomLeft, CursorKind::ResizeNESW),
        ] {
            for directions in [Directions::All, Directions::Inward, Directions::Outward] {
                if let Some(signature) = standard_signature(|| {
                    // SAFETY: The selector takes the two AppKit resize enums and returns NSCursor.
                    unsafe {
                        msg_send![NSCursor::class(), frameResizeCursorFromPosition: position, inDirections: directions]
                    }
                }) {
                    table.push((signature, kind.clone()));
                }
            }
        }
    }
    table
}

fn rasterize(cursor: &NSCursor) -> Option<(CursorSignature, CFRetained<CGImage>)> {
    // SAFETY: -image returns an NSImage. Accept nil even for a nonnull SDK declaration.
    let image: Option<Retained<NSImage>> = unsafe { msg_send![cursor, image] };
    let image = image?;
    let size = image.size();
    let hotspot = cursor.hotSpot();
    let (width, hotspot_x) = logical_axis(size.width, hotspot.x)?;
    let (height, hotspot_y) = logical_axis(size.height, hotspot.y)?;
    // SAFETY: AppKit accepts a null proposed rectangle and optional context and hints.
    let source =
        unsafe { image.CGImageForProposedRect_context_hints(ptr::null_mut(), None, None) }?;
    // Rasterize at one pixel per AppKit point, independent of the captured display's scale.
    let bitmap = bitmap_context(width, height)?;
    let rect = CGRect::new(CGPoint::ZERO, CGSize::new(width.into(), height.into()));
    CGContext::clear_rect(Some(&bitmap), rect);
    CGContext::set_interpolation_quality(Some(&bitmap), CGInterpolationQuality::High);
    CGContext::draw_image(Some(&bitmap), rect, Some(&source));
    let raster = CGBitmapContextCreateImage(Some(&bitmap))?;
    let provider = CGImage::data_provider(Some(&raster))?;
    let pixels = CGDataProvider::data(Some(&provider))?.to_vec();
    let signature = CursorSignature {
        hotspot_x,
        hotspot_y,
        bitmap: Bitmap {
            width,
            height,
            pixels,
        },
    };
    Some((signature, raster))
}

fn encode_png(raster: &CGImage) -> Option<Bytes> {
    // SAFETY: initWithCGImage: consumes the allocated receiver and takes a live CGImage.
    let rep: Option<Retained<NSBitmapImageRep>> =
        unsafe { msg_send![NSBitmapImageRep::alloc(), initWithCGImage: raster] };
    let rep = rep?;
    let props = NSDictionary::new();
    // SAFETY: An empty property dictionary requests the default PNG encoder settings.
    let data =
        unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &props) }?;
    if data.len() > MAX_CURSOR_BYTES {
        return None;
    }
    Some(Bytes::from(data.to_vec()))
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

    fn test_cursor(red: f64, hotspot_x: f64) -> Retained<NSCursor> {
        let context = bitmap_context(48, 32).unwrap();
        CGContext::set_rgb_fill_color(Some(&context), red, 0.25, 0.75, 1.0);
        CGContext::fill_rect(
            Some(&context),
            CGRect::new(CGPoint::ZERO, CGSize::new(48.0, 32.0)),
        );
        let source = CGBitmapContextCreateImage(Some(&context)).unwrap();
        let image =
            NSImage::initWithCGImage_size(NSImage::alloc(), &source, CGSize::new(24.0, 16.0));
        NSCursor::initWithImage_hotSpot(NSCursor::alloc(), &image, CGPoint::new(hotspot_x, 7.0))
    }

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
    fn standard_cursors_match_by_signature_without_encoding() {
        autoreleasepool(|_| {
            let provider = MacOsCursorProvider::default();
            let expected = [
                (sel!(arrowCursor), CursorKind::Default),
                (sel!(IBeamCursor), CursorKind::Text),
                (sel!(IBeamCursorForVerticalLayout), CursorKind::Text),
                (sel!(pointingHandCursor), CursorKind::Pointer),
                (sel!(openHandCursor), CursorKind::Grab),
                (sel!(closedHandCursor), CursorKind::Grabbing),
                (sel!(crosshairCursor), CursorKind::Crosshair),
                (sel!(operationNotAllowedCursor), CursorKind::NotAllowed),
                (sel!(resizeLeftRightCursor), CursorKind::ResizeEW),
                (sel!(resizeUpDownCursor), CursorKind::ResizeNS),
            ];
            let standards = &*STANDARD_CURSORS;
            let mut fixtures = Vec::new();
            named_cursors(|name, kind, get| {
                let Some(i) = expected.iter().position(|(s, _)| *s == name) else {
                    return;
                };
                // WindowServer supplies no standard cursors in a headless test session.
                let red = i as f64 / expected.len() as f64;
                fixtures.push((rasterize(&test_cursor(red, 4.0)).unwrap().0, kind));
                let (signature, _) = rasterize(&test_cursor(red, 4.0)).unwrap();
                let actual = provider.classify(signature, &fixtures, || panic!("encoded {name:?}"));
                assert_eq!(actual.as_ref(), Some(&expected[i].1));
                if NSCursor::class().class_method(name).is_some()
                    && let Some(signature) = standard_signature(get)
                {
                    let actual =
                        provider.classify(signature, standards, || panic!("encoded {name:?}"));
                    assert_eq!(actual.as_ref(), Some(&expected[i].1));
                }
            });
            assert_eq!(fixtures.len(), expected.len());
            assert!(provider.custom.lock().unwrap().is_none());
        });
    }

    #[test]
    fn custom_pixels_or_hotspot_use_a_cached_logical_size_png() {
        autoreleasepool(|_| {
            let provider = MacOsCursorProvider::default();
            let standards = [(
                rasterize(&test_cursor(0.5, 4.0)).unwrap().0,
                CursorKind::Text,
            )];
            let classify = |red, x| {
                let (signature, raster) = rasterize(&test_cursor(red, x)).unwrap();
                let kind = provider
                    .classify(signature, &standards, || encode_png(&raster))
                    .unwrap();
                let CursorKind::CustomPng {
                    width,
                    height,
                    hotspot_x,
                    hotspot_y,
                    png_bytes,
                } = kind
                else {
                    panic!("expected a custom cursor");
                };
                assert_eq!((width, height, hotspot_x, hotspot_y), (24, 16, x as u16, 7));
                assert!(crate::cursor::valid_cursor_png(
                    width, height, hotspot_x, hotspot_y, &png_bytes
                ));
                png_bytes
            };
            let png = classify(0.5, 5.0);
            assert_eq!(classify(0.5, 6.0).as_ptr(), png.as_ptr());
            assert_ne!(classify(1.0, 4.0), png);
        });
    }

    #[test]
    fn missing_samples_retain_the_last_shape_and_update_visibility() {
        let provider = MacOsCursorProvider::default();
        assert_eq!(
            provider.snapshot_from_sample(true, None),
            CursorSnapshot::default()
        );
        let text = provider.snapshot_from_sample(true, Some(CursorKind::Text));
        assert_eq!(provider.snapshot_from_sample(true, None), text);
        assert_eq!(
            provider.snapshot_from_sample(false, None),
            CursorSnapshot::new(false, CursorKind::Text)
        );
        assert_eq!(provider.snapshot_from_sample(true, None), text);
        assert_eq!(
            provider.snapshot_from_sample(true, Some(CursorKind::Default)),
            CursorSnapshot::default()
        );
        let custom = provider.snapshot_from_sample(
            true,
            Some(CursorKind::CustomPng {
                width: 3,
                height: 2,
                hotspot_x: 1,
                hotspot_y: 0,
                png_bytes: crate::cursor::test_png(),
            }),
        );
        assert_eq!(provider.snapshot_from_sample(true, None), custom);
    }
}
