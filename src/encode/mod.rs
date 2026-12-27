use bytes::{Bytes, BytesMut};
use thiserror::Error;

use crate::capture::CapturedFrame;
use crate::config::{DEFAULT_BITRATE_KBPS, DEFAULT_FPS, DEFAULT_MAX_BITRATE_KBPS};
use crate::protocol::VIDEO_FRAME_HEADER_LEN;

#[cfg(target_os = "macos")]
pub mod videotoolbox;

#[derive(Debug, Error)]
pub enum EncodeError {
    #[error("video encoder not available on this platform")]
    UnsupportedPlatform,
    #[error("encoder has been flushed")]
    Closed,
    #[error("timed out waiting for a video encoder slot")]
    Timeout,
    #[error("encoder did not produce the requested {0:?} profile")]
    UnsupportedProfile(VideoCodec),
    #[error("invalid compressed video sample")]
    InvalidSample,
    #[error("invalid video dimensions: {width}x{height}")]
    InvalidDimensions { width: u32, height: u32 },
    #[error("VideoToolbox error status: {0}")]
    VideoToolbox(i32),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VideoCodec {
    H264,
    Hevc420,
    Hevc422,
    HevcMain10,
    /// HEVC Main 4:4:4 10. Both depths share wire ID 4 and carry the depth in the SPS.
    Hevc444,
    Hevc444EightBit,
}

impl VideoCodec {
    pub fn to_wire(self) -> u8 {
        match self {
            Self::H264 => 0,
            Self::Hevc420 => 1,
            Self::Hevc422 => 2,
            Self::HevcMain10 => 3,
            Self::Hevc444 | Self::Hevc444EightBit => 4,
        }
    }

    pub fn from_wire(value: u8) -> Option<Self> {
        match value {
            0 => Some(Self::H264),
            1 => Some(Self::Hevc420),
            2 => Some(Self::Hevc422),
            3 => Some(Self::HevcMain10),
            4 => Some(Self::Hevc444),
            _ => None,
        }
    }

    pub fn hevc_rext_profile(codec_string: &str) -> Option<Self> {
        if !codec_string.starts_with("hvc1.4.") {
            return None;
        }
        let constraints = u8::from_str_radix(codec_string.split('.').nth(4)?, 16).ok()?;
        match constraints & 0x0f {
            0x0c => Some(Self::Hevc444),
            0x0d => Some(Self::Hevc422),
            0x0e => Some(Self::Hevc444EightBit),
            _ => None,
        }
    }

    pub fn is_hevc(self) -> bool {
        self != Self::H264
    }

    /// Returns an ordered fallback chain ending in `H264`.
    pub fn fallback_chain(self) -> Vec<Self> {
        match self {
            Self::Hevc444 => vec![
                Self::Hevc444,
                Self::Hevc444EightBit,
                Self::Hevc422,
                Self::Hevc420,
                Self::H264,
            ],
            Self::Hevc444EightBit => vec![
                Self::Hevc444EightBit,
                Self::Hevc422,
                Self::Hevc420,
                Self::H264,
            ],
            Self::HevcMain10 => vec![Self::HevcMain10, Self::Hevc420, Self::H264],
            Self::Hevc422 => vec![Self::Hevc422, Self::Hevc420, Self::H264],
            Self::Hevc420 => vec![Self::Hevc420, Self::H264],
            Self::H264 => vec![Self::H264],
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CodecPreference {
    #[default]
    Auto,
    H264,
    Hevc420,
    Hevc422,
    HevcMain10,
    Hevc444,
}

impl CodecPreference {
    pub fn to_wire(self) -> u8 {
        match self {
            Self::Auto => 0,
            Self::H264 => 1,
            Self::Hevc420 => 2,
            Self::Hevc422 => 3,
            Self::HevcMain10 => 4,
            Self::Hevc444 => 5,
        }
    }

    pub fn from_wire(value: u8) -> Option<Self> {
        match value {
            0 => Some(Self::Auto),
            1 => Some(Self::H264),
            2 => Some(Self::Hevc420),
            3 => Some(Self::Hevc422),
            4 => Some(Self::HevcMain10),
            5 => Some(Self::Hevc444),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EncoderConfig {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub max_bitrate_kbps: u32,
    pub codec: VideoCodec,
    pub max_allowed_frame_qp: Option<i32>,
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
            max_allowed_frame_qp: None,
            allow_software_fallback: false,
        }
    }
}

/// Annex-B payload with space for the transport header outside the visible slice.
#[derive(Debug, Clone)]
pub struct AnnexB(BytesMut);

impl AnnexB {
    fn with_capacity(payload_len: usize) -> Self {
        let mut buf = BytesMut::with_capacity(VIDEO_FRAME_HEADER_LEN + payload_len);
        buf.resize(VIDEO_FRAME_HEADER_LEN, 0);
        Self(buf)
    }

    pub(crate) fn into_buffer(self) -> BytesMut {
        self.0
    }
}

impl From<Bytes> for AnnexB {
    fn from(payload: Bytes) -> Self {
        let mut data = Self::with_capacity(payload.len());
        data.0.extend_from_slice(&payload);
        data
    }
}

impl std::ops::Deref for AnnexB {
    type Target = [u8];

    fn deref(&self) -> &[u8] {
        &self.0[VIDEO_FRAME_HEADER_LEN..]
    }
}

#[derive(Debug, Clone)]
pub struct EncodedFrame {
    pub timestamp_us: u64,
    pub keyframe: bool,
    pub codec_config: bool,
    pub data: AnnexB,
}

pub trait VideoEncoder: Send {
    /// Submit without waiting for this frame, returning any completed output.
    fn submit(&mut self, frame: &CapturedFrame) -> Result<Vec<EncodedFrame>, EncodeError>;
    fn drain_ready(&mut self) -> Result<Vec<EncodedFrame>, EncodeError>;
    fn has_pending(&self) -> bool;
    fn last_encode_duration(&self) -> std::time::Duration;
    /// Synchronous entry point for callers requiring output through the submitted frame.
    fn encode(&mut self, frame: &CapturedFrame) -> Result<Vec<EncodedFrame>, EncodeError>;
    /// Finish all outstanding work and close the session. Repeated calls are safe.
    fn flush(&mut self) -> Result<Vec<EncodedFrame>, EncodeError>;
    fn request_keyframe(&mut self);
    fn update_fps(&mut self, fps: u32) -> Result<(), EncodeError>;
    fn bitrates(&self) -> (u32, u32);
    fn update_bitrate(&mut self, avg_kbps: u32, max_kbps: u32) -> Result<(), EncodeError>;
    fn codec(&self) -> VideoCodec;
    fn codec_string(&self) -> String;
}

/// Try the requested profile and its hardware fallbacks in order.
pub fn create_platform_encoder_with_fallback(
    mut config: EncoderConfig,
) -> Result<Box<dyn VideoEncoder>, EncodeError> {
    let mut last_err = EncodeError::UnsupportedPlatform;
    for codec in config.codec.fallback_chain() {
        config.codec = codec;
        match create_platform_encoder(config) {
            Ok(encoder) => return Ok(encoder),
            Err(err) => {
                tracing::warn!(?codec, error = %err, "encoder profile unavailable; trying fallback");
                last_err = err;
            }
        }
    }
    Err(last_err)
}

pub fn create_platform_encoder(config: EncoderConfig) -> Result<Box<dyn VideoEncoder>, EncodeError> {
    #[cfg(target_os = "macos")]
    {
        Ok(Box::new(videotoolbox::VideoToolboxEncoder::new(config)?))
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = config;
        Err(EncodeError::UnsupportedPlatform)
    }
}
