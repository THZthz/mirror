use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::config::ResolutionScale;

pub mod power;

#[cfg(target_os = "macos")]
pub mod macos;

#[derive(Debug, Error)]
pub enum CaptureError {
    #[error("capture source not available on this platform")]
    UnsupportedPlatform,
    #[error("screen capture permission denied or unavailable: {0}")]
    PermissionDenied(String),
    #[error("capture stream error: {0}")]
    StreamFailed(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DisplayGeometry {
    pub display_id: u32,
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub logical_width: u32,
    pub logical_height: u32,
    pub scale_factor: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DisplayInfo {
    pub id: u32,
    pub name: String,
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub logical_width: u32,
    pub logical_height: u32,
    pub scale_factor: u32,
    pub is_main: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CaptureReconfigure {
    pub display_id: Option<u32>,
    pub scale: ResolutionScale,
    pub high_chroma_10bit: bool,
    pub capture_audio: bool,
}

/// Interleaved stereo 48 kHz f32 PCM samples captured from system audio.
#[derive(Debug, Clone)]
pub struct CapturedAudioPcm {
    pub timestamp_us: u64,
    pub sample_rate: u32,
    pub channels: u8,
    pub samples: Vec<f32>,
}

#[derive(Debug, Clone)]
pub enum FrameBuffer {
    /// BGRA8 pixel buffer used by synthetic and offscreen frame sources.
    BgraBytes { stride: u32, data: Vec<u8> },
    /// Zero-copy IOSurface-backed `CVPixelBuffer` delivered by ScreenCaptureKit on macOS.
    #[cfg(target_os = "macos")]
    PixelBuffer(macos::SendPixelBuffer),
}

#[derive(Debug, Clone)]
pub struct CapturedFrame {
    pub seq: u64,
    pub timestamp_us: u64,
    pub width: u32,
    pub height: u32,
    /// Set when re-submitting a stationary desktop frame after motion stops so text converges sharply.
    pub still_refresh: bool,
    pub buffer: FrameBuffer,
}

/// Abstracts desktop frame acquisition so ScreenCaptureKit can be swapped for SyntheticFrameSource in CI.
pub trait CaptureSource: Send {
    fn geometry(&self) -> DisplayGeometry;
    fn list_displays(&self) -> Vec<DisplayInfo>;
    fn next_frame(&mut self, timeout: Duration) -> Result<Option<CapturedFrame>, CaptureError>;
    fn drain_audio(&mut self) -> Vec<CapturedAudioPcm> {
        Vec::new()
    }
    fn reconfigure(&mut self, _req: CaptureReconfigure) -> Result<DisplayGeometry, CaptureError> {
        Ok(self.geometry())
    }
}

/// Counts fresh frames without recording any pixels. Still refreshes are not fresh captures.
#[derive(Default)]
pub struct CaptureObservation(Mutex<CaptureCounters>);

#[derive(Default)]
struct CaptureCounters {
    fresh_frames: u64,
    last_fresh: Option<Instant>,
}

#[derive(Debug, Serialize)]
pub struct CaptureStatus {
    pub fresh_frames: u64,
    pub last_fresh_age_ms: Option<u64>,
}

impl CaptureObservation {
    pub fn status(&self) -> CaptureStatus {
        let state = self.0.lock().expect("capture observation lock poisoned");
        CaptureStatus {
            fresh_frames: state.fresh_frames,
            last_fresh_age_ms: state.last_fresh.map(|t| t.elapsed().as_millis() as u64),
        }
    }
}

pub struct ObservedCapture {
    inner: Box<dyn CaptureSource>,
    observation: Arc<CaptureObservation>,
}

impl ObservedCapture {
    pub fn new(inner: Box<dyn CaptureSource>, observation: Arc<CaptureObservation>) -> Self {
        Self { inner, observation }
    }
}

impl CaptureSource for ObservedCapture {
    fn geometry(&self) -> DisplayGeometry {
        self.inner.geometry()
    }
    fn list_displays(&self) -> Vec<DisplayInfo> {
        self.inner.list_displays()
    }
    fn next_frame(&mut self, timeout: Duration) -> Result<Option<CapturedFrame>, CaptureError> {
        let frame = self.inner.next_frame(timeout)?;
        if frame.as_ref().is_some_and(|frame| !frame.still_refresh) {
            let mut state = self
                .observation
                .0
                .lock()
                .expect("capture observation lock poisoned");
            state.fresh_frames += 1;
            state.last_fresh = Some(Instant::now());
        }
        Ok(frame)
    }
    fn drain_audio(&mut self) -> Vec<CapturedAudioPcm> {
        self.inner.drain_audio()
    }
    fn reconfigure(&mut self, req: CaptureReconfigure) -> Result<DisplayGeometry, CaptureError> {
        self.inner.reconfigure(req)
    }
}

/// Deterministic in-memory frame generator for encoder and browser E2E tests (no TCC required).
pub struct SyntheticFrameSource {
    base_width: u32,
    base_height: u32,
    geometry: DisplayGeometry,
    seq: u64,
    fps: u32,
    pace: bool,
    capture_audio: bool,
    audio_phase: f32,
    last_frame_at: Option<std::time::Instant>,
    pending_audio: Vec<CapturedAudioPcm>,
}

impl SyntheticFrameSource {
    pub fn new(width: u32, height: u32, fps: u32) -> Self {
        Self {
            base_width: width,
            base_height: height,
            geometry: DisplayGeometry {
                display_id: 1,
                pixel_width: width,
                pixel_height: height,
                logical_width: width,
                logical_height: height,
                scale_factor: 1,
            },
            seq: 0,
            fps: fps.max(1),
            pace: false,
            capture_audio: false,
            audio_phase: 0.0,
            last_frame_at: None,
            pending_audio: Vec::new(),
        }
    }

    /// Enables real-time pacing at `fps` so live streaming sessions do not spin at unbounded speed.
    pub fn with_realtime_pacing(mut self, pace: bool) -> Self {
        self.pace = pace;
        self
    }
}

impl CaptureSource for SyntheticFrameSource {
    fn geometry(&self) -> DisplayGeometry {
        self.geometry
    }

    fn list_displays(&self) -> Vec<DisplayInfo> {
        vec![
            DisplayInfo {
                id: 1,
                name: "Synthetic Main Display".into(),
                pixel_width: self.base_width,
                pixel_height: self.base_height,
                logical_width: self.base_width,
                logical_height: self.base_height,
                scale_factor: 1,
                is_main: true,
            },
            DisplayInfo {
                id: 2,
                name: "Synthetic Secondary Display".into(),
                pixel_width: self.base_width,
                pixel_height: self.base_height,
                logical_width: self.base_width,
                logical_height: self.base_height,
                scale_factor: 1,
                is_main: false,
            },
        ]
    }

    fn drain_audio(&mut self) -> Vec<CapturedAudioPcm> {
        std::mem::take(&mut self.pending_audio)
    }

    fn reconfigure(&mut self, req: CaptureReconfigure) -> Result<DisplayGeometry, CaptureError> {
        if let Some(id) = req.display_id
            && (id == 1 || id == 2)
        {
            self.geometry.display_id = id;
        }
        self.geometry.pixel_width = req.scale.scale_even(self.base_width);
        self.geometry.pixel_height = req.scale.scale_even(self.base_height);
        self.capture_audio = req.capture_audio;
        if !self.capture_audio {
            self.pending_audio.clear();
        }
        Ok(self.geometry)
    }

    fn next_frame(&mut self, timeout: Duration) -> Result<Option<CapturedFrame>, CaptureError> {
        if self.pace {
            let interval = Duration::from_micros(1_000_000 / u64::from(self.fps));
            if let Some(prev) = self.last_frame_at {
                let elapsed = prev.elapsed();
                if elapsed < interval {
                    let wait = (interval - elapsed).min(timeout);
                    std::thread::sleep(wait);
                    if prev.elapsed() < interval {
                        return Ok(None);
                    }
                }
            }
            self.last_frame_at = Some(std::time::Instant::now());
        }

        let w = self.geometry.pixel_width;
        let h = self.geometry.pixel_height;
        let stride = w * 4;
        let mut data = vec![0u8; (stride * h) as usize];

        // Draw a moving gradient and crisp high-contrast bar so WebCodecs tests can assert non-blank frames.
        let shift = ((self.seq * 5) % w.max(1) as u64) as u32;
        let alt_tint = if self.geometry.display_id == 2 {
            0x80
        } else {
            0x30
        };
        for y in 0..h {
            let row_offset = (y * stride) as usize;
            let g = ((y * 255) / h.max(1)) as u8;
            for x in 0..w {
                let idx = row_offset + (x * 4) as usize;
                let bar = (x.wrapping_add(shift)) % 64 < 16;
                data[idx] = if bar {
                    0xF0
                } else {
                    ((x * 255) / w.max(1)) as u8
                };
                data[idx + 1] = if bar { 0xA0 } else { g };
                data[idx + 2] = if bar { 0x20 } else { alt_tint };
                data[idx + 3] = 0xFF;
            }
        }

        let seq = self.seq;
        self.seq += 1;
        let timestamp_us = seq * (1_000_000 / u64::from(self.fps));

        if self.capture_audio {
            // Emit one frame-duration of gentle 440 Hz stereo PCM at 48 kHz.
            let frames_per_video = (48_000 / self.fps.max(1)) as usize;
            let mut samples = Vec::with_capacity(frames_per_video * 2);
            let step = std::f32::consts::TAU * 440.0 / 48_000.0;
            for _ in 0..frames_per_video {
                let sample = (self.audio_phase.sin()) * 0.05;
                self.audio_phase = (self.audio_phase + step) % std::f32::consts::TAU;
                samples.push(sample);
                samples.push(sample);
            }
            self.pending_audio.push(CapturedAudioPcm {
                timestamp_us,
                sample_rate: 48_000,
                channels: 2,
                samples,
            });
        }

        Ok(Some(CapturedFrame {
            seq,
            timestamp_us,
            width: w,
            height: h,
            still_refresh: false,
            buffer: FrameBuffer::BgraBytes { stride, data },
        }))
    }
}
