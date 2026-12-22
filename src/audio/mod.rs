use bytes::Bytes;
use thiserror::Error;

#[cfg(target_os = "macos")]
pub mod opus_macos;

pub const AUDIO_SAMPLE_RATE: u32 = 48_000;
pub const AUDIO_CHANNELS: u8 = 2;
/// 20 ms Opus frame at 48 kHz = 960 PCM frames per channel.
pub const OPUS_FRAME_SAMPLES: usize = 960;

#[derive(Debug, Error)]
pub enum AudioError {
    #[error("audio encoder not available on this platform")]
    UnsupportedPlatform,
    #[error("AudioToolbox error status: {0}")]
    AudioToolbox(i32),
}

#[derive(Debug, Clone)]
pub struct EncodedAudioFrame {
    pub timestamp_us: u64,
    pub channels: u8,
    pub sample_rate_khz: u8,
    pub data: Bytes,
}

/// Real-time 48 kHz stereo PCM -> Opus packet encoder.
pub trait AudioEncoder: Send {
    fn encode_interleaved_f32(
        &mut self,
        samples: &[f32],
        timestamp_us: u64,
    ) -> Result<Vec<EncodedAudioFrame>, AudioError>;
}

pub fn create_platform_opus_encoder() -> Result<Box<dyn AudioEncoder>, AudioError> {
    #[cfg(target_os = "macos")]
    {
        Ok(Box::new(opus_macos::AudioToolboxOpusEncoder::new(
            AUDIO_SAMPLE_RATE,
            AUDIO_CHANNELS,
            96_000,
        )?))
    }

    #[cfg(not(target_os = "macos"))]
    {
        Err(AudioError::UnsupportedPlatform)
    }
}
