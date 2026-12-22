use bytes::Bytes;
use thiserror::Error;

use crate::config::{DEFAULT_BITRATE_KBPS, DEFAULT_FPS, DEFAULT_MAX_BITRATE_KBPS};

#[derive(Debug, Error)]
pub enum EncodeError {
    #[error("video encoder not implemented yet")]
    Unimplemented,
    #[error("VideoToolbox error status: {0}")]
    VideoToolbox(i32),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VideoCodec {
    H264,
    Hevc,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EncoderConfig {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub max_bitrate_kbps: u32,
    pub codec: VideoCodec,
    /// Allow Apple software encoder fallback on virtualized macOS CI runners.
    pub allow_software_fallback: bool,
}

impl EncoderConfig {
    pub fn default_h264(width: u32, height: u32) -> Self {
        Self {
            width,
            height,
            fps: DEFAULT_FPS,
            bitrate_kbps: DEFAULT_BITRATE_KBPS,
            max_bitrate_kbps: DEFAULT_MAX_BITRATE_KBPS,
            codec: VideoCodec::H264,
            allow_software_fallback: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct EncodedFrame {
    pub timestamp_us: u64,
    pub keyframe: bool,
    pub data: Bytes,
}

pub trait VideoEncoder: Send {
    fn request_keyframe(&mut self);
    fn update_bitrate(&mut self, avg_kbps: u32, max_kbps: u32) -> Result<(), EncodeError>;
}
