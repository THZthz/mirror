use std::collections::VecDeque;
use std::ffi::c_void;
use std::ptr::NonNull;

use bytes::Bytes;
use objc2_audio_toolbox::{
    AudioConverterDispose, AudioConverterFillComplexBuffer, AudioConverterNew, AudioConverterRef,
    AudioConverterSetProperty, kAudioConverterEncodeBitRate,
};
use objc2_core_audio_types::{
    AudioBuffer, AudioBufferList, AudioStreamBasicDescription, AudioStreamPacketDescription,
    kAudioFormatFlagIsFloat, kAudioFormatFlagIsPacked, kAudioFormatLinearPCM, kAudioFormatOpus,
};

use super::{AudioEncoder, AudioError, EncodedAudioFrame, OPUS_FRAME_SAMPLES};

const MAX_OPUS_PACKET_BYTES: usize = 4096;

/// Native macOS AudioToolbox (`AudioConverter`) Opus encoder using zero external libraries.
pub struct AudioToolboxOpusEncoder {
    converter: AudioConverterRef,
    sample_rate: u32,
    channels: u8,
    pcm_queue: VecDeque<f32>,
    next_timestamp_us: Option<u64>,
    output_scratch: Vec<u8>,
}

// SAFETY: AudioConverterRef is owned exclusively by this encoder and used serially on one thread.
unsafe impl Send for AudioToolboxOpusEncoder {}

struct FillInputContext {
    data: *const f32,
    num_frames: u32,
    channels: u32,
    consumed: bool,
}

unsafe extern "C-unwind" fn input_data_proc(
    _converter: AudioConverterRef,
    io_number_data_packets: NonNull<u32>,
    mut io_data: NonNull<AudioBufferList>,
    _out_data_packet_description: *mut *mut AudioStreamPacketDescription,
    in_user_data: *mut c_void,
) -> i32 {
    if in_user_data.is_null() {
        unsafe {
            *io_number_data_packets.as_ptr() = 0;
        }
        return -50;
    }
    let ctx = unsafe { &mut *(in_user_data as *mut FillInputContext) };
    if ctx.consumed {
        unsafe {
            *io_number_data_packets.as_ptr() = 0;
        }
        return 0;
    }
    ctx.consumed = true;

    let byte_size = ctx.num_frames * ctx.channels * (std::mem::size_of::<f32>() as u32);
    unsafe {
        *io_number_data_packets.as_ptr() = ctx.num_frames;
        let abl = io_data.as_mut();
        abl.mNumberBuffers = 1;
        abl.mBuffers[0].mNumberChannels = ctx.channels;
        abl.mBuffers[0].mDataByteSize = byte_size;
        abl.mBuffers[0].mData = ctx.data as *mut c_void;
    }
    0
}

impl AudioToolboxOpusEncoder {
    pub fn new(sample_rate: u32, channels: u8, bitrate_bps: u32) -> Result<Self, AudioError> {
        let ch = u32::from(channels.max(1));
        let bytes_per_frame = ch * (std::mem::size_of::<f32>() as u32);

        let src_desc = AudioStreamBasicDescription {
            mSampleRate: f64::from(sample_rate),
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
            mBytesPerPacket: bytes_per_frame,
            mFramesPerPacket: 1,
            mBytesPerFrame: bytes_per_frame,
            mChannelsPerFrame: ch,
            mBitsPerChannel: 32,
            mReserved: 0,
        };

        let dst_desc = AudioStreamBasicDescription {
            mSampleRate: f64::from(sample_rate),
            mFormatID: kAudioFormatOpus,
            mFormatFlags: 0,
            mBytesPerPacket: 0,
            mFramesPerPacket: OPUS_FRAME_SAMPLES as u32,
            mBytesPerFrame: 0,
            mChannelsPerFrame: ch,
            mBitsPerChannel: 0,
            mReserved: 0,
        };

        let mut converter: AudioConverterRef = std::ptr::null_mut();
        let status = unsafe {
            AudioConverterNew(
                NonNull::from(&src_desc),
                NonNull::from(&dst_desc),
                NonNull::from(&mut converter),
            )
        };
        if status != 0 || converter.is_null() {
            return Err(AudioError::AudioToolbox(status));
        }

        let bitrate = bitrate_bps;
        let _ = unsafe {
            AudioConverterSetProperty(
                converter,
                kAudioConverterEncodeBitRate,
                std::mem::size_of::<u32>() as u32,
                NonNull::from(&bitrate).cast::<c_void>(),
            )
        };

        Ok(Self {
            converter,
            sample_rate,
            channels,
            pcm_queue: VecDeque::with_capacity(OPUS_FRAME_SAMPLES * (ch as usize) * 4),
            next_timestamp_us: None,
            output_scratch: vec![0u8; MAX_OPUS_PACKET_BYTES],
        })
    }

    fn encode_one_packet(&mut self, frame_pcm: &[f32], timestamp_us: u64) -> Result<Option<EncodedAudioFrame>, AudioError> {
        let mut ctx = FillInputContext {
            data: frame_pcm.as_ptr(),
            num_frames: OPUS_FRAME_SAMPLES as u32,
            channels: u32::from(self.channels),
            consumed: false,
        };

        let mut out_packets: u32 = 1;
        let mut out_list = AudioBufferList {
            mNumberBuffers: 1,
            mBuffers: [AudioBuffer {
                mNumberChannels: u32::from(self.channels),
                mDataByteSize: self.output_scratch.len() as u32,
                mData: self.output_scratch.as_mut_ptr().cast::<c_void>(),
            }],
        };
        let mut packet_desc = AudioStreamPacketDescription {
            mStartOffset: 0,
            mVariableFramesInPacket: 0,
            mDataByteSize: 0,
        };

        let status = unsafe {
            AudioConverterFillComplexBuffer(
                self.converter,
                Some(input_data_proc),
                (&mut ctx as *mut FillInputContext).cast::<c_void>(),
                NonNull::from(&mut out_packets),
                NonNull::from(&mut out_list),
                &mut packet_desc,
            )
        };
        if status != 0 {
            return Err(AudioError::AudioToolbox(status));
        }
        if out_packets == 0 {
            return Ok(None);
        }

        let byte_len = if packet_desc.mDataByteSize > 0 {
            packet_desc.mDataByteSize as usize
        } else {
            out_list.mBuffers[0].mDataByteSize as usize
        };
        if byte_len == 0 || byte_len > self.output_scratch.len() {
            return Ok(None);
        }

        Ok(Some(EncodedAudioFrame {
            timestamp_us,
            channels: self.channels,
            sample_rate_khz: (self.sample_rate / 1_000) as u8,
            data: Bytes::copy_from_slice(&self.output_scratch[..byte_len]),
        }))
    }
}

impl AudioEncoder for AudioToolboxOpusEncoder {
    fn encode_interleaved_f32(
        &mut self,
        samples: &[f32],
        timestamp_us: u64,
    ) -> Result<Vec<EncodedAudioFrame>, AudioError> {
        if self.next_timestamp_us.is_none() {
            self.next_timestamp_us = Some(timestamp_us);
        }
        self.pcm_queue.extend(samples.iter().copied());

        let samples_per_packet = OPUS_FRAME_SAMPLES * usize::from(self.channels);
        let packet_duration_us =
            (OPUS_FRAME_SAMPLES as u64) * 1_000_000 / u64::from(self.sample_rate.max(1));

        let mut encoded = Vec::new();
        let mut frame_buf = vec![0f32; samples_per_packet];

        while self.pcm_queue.len() >= samples_per_packet {
            for slot in &mut frame_buf {
                *slot = self.pcm_queue.pop_front().unwrap_or(0.0);
            }
            let ts = self.next_timestamp_us.unwrap_or(timestamp_us);
            self.next_timestamp_us = Some(ts + packet_duration_us);
            if let Some(pkt) = self.encode_one_packet(&frame_buf, ts)? {
                encoded.push(pkt);
            }
        }

        Ok(encoded)
    }
}

impl Drop for AudioToolboxOpusEncoder {
    fn drop(&mut self) {
        if !self.converter.is_null() {
            unsafe {
                let _ = AudioConverterDispose(self.converter);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_48khz_stereo_pcm_to_valid_opus_packets() {
        let mut encoder =
            AudioToolboxOpusEncoder::new(48_000, 2, 96_000).expect("create Opus AudioConverter");

        // Feed 3 * 20 ms = 60 ms of a 440 Hz stereo sine wave.
        let total_frames = OPUS_FRAME_SAMPLES * 3;
        let mut pcm = Vec::with_capacity(total_frames * 2);
        for i in 0..total_frames {
            let s = (i as f32 * std::f32::consts::TAU * 440.0 / 48_000.0).sin() * 0.25;
            pcm.push(s);
            pcm.push(s);
        }

        let packets = encoder
            .encode_interleaved_f32(&pcm, 1_000)
            .expect("encode Opus packets");
        assert!(
            packets.len() >= 2,
            "expected at least 2 Opus packets from 60 ms PCM, got {}",
            packets.len()
        );
        for pkt in &packets {
            assert_eq!(pkt.channels, 2);
            assert_eq!(pkt.sample_rate_khz, 48);
            assert!(!pkt.data.is_empty(), "Opus packet must be non-empty");
        }
    }
}
