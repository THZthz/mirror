use std::time::Duration;

use thiserror::Error;

#[derive(Debug, Error)]
pub enum CaptureError {
    #[error("capture source not implemented yet")]
    Unimplemented,
    #[error("screen capture permission denied or unavailable: {0}")]
    PermissionDenied(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DisplayGeometry {
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub logical_width: u32,
    pub logical_height: u32,
    pub scale_factor: u32,
}

#[derive(Debug, Clone)]
pub struct CapturedFrame {
    pub seq: u64,
    pub timestamp_us: u64,
    pub width: u32,
    pub height: u32,
    pub stride: u32,
    /// BGRA pixel payload for synthetic/offscreen sources; ScreenCaptureKit uses zero-copy CVPixelBuffer.
    pub data: Vec<u8>,
}

/// Abstracts desktop frame acquisition so ScreenCaptureKit can be swapped for SyntheticFrameSource in CI.
pub trait CaptureSource: Send {
    fn geometry(&self) -> DisplayGeometry;
    fn next_frame(&mut self, timeout: Duration) -> Result<Option<CapturedFrame>, CaptureError>;
}

/// Deterministic in-memory frame generator for Tier 2 encoder and Playwright E2E tests (no TCC required).
pub struct SyntheticFrameSource {
    geometry: DisplayGeometry,
    seq: u64,
    fps: u32,
}

impl SyntheticFrameSource {
    pub fn new(width: u32, height: u32, fps: u32) -> Self {
        Self {
            geometry: DisplayGeometry {
                pixel_width: width,
                pixel_height: height,
                logical_width: width,
                logical_height: height,
                scale_factor: 1,
            },
            seq: 0,
            fps: fps.max(1),
        }
    }
}

impl CaptureSource for SyntheticFrameSource {
    fn geometry(&self) -> DisplayGeometry {
        self.geometry
    }

    fn next_frame(&mut self, _timeout: Duration) -> Result<Option<CapturedFrame>, CaptureError> {
        let w = self.geometry.pixel_width;
        let h = self.geometry.pixel_height;
        let stride = w * 4;
        let mut data = vec![0u8; (stride * h) as usize];
        let shade = ((self.seq * 7) % 255) as u8;
        for px in data.as_chunks_mut::<4>().0 {
            px[0] = shade;
            px[1] = 0x40;
            px[2] = 0x20;
            px[3] = 0xFF;
        }
        let seq = self.seq;
        self.seq += 1;
        Ok(Some(CapturedFrame {
            seq,
            timestamp_us: seq * (1_000_000 / u64::from(self.fps)),
            width: w,
            height: h,
            stride,
            data,
        }))
    }
}
