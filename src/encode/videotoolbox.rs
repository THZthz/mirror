use std::ffi::c_void;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use bytes::BytesMut;
use objc2_core_foundation::{
    CFArray, CFBoolean, CFDictionary, CFNumber, CFRetained, CFString, CFType,
};
use objc2_core_media::{
    CMBlockBuffer, CMFormatDescription, CMSampleBuffer, CMTime, CMTimeFlags,
    CMVideoFormatDescriptionGetH264ParameterSetAtIndex,
    CMVideoFormatDescriptionGetHEVCParameterSetAtIndex, kCMFormatDescriptionExtension_ColorPrimaries,
    kCMFormatDescriptionExtension_FullRangeVideo, kCMFormatDescriptionExtension_TransferFunction,
    kCMFormatDescriptionExtension_YCbCrMatrix, kCMVideoCodecType_H264, kCMVideoCodecType_HEVC,
};
use objc2_core_video::{
    CVPixelBuffer, CVPixelBufferCreate, CVPixelBufferGetBaseAddress, CVPixelBufferGetBytesPerRow,
    CVPixelBufferLockBaseAddress, CVPixelBufferLockFlags, CVPixelBufferUnlockBaseAddress,
    kCVImageBufferColorPrimaries_ITU_R_709_2, kCVImageBufferTransferFunction_ITU_R_709_2,
    kCVImageBufferTransferFunction_sRGB, kCVImageBufferYCbCrMatrix_ITU_R_709_2,
    kCVPixelFormatType_32BGRA,
};
use objc2_video_toolbox::{
    VTCompressionSession, VTEncodeInfoFlags, VTSessionCopyProperty, VTSessionSetProperty,
    kVTCompressionPropertyKey_AllowFrameReordering, kVTCompressionPropertyKey_AverageBitRate,
    kVTCompressionPropertyKey_ColorPrimaries, kVTCompressionPropertyKey_DataRateLimits,
    kVTCompressionPropertyKey_ExpectedFrameRate, kVTCompressionPropertyKey_H264EntropyMode,
    kVTCompressionPropertyKey_MaxFrameDelayCount, kVTCompressionPropertyKey_MaxKeyFrameInterval,
    kVTCompressionPropertyKey_ProfileLevel, kVTCompressionPropertyKey_RealTime,
    kVTCompressionPropertyKey_TransferFunction, kVTCompressionPropertyKey_YCbCrMatrix,
    kVTEncodeFrameOptionKey_ForceKeyFrame, kVTH264EntropyMode_CABAC,
    kVTProfileLevel_H264_High_AutoLevel, kVTProfileLevel_HEVC_Main42210_AutoLevel,
    kVTProfileLevel_HEVC_Main_AutoLevel,
    kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder,
    kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder,
};
use tracing::{debug, info, warn};

use super::{AnnexB, EncodeError, EncodedFrame, EncoderConfig, VideoCodec, VideoEncoder};
use crate::capture::{CapturedFrame, FrameBuffer};

const ANNEX_B_START_CODE: [u8; 4] = [0x00, 0x00, 0x00, 0x01];
const HD_PIXEL_THRESHOLD: u64 = 1920 * 1080;

fn default_codec_string_for_config(codec: VideoCodec, width: u32, height: u32) -> &'static str {
    let high_res = u64::from(width).saturating_mul(u64::from(height)) > HD_PIXEL_THRESHOLD;
    match codec {
        VideoCodec::H264 => "avc1.640033",
        VideoCodec::Hevc420 => {
            if high_res {
                "hvc1.1.6.L153.B0"
            } else {
                "hvc1.1.6.L120.B0"
            }
        }
        VideoCodec::Hevc422 => {
            if high_res {
                "hvc1.4.10.L153.BD.8"
            } else {
                "hvc1.4.10.L120.BD.8"
            }
        }
    }
}

struct CallbackState {
    codec: VideoCodec,
    encoded: Mutex<Vec<EncodedFrame>>,
    codec_string: Mutex<String>,
    logged_color_metadata: AtomicBool,
}

/// Real-time Apple VideoToolbox (`VTCompressionSession`) encoder emitting Annex-B H.264 or HEVC frames.
/// Maximum GOP length (seconds) on reliable TCP/WSS where DropUntilIdrController handles recovery.
const MAX_KEYFRAME_INTERVAL_SECS: u32 = 30;

fn max_keyframe_interval_frames(fps: u32) -> i32 {
    fps.max(1).saturating_mul(MAX_KEYFRAME_INTERVAL_SECS) as i32
}

pub struct VideoToolboxEncoder {
    session: CFRetained<VTCompressionSession>,
    callback_state: *mut CallbackState,
    shared_state: Arc<CallbackState>,
    config: EncoderConfig,
    force_next_keyframe: bool,
    last_pts_us: Option<u64>,
}

// SAFETY: `VTCompressionSession` is owned exclusively by this encoder instance and accessed
// serially; the output callback writes exclusively through the `Mutex` inside `CallbackState`.
unsafe impl Send for VideoToolboxEncoder {}

impl VideoToolboxEncoder {
    pub fn new(config: EncoderConfig) -> Result<Self, EncodeError> {
        if config.width == 0 || config.height == 0 {
            return Err(EncodeError::InvalidDimensions {
                width: config.width,
                height: config.height,
            });
        }

        let default_codec_string =
            default_codec_string_for_config(config.codec, config.width, config.height);

        let shared_state = Arc::new(CallbackState {
            codec: config.codec,
            encoded: Mutex::new(Vec::new()),
            codec_string: Mutex::new(default_codec_string.to_owned()),
            logged_color_metadata: AtomicBool::new(false),
        });
        let callback_state = Arc::into_raw(Arc::clone(&shared_state)).cast_mut();

        let encoder_spec = build_encoder_spec(config.allow_software_fallback);
        let codec_type = match config.codec {
            VideoCodec::H264 => kCMVideoCodecType_H264,
            VideoCodec::Hevc420 | VideoCodec::Hevc422 => kCMVideoCodecType_HEVC,
        };

        let mut raw_session: *mut VTCompressionSession = std::ptr::null_mut();
        let status = unsafe {
            VTCompressionSession::create(
                None,
                config.width as i32,
                config.height as i32,
                codec_type,
                Some(&encoder_spec),
                None,
                None,
                Some(compression_output_callback),
                callback_state.cast::<c_void>(),
                NonNull::from(&mut raw_session),
            )
        };

        if status != 0 || raw_session.is_null() {
            unsafe {
                drop(Arc::from_raw(callback_state));
            }
            return Err(EncodeError::VideoToolbox(status));
        }

        let session = unsafe { CFRetained::from_raw(NonNull::new_unchecked(raw_session)) };

        let mut encoder = Self {
            session,
            callback_state,
            shared_state,
            config,
            force_next_keyframe: true,
            last_pts_us: None,
        };

        encoder.configure_session()?;
        let prep_status = unsafe { encoder.session.prepare_to_encode_frames() };
        if prep_status != 0 {
            return Err(EncodeError::VideoToolbox(prep_status));
        }

        let max_keyframe_interval_frames = max_keyframe_interval_frames(config.fps);
        info!(
            codec = ?config.codec,
            width = config.width,
            height = config.height,
            fps = config.fps,
            max_keyframe_interval_frames,
            max_keyframe_interval_secs = MAX_KEYFRAME_INTERVAL_SECS,
            bitrate_kbps = config.bitrate_kbps,
            max_bitrate_kbps = config.max_bitrate_kbps,
            allow_software_fallback = config.allow_software_fallback,
            "VideoToolbox compression session initialized"
        );

        Ok(encoder)
    }

    fn set_property(&self, key: &CFString, value: &CFType) -> Result<(), EncodeError> {
        let status = unsafe { VTSessionSetProperty(&self.session, key, Some(value)) };
        if status != 0 {
            return Err(EncodeError::VideoToolbox(status));
        }
        Ok(())
    }

    fn configure_session(&mut self) -> Result<(), EncodeError> {
        unsafe {
            self.set_property(kVTCompressionPropertyKey_RealTime, CFBoolean::new(true))?;
            self.set_property(
                kVTCompressionPropertyKey_AllowFrameReordering,
                CFBoolean::new(false),
            )?;
            self.apply_fps(self.config.fps)?;
            // Limit frame buffering inside the encoder for low latency; ignore if unsupported on SW fallback.
            if let Err(err) = self.set_property(
                kVTCompressionPropertyKey_MaxFrameDelayCount,
                &CFNumber::new_i32(1),
            ) {
                debug!(?err, "MaxFrameDelayCount not accepted by encoder");
            }
            match self.config.codec {
                VideoCodec::H264 => {
                    self.set_property(
                        kVTCompressionPropertyKey_ProfileLevel,
                        kVTProfileLevel_H264_High_AutoLevel,
                    )?;
                    let _ = self.set_property(
                        kVTCompressionPropertyKey_H264EntropyMode,
                        kVTH264EntropyMode_CABAC,
                    );
                }
                VideoCodec::Hevc420 => {
                    self.set_property(
                        kVTCompressionPropertyKey_ProfileLevel,
                        kVTProfileLevel_HEVC_Main_AutoLevel,
                    )?;
                }
                VideoCodec::Hevc422 => {
                    self.set_property(
                        kVTCompressionPropertyKey_ProfileLevel,
                        kVTProfileLevel_HEVC_Main42210_AutoLevel,
                    )?;
                }
            }

            // Lock VUI color metadata to BT.709 primaries/matrix with sRGB transfer (falling back
            // to BT.709 transfer). Software fallback encoders may treat these as read-only.
            if let Err(err) = self.set_property(
                kVTCompressionPropertyKey_ColorPrimaries,
                kCVImageBufferColorPrimaries_ITU_R_709_2,
            ) {
                warn!(?err, "VideoToolbox ColorPrimaries property not accepted");
            }
            if let Err(srgb_err) = self.set_property(
                kVTCompressionPropertyKey_TransferFunction,
                kCVImageBufferTransferFunction_sRGB,
            ) {
                debug!(
                    ?srgb_err,
                    "VideoToolbox sRGB TransferFunction not accepted; trying ITU_R_709_2"
                );
                if let Err(bt709_err) = self.set_property(
                    kVTCompressionPropertyKey_TransferFunction,
                    kCVImageBufferTransferFunction_ITU_R_709_2,
                ) {
                    warn!(
                        ?bt709_err,
                        "VideoToolbox TransferFunction property not accepted"
                    );
                }
            }
            if let Err(err) = self.set_property(
                kVTCompressionPropertyKey_YCbCrMatrix,
                kCVImageBufferYCbCrMatrix_ITU_R_709_2,
            ) {
                warn!(?err, "VideoToolbox YCbCrMatrix property not accepted");
            }
        }

        self.apply_bitrate(self.config.bitrate_kbps, self.config.max_bitrate_kbps)
    }

    fn apply_fps(&self, fps: u32) -> Result<(), EncodeError> {
        unsafe {
            self.set_property(
                kVTCompressionPropertyKey_ExpectedFrameRate,
                &CFNumber::new_i32(fps.max(1) as i32),
            )?;
            self.set_property(
                kVTCompressionPropertyKey_MaxKeyFrameInterval,
                &CFNumber::new_i32(max_keyframe_interval_frames(fps)),
            )?;
        }
        Ok(())
    }

    fn apply_bitrate(&self, avg_kbps: u32, max_kbps: u32) -> Result<(), EncodeError> {
        let avg_bps = i64::from(avg_kbps) * 1_000;
        let max_bytes_per_sec = (i64::from(max_kbps) * 1_000) / 8;
        let avg_num = CFNumber::new_i64(avg_bps);
        let limit_bytes = CFNumber::new_i64(max_bytes_per_sec);
        let limit_seconds = CFNumber::new_f64(1.0);
        let limits = CFArray::from_objects(&[&*limit_bytes, &*limit_seconds]);

        unsafe {
            // Request the peak first; keep streaming with the independent writer ceiling if unsupported.
            // VideoToolbox can still exceed a sliding one-second network budget (e.g. IDRs).
            if let Err(err) = self.set_property(kVTCompressionPropertyKey_DataRateLimits, &limits) {
                warn!(?err, "encoder did not accept DataRateLimits; writer budget remains active");
            } else {
                let mut raw: *mut CFType = std::ptr::null_mut();
                let status = VTSessionCopyProperty(
                    &self.session,
                    kVTCompressionPropertyKey_DataRateLimits,
                    None,
                    (&mut raw as *mut *mut CFType).cast(),
                );
                if status == 0 && !raw.is_null() {
                    let applied = CFRetained::from_raw(NonNull::new_unchecked(raw));
                    debug!(
                        ?applied,
                        requested_kbps = max_kbps,
                        "DataRateLimits readback"
                    );
                } else {
                    debug!(
                        status,
                        requested_kbps = max_kbps,
                        "DataRateLimits readback unavailable"
                    );
                }
            }
            self.set_property(kVTCompressionPropertyKey_AverageBitRate, &avg_num)?;
        }
        Ok(())
    }

    fn drain_encoded(&self) -> Vec<EncodedFrame> {
        let mut guard = self
            .shared_state
            .encoded
            .lock()
            .expect("encoder output lock poisoned");
        std::mem::take(&mut *guard)
    }
}

impl VideoEncoder for VideoToolboxEncoder {
    fn encode(&mut self, frame: &CapturedFrame) -> Result<Vec<EncodedFrame>, EncodeError> {
        let pixel_buffer: CFRetained<CVPixelBuffer> = match &frame.buffer {
            FrameBuffer::PixelBuffer(buf) => buf.0.clone(),
            FrameBuffer::BgraBytes { stride, data } => {
                create_bgra_pixel_buffer(frame.width, frame.height, *stride, data)?
            }
        };

        // VideoToolbox requires strictly monotonic presentation timestamps.
        let pts_us = match self.last_pts_us {
            Some(prev) if frame.timestamp_us <= prev => prev + 1,
            _ => frame.timestamp_us,
        };
        self.last_pts_us = Some(pts_us);

        let pts = CMTime {
            value: pts_us as i64,
            timescale: 1_000_000,
            flags: CMTimeFlags(1),
            epoch: 0,
        };
        let duration = CMTime {
            value: 1,
            timescale: self.config.fps.max(1) as i32,
            flags: CMTimeFlags(1),
            epoch: 0,
        };

        let force_key = self.force_next_keyframe || frame.still_refresh;
        self.force_next_keyframe = false;

        let frame_props: Option<CFRetained<CFDictionary>> = if force_key {
            let key: &CFString = unsafe { kVTEncodeFrameOptionKey_ForceKeyFrame };
            let val: &CFType = CFBoolean::new(true);
            let dict = CFDictionary::from_slices(&[key], &[val]);
            Some(unsafe { CFRetained::cast_unchecked::<CFDictionary>(dict) })
        } else {
            None
        };

        let mut info_flags = VTEncodeInfoFlags::empty();
        let status = unsafe {
            self.session.encode_frame(
                &pixel_buffer,
                pts,
                duration,
                frame_props.as_deref(),
                std::ptr::null_mut(),
                &mut info_flags,
            )
        };
        if status != 0 {
            return Err(EncodeError::VideoToolbox(status));
        }

        // Complete the frame synchronously so real-time latency stays at 1 frame with zero backlog.
        let complete_status = unsafe { self.session.complete_frames(pts) };
        if complete_status != 0 {
            return Err(EncodeError::VideoToolbox(complete_status));
        }

        Ok(self.drain_encoded())
    }

    fn flush(&mut self) -> Result<Vec<EncodedFrame>, EncodeError> {
        let invalid_time = CMTime {
            value: 0,
            timescale: 0,
            flags: CMTimeFlags(0),
            epoch: 0,
        };
        let status = unsafe { self.session.complete_frames(invalid_time) };
        if status != 0 {
            return Err(EncodeError::VideoToolbox(status));
        }
        Ok(self.drain_encoded())
    }

    fn request_keyframe(&mut self) {
        self.force_next_keyframe = true;
    }

    fn update_fps(&mut self, fps: u32) -> Result<(), EncodeError> {
        if let Err(err) = self.apply_fps(fps) {
            let _ = self.apply_fps(self.config.fps);
            return Err(err);
        }
        self.config.fps = fps;
        Ok(())
    }

    fn bitrates(&self) -> (u32, u32) {
        (self.config.bitrate_kbps, self.config.max_bitrate_kbps)
    }

    fn update_bitrate(&mut self, avg_kbps: u32, max_kbps: u32) -> Result<(), EncodeError> {
        self.apply_bitrate(avg_kbps, max_kbps)?;
        self.config.bitrate_kbps = avg_kbps;
        self.config.max_bitrate_kbps = max_kbps;
        Ok(())
    }

    fn codec(&self) -> VideoCodec {
        self.config.codec
    }

    fn codec_string(&self) -> String {
        self.shared_state
            .codec_string
            .lock()
            .expect("codec string lock poisoned")
            .clone()
    }
}

impl Drop for VideoToolboxEncoder {
    fn drop(&mut self) {
        let _ = self.flush();
        unsafe {
            self.session.invalidate();
            // After VTCompressionSessionInvalidate returns, no further output callbacks can fire.
            drop(Arc::from_raw(self.callback_state));
        }
    }
}

fn build_encoder_spec(allow_software_fallback: bool) -> CFRetained<CFDictionary> {
    let key: &CFString = unsafe {
        if allow_software_fallback {
            kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder
        } else {
            kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder
        }
    };
    let val: &CFType = CFBoolean::new(true);
    let dict = CFDictionary::from_slices(&[key], &[val]);
    // SAFETY: Upcast typed CFDictionary<CFString, CFType> to opaque CFDictionary for C APIs.
    unsafe { CFRetained::cast_unchecked::<CFDictionary>(dict) }
}

fn create_bgra_pixel_buffer(
    width: u32,
    height: u32,
    stride: u32,
    data: &[u8],
) -> Result<CFRetained<CVPixelBuffer>, EncodeError> {
    let mut raw_buf: *mut CVPixelBuffer = std::ptr::null_mut();
    let status = unsafe {
        CVPixelBufferCreate(
            None,
            width as usize,
            height as usize,
            kCVPixelFormatType_32BGRA,
            None,
            NonNull::from(&mut raw_buf),
        )
    };
    if status != 0 || raw_buf.is_null() {
        return Err(EncodeError::VideoToolbox(status));
    }

    let pixel_buf = unsafe { CFRetained::from_raw(NonNull::new_unchecked(raw_buf)) };
    let lock_rc = unsafe { CVPixelBufferLockBaseAddress(&pixel_buf, CVPixelBufferLockFlags(0)) };
    if lock_rc != 0 {
        return Err(EncodeError::VideoToolbox(lock_rc));
    }

    let dst_base = CVPixelBufferGetBaseAddress(&pixel_buf).cast::<u8>();
    let dst_stride = CVPixelBufferGetBytesPerRow(&pixel_buf);
    let copy_row_bytes = (width as usize * 4).min(stride as usize).min(dst_stride);

    for row in 0..height as usize {
        let src_start = row * stride as usize;
        let src_end = src_start + copy_row_bytes;
        if src_end > data.len() {
            break;
        }
        unsafe {
            std::ptr::copy_nonoverlapping(
                data.as_ptr().add(src_start),
                dst_base.add(row * dst_stride),
                copy_row_bytes,
            );
        }
    }

    unsafe {
        CVPixelBufferUnlockBaseAddress(&pixel_buf, CVPixelBufferLockFlags(0));
    }

    Ok(pixel_buf)
}

unsafe extern "C-unwind" fn compression_output_callback(
    output_callback_ref_con: *mut c_void,
    _source_frame_ref_con: *mut c_void,
    status: i32,
    info_flags: VTEncodeInfoFlags,
    sample_buffer: *mut CMSampleBuffer,
) {
    if status != 0 {
        warn!(status, "VideoToolbox output callback reported error");
        return;
    }
    if info_flags.contains(VTEncodeInfoFlags::FrameDropped) || sample_buffer.is_null() {
        return;
    }
    if output_callback_ref_con.is_null() {
        return;
    }

    let state = unsafe { &*(output_callback_ref_con as *const CallbackState) };
    let sample_buffer = unsafe { &*sample_buffer };

    let keyframe = is_sample_keyframe(sample_buffer);
    if keyframe && !state.logged_color_metadata.swap(true, Ordering::Relaxed) {
        log_format_description_color_metadata(sample_buffer, state.codec);
    }
    let pts = unsafe { sample_buffer.presentation_time_stamp() };
    let timestamp_us = if pts.timescale > 0 && pts.value >= 0 {
        (pts.value as u128 * 1_000_000 / pts.timescale as u128) as u64
    } else {
        0
    };

    let Some((annex_b, codec_str)) = extract_annex_b(sample_buffer, state.codec, keyframe) else {
        return;
    };

    if let Some(codec) = codec_str
        && let Ok(mut guard) = state.codec_string.lock()
    {
        *guard = codec;
    }

    if let Ok(mut guard) = state.encoded.lock() {
        guard.push(EncodedFrame {
            timestamp_us,
            keyframe,
            codec_config: keyframe,
            data: annex_b,
        });
    }
}

fn log_format_description_color_metadata(sample_buffer: &CMSampleBuffer, codec: VideoCodec) {
    let Some(format_desc) = (unsafe { sample_buffer.format_description() }) else {
        return;
    };
    let primaries = unsafe { format_desc.extension(kCMFormatDescriptionExtension_ColorPrimaries) }
        .and_then(|v| v.downcast_ref::<CFString>().map(|s| s.to_string()));
    let transfer =
        unsafe { format_desc.extension(kCMFormatDescriptionExtension_TransferFunction) }
            .and_then(|v| v.downcast_ref::<CFString>().map(|s| s.to_string()));
    let ycbcr_matrix = unsafe { format_desc.extension(kCMFormatDescriptionExtension_YCbCrMatrix) }
        .and_then(|v| v.downcast_ref::<CFString>().map(|s| s.to_string()));
    let full_range =
        unsafe { format_desc.extension(kCMFormatDescriptionExtension_FullRangeVideo) }
            .and_then(|v| v.downcast_ref::<CFBoolean>().map(|b| b.as_bool()));
    info!(
        ?codec,
        primaries = primaries.as_deref().unwrap_or("<unset>"),
        transfer = transfer.as_deref().unwrap_or("<unset>"),
        ycbcr_matrix = ycbcr_matrix.as_deref().unwrap_or("<unset>"),
        full_range = ?full_range,
        "VideoToolbox first keyframe CMFormatDescription color metadata"
    );
}

fn is_sample_keyframe(sample_buffer: &CMSampleBuffer) -> bool {
    let Some(attachments) = (unsafe { sample_buffer.sample_attachments_array(false) }) else {
        return true;
    };
    if attachments.is_empty() {
        return true;
    }
    let dict_ptr = unsafe { attachments.as_opaque().value_at_index(0) };
    if dict_ptr.is_null() {
        return true;
    }
    let dict = unsafe { &*(dict_ptr as *const CFDictionary) };
    let not_sync_key: &CFString = unsafe { objc2_core_media::kCMSampleAttachmentKey_NotSync };
    let val_ptr = unsafe { dict.value((not_sync_key as *const CFString).cast()) };
    if val_ptr.is_null() {
        return true;
    }
    let cf_bool = unsafe { &*(val_ptr as *const CFBoolean) };
    !cf_bool.as_bool()
}

fn extract_annex_b(
    sample_buffer: &CMSampleBuffer,
    codec: VideoCodec,
    keyframe: bool,
) -> Option<(AnnexB, Option<String>)> {
    let buffer = unsafe { sample_buffer.data_buffer() }?;
    let total_len = unsafe { buffer.data_length() };
    if total_len == 0 {
        return None;
    }
    let (length_size, params, codec_string) = unsafe { sample_buffer.format_description() }
        .and_then(|desc| {
            if codec.is_hevc() {
                extract_hevc_parameter_sets(&desc, keyframe)
            } else {
                extract_h264_parameter_sets(&desc, keyframe)
            }
        })
        .unwrap_or((4, Vec::new(), None));
    let mut out = AnnexB::with_capacity(params.len() + total_len);
    out.0.extend_from_slice(&params);
    match length_size {
        4 => {
            // Four-byte lengths occupy exactly the space needed for Annex-B start codes.
            let start = out.0.len();
            append_block(&mut out.0, &buffer, 0, total_len)?;
            replace_nal_lengths(&mut out.0[start..])?;
        }
        1 | 2 => {
            let mut offset = 0;
            while offset < total_len {
                let mut len = [0u8; 2];
                let dst = &mut len[2 - length_size..];
                if total_len - offset < length_size {
                    return None;
                }
                let status = unsafe {
                    buffer.copy_data_bytes(offset, length_size, NonNull::from(&mut dst[0]).cast())
                };
                if status != 0 {
                    return None;
                }
                offset += length_size;
                let size = usize::from(u16::from_be_bytes(len));
                if size == 0 || size > total_len - offset {
                    return None;
                }
                out.0.extend_from_slice(&ANNEX_B_START_CODE);
                append_block(&mut out.0, &buffer, offset, size)?;
                offset += size;
            }
        }
        _ => return None,
    }
    Some((out, codec_string))
}

/// CoreMedia also handles samples spanning multiple discontiguous memory blocks.
fn append_block(
    out: &mut BytesMut,
    buffer: &CMBlockBuffer,
    offset: usize,
    size: usize,
) -> Option<()> {
    out.reserve(size);
    let dst = NonNull::new(out.spare_capacity_mut().as_mut_ptr())?;
    // SAFETY: The reserved suffix has at least size writable bytes. Only a successful
    // CoreMedia copy initializes them and makes them part of the visible buffer.
    unsafe {
        if buffer.copy_data_bytes(offset, size, dst.cast()) != 0 {
            return None;
        }
        out.set_len(out.len() + size);
    }
    Some(())
}

fn replace_nal_lengths(mut data: &mut [u8]) -> Option<()> {
    while !data.is_empty() {
        let (header, rest) = data.split_first_chunk_mut::<4>()?;
        let size = u32::from_be_bytes(*header) as usize;
        if size == 0 {
            return None;
        }
        *header = ANNEX_B_START_CODE;
        data = rest.get_mut(size..)?;
    }
    Some(())
}

fn extract_h264_parameter_sets(
    format_desc: &CMFormatDescription,
    include_bytes: bool,
) -> Option<(usize, Vec<u8>, Option<String>)> {
    let mut param_count: usize = 0;
    let mut nal_header_len: i32 = 4;

    let status = unsafe {
        CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
            format_desc,
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut param_count,
            &mut nal_header_len,
        )
    };
    if status != 0 {
        return None;
    }

    let nal_len = (nal_header_len.max(1) as usize).min(4);
    if !include_bytes {
        return Some((nal_len, Vec::new(), None));
    }

    let mut out = Vec::new();
    let mut codec_string = None;

    for idx in 0..param_count {
        let mut ptr: *const u8 = std::ptr::null();
        let mut size: usize = 0;
        let rc = unsafe {
            CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                format_desc,
                idx,
                &mut ptr,
                &mut size,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if rc == 0 && !ptr.is_null() && size > 0 {
            let nalu = unsafe { std::slice::from_raw_parts(ptr, size) };
            // SPS NALU type is 7: bytes [1..4] are profile_idc, constraint_set flags, level_idc.
            if (nalu[0] & 0x1F) == 7 && nalu.len() >= 4 {
                codec_string = Some(format!(
                    "avc1.{:02x}{:02x}{:02x}",
                    nalu[1], nalu[2], nalu[3]
                ));
            }
            out.extend_from_slice(&ANNEX_B_START_CODE);
            out.extend_from_slice(nalu);
        }
    }

    Some((nal_len, out, codec_string))
}

fn extract_hevc_parameter_sets(
    format_desc: &CMFormatDescription,
    include_bytes: bool,
) -> Option<(usize, Vec<u8>, Option<String>)> {
    let mut param_count: usize = 0;
    let mut nal_header_len: i32 = 4;

    let status = unsafe {
        CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
            format_desc,
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut param_count,
            &mut nal_header_len,
        )
    };
    if status != 0 {
        return None;
    }

    let nal_len = (nal_header_len.max(1) as usize).min(4);
    if !include_bytes {
        return Some((nal_len, Vec::new(), None));
    }

    let mut out = Vec::new();
    let mut codec_string = None;

    for idx in 0..param_count {
        let mut ptr: *const u8 = std::ptr::null();
        let mut size: usize = 0;
        let rc = unsafe {
            CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
                format_desc,
                idx,
                &mut ptr,
                &mut size,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if rc == 0 && !ptr.is_null() && size > 0 {
            let nalu = unsafe { std::slice::from_raw_parts(ptr, size) };
            let nal_type = (nalu[0] >> 1) & 0x3F;
            // HEVC SPS NALU type is 33.
            if nal_type == 33
                && let Some(parsed) = parse_hevc_sps_codec_string(nalu)
            {
                codec_string = Some(parsed);
            }
            out.extend_from_slice(&ANNEX_B_START_CODE);
            out.extend_from_slice(nalu);
        }
    }

    Some((nal_len, out, codec_string))
}

/// Parses an HEVC SPS NAL unit into an RFC 6381 / ISO 14496-15 `hvc1.*` WebCodecs codec string.
pub(crate) fn parse_hevc_sps_codec_string(sps_nalu: &[u8]) -> Option<String> {
    if sps_nalu.len() < 15 {
        return None;
    }
    // Strip the 2-byte HEVC NAL unit header and remove 0x000003 emulation prevention bytes.
    let rbsp = remove_emulation_prevention_bytes(&sps_nalu[2..]);
    // Byte 0 is vps_id(4) + max_sub_layers_minus1(3) + temporal_id_nesting_flag(1).
    // Bytes 1..=12 are general_profile_tier_level (12 bytes).
    if rbsp.len() < 13 {
        return None;
    }

    let ptl0 = rbsp[1];
    let profile_space = (ptl0 >> 6) & 0x03;
    let tier_flag = (ptl0 >> 5) & 0x01;
    let profile_idc = ptl0 & 0x1F;

    let compat_flags = u32::from_be_bytes([rbsp[2], rbsp[3], rbsp[4], rbsp[5]]).reverse_bits();
    let constraints = &rbsp[6..12];
    let level_idc = rbsp[12];

    let space_prefix = match profile_space {
        1 => "A",
        2 => "B",
        3 => "C",
        _ => "",
    };
    let tier_char = if tier_flag == 1 { 'H' } else { 'L' };

    let mut codec =
        format!("hvc1.{space_prefix}{profile_idc}.{compat_flags:X}.{tier_char}{level_idc}");

    let last_nonzero = constraints.iter().rposition(|&b| b != 0);
    if let Some(end) = last_nonzero {
        for &b in &constraints[..=end] {
            codec.push_str(&format!(".{b:X}"));
        }
    }

    Some(codec)
}

fn remove_emulation_prevention_bytes(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len());
    let mut i = 0;
    while i < data.len() {
        if i + 2 < data.len() && data[i] == 0x00 && data[i + 1] == 0x00 && data[i + 2] == 0x03 {
            out.push(0x00);
            out.push(0x00);
            i += 3;
        } else {
            out.push(data[i]);
            i += 1;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use crate::capture::{CaptureSource, SyntheticFrameSource};

    fn has_h264_nalu_type(annex_b: &[u8], expected_type: u8) -> bool {
        annex_b
            .windows(5)
            .any(|w| w[0..4] == ANNEX_B_START_CODE && (w[4] & 0x1F) == expected_type)
    }

    fn has_hevc_nalu_type(annex_b: &[u8], expected_type: u8) -> bool {
        annex_b
            .windows(5)
            .any(|w| w[0..4] == ANNEX_B_START_CODE && ((w[4] >> 1) & 0x3F) == expected_type)
    }

    #[test]
    fn encodes_synthetic_frames_with_sps_pps_idr_and_bitrate_update() {
        let mut source = SyntheticFrameSource::new(640, 360, 60);
        let mut cfg = EncoderConfig::default_h264(640, 360);
        cfg.allow_software_fallback = true;

        let mut encoder = VideoToolboxEncoder::new(cfg).expect("create VTCompressionSession");

        let mut all_frames = Vec::new();
        for i in 0..6 {
            if i == 3 {
                encoder
                    .update_bitrate(4_000, 8_000)
                    .expect("dynamic bitrate update");
                encoder.request_keyframe();
            }
            let raw = source
                .next_frame(Duration::from_millis(50))
                .expect("synthetic frame")
                .expect("some frame");
            all_frames.extend(encoder.encode(&raw).expect("encode frame"));
        }
        all_frames.extend(encoder.flush().expect("flush encoder"));

        assert!(all_frames.len() >= 6, "expected at least 6 encoded frames");

        let first = &all_frames[0];
        assert!(first.keyframe, "first frame must be an IDR keyframe");
        assert!(
            has_h264_nalu_type(&first.data, 7),
            "keyframe must contain SPS"
        );
        assert!(
            has_h264_nalu_type(&first.data, 8),
            "keyframe must contain PPS"
        );
        assert!(
            has_h264_nalu_type(&first.data, 5),
            "keyframe must contain IDR slice"
        );

        let forced_idr_count = all_frames.iter().filter(|f| f.keyframe).count();
        assert!(
            forced_idr_count >= 2,
            "expected forced keyframe after request_keyframe()"
        );

        let codec = encoder.codec_string();
        assert!(
            codec.starts_with("avc1."),
            "unexpected codec string: {codec}"
        );
    }

    #[test]
    fn encodes_synthetic_hevc_420_with_vps_sps_pps_and_hvc1_codec_string() {
        let mut source = SyntheticFrameSource::new(640, 360, 60);
        let mut cfg = EncoderConfig::default_h264(640, 360);
        cfg.codec = VideoCodec::Hevc420;
        cfg.allow_software_fallback = true;

        let mut encoder = VideoToolboxEncoder::new(cfg).expect("create HEVC VTCompressionSession");
        let mut all_frames = Vec::new();
        for _ in 0..4 {
            let raw = source
                .next_frame(Duration::from_millis(50))
                .expect("synthetic frame")
                .expect("some frame");
            all_frames.extend(encoder.encode(&raw).expect("encode HEVC frame"));
        }
        all_frames.extend(encoder.flush().expect("flush HEVC encoder"));

        assert!(all_frames.len() >= 4);
        let first = &all_frames[0];
        assert!(first.keyframe);
        assert!(
            has_hevc_nalu_type(&first.data, 32),
            "HEVC keyframe must contain VPS"
        );
        assert!(
            has_hevc_nalu_type(&first.data, 33),
            "HEVC keyframe must contain SPS"
        );
        assert!(
            has_hevc_nalu_type(&first.data, 34),
            "HEVC keyframe must contain PPS"
        );
        let codec = encoder.codec_string();
        assert!(
            codec.starts_with("hvc1."),
            "unexpected HEVC codec string: {codec}"
        );
    }

    #[test]
    fn hevc_422_encodes_or_falls_back_cleanly() {
        let mut source = SyntheticFrameSource::new(640, 360, 60);
        let mut cfg = EncoderConfig::default_h264(640, 360);
        cfg.codec = VideoCodec::Hevc422;
        cfg.allow_software_fallback = true;

        let mut encoder = crate::encode::create_platform_encoder_with_fallback(cfg)
            .expect("create encoder with HEVC 4:2:2 fallback chain");
        let raw = source
            .next_frame(Duration::from_millis(50))
            .expect("synthetic frame")
            .expect("some frame");
        let mut frames = encoder.encode(&raw).expect("encode frame");
        frames.extend(encoder.flush().expect("flush encoder"));

        assert!(!frames.is_empty());
        assert!(frames[0].keyframe);
        let codec_str = encoder.codec_string();
        assert!(
            codec_str.starts_with("hvc1.") || codec_str.starts_with("avc1."),
            "unexpected fallback codec string: {codec_str}"
        );
    }

    #[test]
    fn parses_hevc_sps_codec_string_rfc6381() {
        // Minimal synthetic HEVC SPS: 2-byte NAL header (type 33 = 0x42 0x01),
        // 1 byte flags, profile_idc=1 (Main), compat=0x60000000 (Main+Main10 -> 6),
        // constraints=0x90 0x00..., level_idc=120 (L120).
        let sps = [
            0x42, 0x01, // NAL header (type 33)
            0x01, // vps_id=0, max_sub_layers=0, nesting=1
            0x01, // space=0, tier=L, profile_idc=1
            0x60, 0x00, 0x00, 0x00, // compat flags -> reversed 0x6
            0x90, 0x00, 0x00, 0x00, 0x00, 0x00, // constraint flags -> 90
            120,  // level_idc -> L120
        ];
        assert_eq!(
            parse_hevc_sps_codec_string(&sps).as_deref(),
            Some("hvc1.1.6.L120.90")
        );
    }

    #[test]
    fn length_prefixes_are_replaced_in_place_and_partial_nals_rejected() {
        let mut data = [0, 0, 0, 2, 0x67, 8, 0, 0, 0, 1, 0x65];
        assert_eq!(replace_nal_lengths(&mut data), Some(()));
        assert_eq!(data, [0, 0, 0, 1, 0x67, 8, 0, 0, 0, 1, 0x65]);
        assert!(replace_nal_lengths(&mut [0, 0, 0, 0]).is_none());
        assert!(replace_nal_lengths(&mut [0, 0, 0, 2, 1]).is_none());
        assert!(replace_nal_lengths(&mut [0, 0, 0, 1, 1, 2]).is_none());
    }

    #[test]
    fn max_keyframe_interval_is_thirty_seconds() {
        assert_eq!(max_keyframe_interval_frames(60), 1_800);
        assert_eq!(max_keyframe_interval_frames(30), 900);
        assert_eq!(max_keyframe_interval_frames(90), 2700);
        assert_eq!(max_keyframe_interval_frames(120), 3600);
        assert_eq!(max_keyframe_interval_frames(0), 30);
    }

    #[test]
    fn default_codec_string_matches_resolution_and_codec() {
        assert_eq!(
            default_codec_string_for_config(VideoCodec::H264, 3840, 2160),
            "avc1.640033"
        );
        assert_eq!(
            default_codec_string_for_config(VideoCodec::Hevc420, 1920, 1080),
            "hvc1.1.6.L120.B0"
        );
        assert_eq!(
            default_codec_string_for_config(VideoCodec::Hevc420, 2560, 1440),
            "hvc1.1.6.L153.B0"
        );
        assert_eq!(
            default_codec_string_for_config(VideoCodec::Hevc422, 1920, 1080),
            "hvc1.4.10.L120.BD.8"
        );
        assert_eq!(
            default_codec_string_for_config(VideoCodec::Hevc422, 3840, 2160),
            "hvc1.4.10.L153.BD.8"
        );
    }
}
