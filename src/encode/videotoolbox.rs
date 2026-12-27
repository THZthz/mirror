use std::ffi::c_void;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use bytes::BytesMut;
use objc2_core_foundation::{
    CFArray, CFBoolean, CFDictionary, CFNumber, CFRetained, CFString, CFType,
};
use objc2_core_media::{
    CMBlockBuffer, CMFormatDescription, CMSampleBuffer, CMTime, CMTimeFlags,
    CMVideoFormatDescriptionGetH264ParameterSetAtIndex,
    CMVideoFormatDescriptionGetHEVCParameterSetAtIndex,
    kCMFormatDescriptionExtension_ColorPrimaries, kCMFormatDescriptionExtension_FullRangeVideo,
    kCMFormatDescriptionExtension_TransferFunction, kCMFormatDescriptionExtension_YCbCrMatrix,
    kCMTimeInvalid, kCMVideoCodecType_H264, kCMVideoCodecType_HEVC,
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
    kVTCompressionPropertyKey_MaxAllowedFrameQP, kVTCompressionPropertyKey_MaxFrameDelayCount,
    kVTCompressionPropertyKey_MaxKeyFrameInterval, kVTCompressionPropertyKey_ProfileLevel,
    kVTCompressionPropertyKey_RealTime, kVTCompressionPropertyKey_TransferFunction,
    kVTCompressionPropertyKey_YCbCrMatrix, kVTEncodeFrameOptionKey_ForceKeyFrame,
    kVTH264EntropyMode_CABAC, kVTProfileLevel_H264_High_AutoLevel,
    kVTProfileLevel_HEVC_Main_AutoLevel, kVTProfileLevel_HEVC_Main10_AutoLevel,
    kVTProfileLevel_HEVC_Main42210_AutoLevel,
    kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder,
    kVTVideoEncoderSpecification_EnableLowLatencyRateControl,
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
        VideoCodec::HevcMain10 => {
            if high_res {
                "hvc1.2.4.L153.B0"
            } else {
                "hvc1.2.4.L120.B0"
            }
        }
        VideoCodec::Hevc444EightBit => {
            if high_res {
                "hvc1.4.10.L153.BE.8"
            } else {
                "hvc1.4.10.L120.BE.8"
            }
        }
        VideoCodec::Hevc444 => {
            if high_res {
                "hvc1.4.10.L153.BC.8"
            } else {
                "hvc1.4.10.L120.BC.8"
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

const MAX_INFLIGHT_FRAMES: usize = 2;
const SLOT_TIMEOUT: Duration = Duration::from_millis(100);

#[derive(Default)]
struct OutputQueue {
    submitted: [Option<Instant>; MAX_INFLIGHT_FRAMES],
    ready: Vec<EncodedFrame>,
    error: Option<EncodeError>,
    last_duration: Duration,
}

struct CallbackState {
    codec: VideoCodec,
    queue: Mutex<OutputQueue>,
    slot_available: Condvar,
    codec_string: Mutex<String>,
    logged_color_metadata: AtomicBool,
}

impl CallbackState {
    fn new(codec: VideoCodec, codec_string: &str) -> Self {
        Self {
            codec,
            queue: Mutex::default(),
            slot_available: Condvar::new(),
            codec_string: Mutex::new(codec_string.to_owned()),
            logged_color_metadata: AtomicBool::new(false),
        }
    }

    fn reserve(&self, timeout: Duration) -> Result<usize, EncodeError> {
        let queue = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        let (mut queue, _) = self
            .slot_available
            .wait_timeout_while(queue, timeout, |q| q.submitted.iter().all(Option::is_some))
            .unwrap_or_else(|e| e.into_inner());
        let index = queue
            .submitted
            .iter()
            .position(Option::is_none)
            .ok_or(EncodeError::Timeout)?;
        queue.submitted[index] = Some(Instant::now());
        Ok(index)
    }

    fn reserve_or_complete(
        &self,
        timeout: Duration,
        complete: impl FnOnce() -> Result<(), EncodeError>,
    ) -> Result<usize, EncodeError> {
        match self.reserve(timeout) {
            Err(EncodeError::Timeout) => {
                complete()?;
                self.reserve(Duration::ZERO)
            }
            result => result,
        }
    }

    fn needs_completion(&self, now: Instant) -> bool {
        let queue = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        queue
            .submitted
            .iter()
            .flatten()
            .any(|at| now.saturating_duration_since(*at) >= SLOT_TIMEOUT)
    }

    fn finish(&self, slot: usize, result: Result<Option<EncodedFrame>, EncodeError>) {
        let mut queue = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        // A synchronous drop can be reported by both encode_frame and its callback.
        let Some(started) = queue.submitted[slot].take() else {
            return;
        };
        queue.last_duration = started.elapsed();
        match result {
            Ok(Some(frame)) => queue.ready.push(frame),
            Ok(None) => (),
            Err(err) => {
                // A queued keyframe preceding this failure cannot establish recovery.
                queue.ready.clear();
                queue.error = Some(err);
            }
        }
        self.slot_available.notify_one();
    }

    fn drain(&self) -> Result<Vec<EncodedFrame>, EncodeError> {
        let mut queue = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(err) = queue.error.take() {
            return Err(err);
        }
        Ok(std::mem::take(&mut queue.ready))
    }
}

/// Maximum GOP length (seconds) on reliable TCP/WSS where DropUntilIdrController handles recovery.
const MAX_KEYFRAME_INTERVAL_SECS: u32 = 30;

fn max_keyframe_interval_frames(fps: u32) -> i32 {
    fps.max(1).saturating_mul(MAX_KEYFRAME_INTERVAL_SECS) as i32
}

/// Real-time VideoToolbox encoder emitting Annex-B H.264 or HEVC frames.
pub struct VideoToolboxEncoder {
    session: CFRetained<VTCompressionSession>,
    closed: bool,
    shared_state: Arc<CallbackState>,
    config: EncoderConfig,
    bounded_delay: bool,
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

        // Each attempt targets only the negotiated profile, including its bit depth.
        let profile = match config.codec {
            VideoCodec::Hevc444 => Some("HEVC_Main44410_AutoLevel"),
            VideoCodec::Hevc444EightBit => Some("HEVC_Main444_AutoLevel"),
            _ => None,
        };
        Self::create_session(config, profile, true).or_else(|err| {
            debug!(?err, codec = ?config.codec, "retrying VideoToolbox without EnableLowLatencyRateControl");
            Self::create_session(config, profile, false)
        })
    }

    fn create_session(
        config: EncoderConfig,
        profile: Option<&'static str>,
        low_latency: bool,
    ) -> Result<Self, EncodeError> {
        let default_codec_string =
            default_codec_string_for_config(config.codec, config.width, config.height);
        let shared_state = Arc::new(CallbackState::new(config.codec, default_codec_string));
        // VideoToolbox borrows this allocation until invalidate returns. The encoder owns its Arc.
        let callback_state = Arc::as_ptr(&shared_state).cast_mut();
        let allow_software_fallback = config.allow_software_fallback && profile.is_none();
        let encoder_spec = build_encoder_spec(allow_software_fallback, low_latency);
        let codec_type = if config.codec.is_hevc() {
            kCMVideoCodecType_HEVC
        } else {
            kCMVideoCodecType_H264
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

        let session = NonNull::new(raw_session).ok_or(EncodeError::VideoToolbox(status))?;
        // Install the teardown guard before any fallible configuration or preparation.
        let mut encoder = Self {
            session: unsafe { CFRetained::from_raw(session) },
            closed: false,
            shared_state,
            config,
            bounded_delay: false,
            force_next_keyframe: true,
            last_pts_us: None,
        };

        if status != 0 {
            return Err(EncodeError::VideoToolbox(status));
        }
        let qp_accepted = encoder.configure_session(profile)?;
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
            enable_low_latency_rate_control = low_latency,
            max_allowed_frame_qp = ?config.max_allowed_frame_qp,
            max_allowed_frame_qp_accepted = qp_accepted,
            bounded_delay = encoder.bounded_delay,
            profile,
            allow_software_fallback,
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

    fn configure_session(&mut self, profile: Option<&'static str>) -> Result<bool, EncodeError> {
        unsafe {
            self.set_property(kVTCompressionPropertyKey_RealTime, CFBoolean::new(true))?;
            self.set_property(
                kVTCompressionPropertyKey_AllowFrameReordering,
                CFBoolean::new(false),
            )?;
            self.apply_fps(self.config.fps)?;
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
                VideoCodec::HevcMain10 => {
                    self.set_property(
                        kVTCompressionPropertyKey_ProfileLevel,
                        kVTProfileLevel_HEVC_Main10_AutoLevel,
                    )?;
                }
                VideoCodec::Hevc422 | VideoCodec::Hevc444 | VideoCodec::Hevc444EightBit => {
                    let name = profile.map(CFString::from_static_str);
                    let value = name
                        .as_deref()
                        .unwrap_or(kVTProfileLevel_HEVC_Main42210_AutoLevel);
                    self.set_property(kVTCompressionPropertyKey_ProfileLevel, value)?;
                    // Some encoders accept unknown profile names but select Main instead.
                    let mut raw: *mut CFType = std::ptr::null_mut();
                    let status = VTSessionCopyProperty(
                        &self.session,
                        kVTCompressionPropertyKey_ProfileLevel,
                        None,
                        (&mut raw as *mut *mut CFType).cast(),
                    );
                    let readback = NonNull::new(raw).map(|ptr| CFRetained::from_raw(ptr));
                    if status != 0
                        || readback
                            .as_deref()
                            .and_then(|v| v.downcast_ref::<CFString>())
                            != Some(value)
                    {
                        return Err(EncodeError::UnsupportedProfile(self.config.codec));
                    }
                }
            }

            self.bounded_delay = self
                .set_property(
                    kVTCompressionPropertyKey_MaxFrameDelayCount,
                    &CFNumber::new_i32(1),
                )
                .inspect_err(|err| debug!(?err, "Using synchronous VideoToolbox submission"))
                .is_ok();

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

        self.apply_bitrate(self.config.bitrate_kbps, self.config.max_bitrate_kbps)?;
        Ok(self.config.max_allowed_frame_qp.is_some_and(|qp| {
            self.set_property(
                unsafe { kVTCompressionPropertyKey_MaxAllowedFrameQP },
                &CFNumber::new_i32(qp),
            )
            .inspect_err(|err| debug!(?err, qp, "MaxAllowedFrameQP rejected by encoder"))
            .is_ok()
        }))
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

    fn submit_frame(&mut self, frame: &CapturedFrame) -> Result<(), EncodeError> {
        if self.closed {
            return Err(EncodeError::Closed);
        }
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

        let force_key = self.force_next_keyframe || frame.force_idr;

        let frame_props: Option<CFRetained<CFDictionary>> = if force_key {
            let key: &CFString = unsafe { kVTEncodeFrameOptionKey_ForceKeyFrame };
            let val: &CFType = CFBoolean::new(true);
            let dict = CFDictionary::from_slices(&[key], &[val]);
            Some(unsafe { CFRetained::cast_unchecked::<CFDictionary>(dict) })
        } else {
            None
        };

        // Reserve before calling into VT, which can invoke the callback inline.
        let slot = self
            .shared_state
            .reserve_or_complete(SLOT_TIMEOUT, || self.complete_pending())?;
        let mut info_flags = VTEncodeInfoFlags::empty();
        let status = unsafe {
            self.session.encode_frame(
                &pixel_buffer,
                pts,
                duration,
                frame_props.as_deref(),
                std::ptr::from_ref(&SLOT_IDS[slot]).cast_mut().cast(),
                &mut info_flags,
            )
        };
        if status != 0 || info_flags.contains(VTEncodeInfoFlags::FrameDropped) {
            self.shared_state.finish(slot, Ok(None));
            if status != 0 {
                return Err(EncodeError::VideoToolbox(status));
            }
        } else {
            self.force_next_keyframe = false;
        }
        Ok(())
    }

    /// Complete all submissions without invalidating the session or consuming queued output.
    fn complete_pending(&self) -> Result<(), EncodeError> {
        if self.closed {
            return Err(EncodeError::Closed);
        }
        // Callbacks acquire the queue lock while completion waits for them.
        let status = unsafe { self.session.complete_frames(kCMTimeInvalid) };
        if status != 0 {
            return Err(EncodeError::VideoToolbox(status));
        }
        Ok(())
    }

    fn shutdown(&mut self) -> Result<(), EncodeError> {
        if self.closed {
            return Ok(());
        }
        self.closed = true;
        // Never hold the queue mutex across either call. Invalidation must run even on error.
        let status = unsafe {
            let status = self.session.complete_frames(kCMTimeInvalid);
            self.session.invalidate();
            status
        };
        if status != 0 {
            return Err(EncodeError::VideoToolbox(status));
        }
        Ok(())
    }
}

// Static frame refcons require no allocation or reclamation on callback and submission errors.
static SLOT_IDS: [usize; MAX_INFLIGHT_FRAMES] = [0, 1];

impl VideoEncoder for VideoToolboxEncoder {
    fn submit(&mut self, frame: &CapturedFrame) -> Result<Vec<EncodedFrame>, EncodeError> {
        if !self.bounded_delay {
            return self.encode(frame);
        }
        self.submit_frame(frame)?;
        self.drain_ready()
    }

    fn drain_ready(&mut self) -> Result<Vec<EncodedFrame>, EncodeError> {
        if !self.closed && self.shared_state.needs_completion(Instant::now()) {
            self.complete_pending()?;
        }
        self.shared_state.drain()
    }

    fn has_pending(&self) -> bool {
        let queue = self
            .shared_state
            .queue
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        !queue.ready.is_empty()
            || queue.error.is_some()
            || queue.submitted.iter().any(Option::is_some)
    }

    fn last_encode_duration(&self) -> Duration {
        self.shared_state
            .queue
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .last_duration
    }

    fn encode(&mut self, frame: &CapturedFrame) -> Result<Vec<EncodedFrame>, EncodeError> {
        self.submit_frame(frame)?;
        self.complete_pending()?;
        self.shared_state.drain()
    }

    fn flush(&mut self) -> Result<Vec<EncodedFrame>, EncodeError> {
        self.shutdown()?;
        self.drain_ready()
    }

    fn request_keyframe(&mut self) {
        self.force_next_keyframe = true;
    }

    fn update_fps(&mut self, fps: u32) -> Result<(), EncodeError> {
        if self.closed {
            return Err(EncodeError::Closed);
        }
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
        if self.closed {
            return Err(EncodeError::Closed);
        }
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
        // The session is quiescent before Rust releases the callback state's owning Arc.
        let _ = self.shutdown();
    }
}

fn build_encoder_spec(
    allow_software_fallback: bool,
    low_latency: bool,
) -> CFRetained<CFDictionary> {
    let key: &CFString = unsafe {
        if allow_software_fallback {
            kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder
        } else {
            kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder
        }
    };
    let val: &CFType = CFBoolean::new(true);
    let dict = if low_latency {
        let latency = unsafe { kVTVideoEncoderSpecification_EnableLowLatencyRateControl };
        CFDictionary::from_slices(&[key, latency], &[val, val])
    } else {
        CFDictionary::from_slices(&[key], &[val])
    };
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
    source_frame_ref_con: *mut c_void,
    status: i32,
    info_flags: VTEncodeInfoFlags,
    sample_buffer: *mut CMSampleBuffer,
) {
    // SAFETY: The encoder keeps CallbackState alive through completion and invalidation.
    let Some(state) = (unsafe { output_callback_ref_con.cast::<CallbackState>().as_ref() }) else {
        return;
    };
    let Some(slot) = SLOT_IDS
        .iter()
        .position(|id| std::ptr::eq(id, source_frame_ref_con.cast::<usize>()))
    else {
        return;
    };
    let output = if status != 0 {
        Err(EncodeError::VideoToolbox(status))
    } else if info_flags.contains(VTEncodeInfoFlags::FrameDropped) {
        Ok(None)
    } else if let Some(sample) = unsafe { sample_buffer.as_ref() } {
        encoded_sample(state, sample).map(Some)
    } else {
        Err(EncodeError::InvalidSample)
    };
    state.finish(slot, output);
}

fn encoded_sample(
    state: &CallbackState,
    sample_buffer: &CMSampleBuffer,
) -> Result<EncodedFrame, EncodeError> {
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

    let (annex_b, codec_str) =
        extract_annex_b(sample_buffer, state.codec, keyframe).ok_or(EncodeError::InvalidSample)?;
    if keyframe && !matches_requested_profile(state.codec, codec_str.as_deref()) {
        return Err(EncodeError::UnsupportedProfile(state.codec));
    }

    if let Some(codec) = codec_str
        && let Ok(mut guard) = state.codec_string.lock()
    {
        *guard = codec;
    }

    Ok(EncodedFrame {
        timestamp_us,
        keyframe,
        codec_config: keyframe,
        data: annex_b,
    })
}

fn matches_requested_profile(codec: VideoCodec, actual: Option<&str>) -> bool {
    let actual = actual.unwrap_or_default();
    match codec {
        VideoCodec::H264 => actual.starts_with("avc1."),
        VideoCodec::Hevc420 => actual.starts_with("hvc1.1."),
        VideoCodec::HevcMain10 => actual.starts_with("hvc1.2."),
        VideoCodec::Hevc422 | VideoCodec::Hevc444 | VideoCodec::Hevc444EightBit => {
            VideoCodec::hevc_rext_profile(actual) == Some(codec)
        }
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
    let desc = unsafe { sample_buffer.format_description() }?;
    let (length_size, params, codec_string) =
        extract_parameter_sets(&desc, codec.is_hevc(), keyframe)?;
    let mut out = AnnexB::with_capacity(params.len() + total_len);
    out.0.extend_from_slice(&params);
    append_sample(&mut out, &buffer, total_len, length_size)?;
    Some((out, codec_string))
}

fn append_sample(
    out: &mut AnnexB,
    buffer: &CMBlockBuffer,
    total_len: usize,
    length_size: usize,
) -> Option<()> {
    match length_size {
        4 => {
            // Four-byte lengths occupy exactly the space needed for Annex-B start codes.
            let start = out.0.len();
            append_block(&mut out.0, buffer, 0, total_len)?;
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
                    buffer.copy_data_bytes(
                        offset,
                        length_size,
                        NonNull::new(dst.as_mut_ptr())?.cast(),
                    )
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
                append_block(&mut out.0, buffer, offset, size)?;
                offset += size;
            }
        }
        _ => return None,
    }
    Some(())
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

fn nal_length_size(width: i32) -> Option<usize> {
    match width {
        1 | 2 | 4 => Some(width as usize),
        _ => None,
    }
}

fn extract_parameter_sets(
    format_desc: &CMFormatDescription,
    hevc: bool,
    keyframe: bool,
) -> Option<(usize, Vec<u8>, Option<String>)> {
    let get = if hevc {
        CMVideoFormatDescriptionGetHEVCParameterSetAtIndex
    } else {
        CMVideoFormatDescriptionGetH264ParameterSetAtIndex
    };
    let mut count = 0;
    let mut width = 0;
    let status = unsafe {
        get(
            format_desc,
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut count,
            &mut width,
        )
    };
    if status != 0 {
        return None;
    }
    let length_size = nal_length_size(width)?;
    if !keyframe {
        return Some((length_size, Vec::new(), None));
    }

    let sets = (0..count).map(|index| {
        let mut ptr = std::ptr::null();
        let mut size = 0;
        let status = unsafe {
            get(
                format_desc,
                index,
                &mut ptr,
                &mut size,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if status != 0 || ptr.is_null() || size == 0 {
            return None;
        }
        // CoreMedia owns the bytes for the lifetime of this format description.
        Some(unsafe { std::slice::from_raw_parts(ptr, size) })
    });
    let (params, codec) = collect_parameter_sets(hevc, sets)?;
    Some((length_size, params, Some(codec)))
}

fn collect_parameter_sets<'a>(
    hevc: bool,
    sets: impl IntoIterator<Item = Option<&'a [u8]>>,
) -> Option<(Vec<u8>, String)> {
    let mut out = Vec::new();
    let mut codec = None;
    let mut has_vps = false;
    let mut has_pps = false;
    for set in sets {
        let nalu = set?;
        let header = *nalu.first()?;
        let header_size = if hevc { 2 } else { 1 };
        if header & 0x80 != 0 || nalu.len() <= header_size {
            return None;
        }
        if hevc {
            match (header >> 1) & 0x3f {
                32 => has_vps = true,
                33 => codec = Some(parse_hevc_sps_codec_string(nalu)?),
                34 => has_pps = true,
                _ => (),
            }
        } else {
            match header & 0x1f {
                7 => {
                    let [_, profile, constraints, level] = *nalu.first_chunk::<4>()?;
                    codec = Some(format!("avc1.{profile:02x}{constraints:02x}{level:02x}"));
                }
                8 => has_pps = true,
                _ => (),
            }
        }
        out.extend_from_slice(&ANNEX_B_START_CODE);
        out.extend_from_slice(nalu);
    }
    if !has_pps || (hevc && !has_vps) {
        return None;
    }
    Some((out, codec?))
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
    fn short_nal_lengths_copy_both_bytes_from_core_media() {
        use objc2_core_media::kCMBlockBufferAssureMemoryNowFlag;
        let mut bytes = vec![1u8, 1];
        bytes.extend([0x65; 257]);
        bytes.extend([0, 1, 0x41]);
        let mut raw = std::ptr::null_mut();
        // CoreMedia allocates and owns the entire block. The fixture is copied into it.
        let buffer = unsafe {
            assert_eq!(
                CMBlockBuffer::create_with_memory_block(
                    None,
                    std::ptr::null_mut(),
                    bytes.len(),
                    None,
                    std::ptr::null(),
                    0,
                    bytes.len(),
                    kCMBlockBufferAssureMemoryNowFlag,
                    NonNull::from(&mut raw)
                ),
                0
            );
            let buffer = CFRetained::from_raw(NonNull::new(raw).unwrap());
            assert_eq!(
                CMBlockBuffer::replace_data_bytes(
                    NonNull::new(bytes.as_mut_ptr()).unwrap().cast(),
                    &buffer,
                    0,
                    bytes.len()
                ),
                0
            );
            buffer
        };
        let mut out = AnnexB::with_capacity(bytes.len());
        append_sample(&mut out, &buffer, bytes.len(), 2).unwrap();
        assert_eq!(&out[..4], &ANNEX_B_START_CODE);
        assert_eq!(&out[4..261], &[0x65; 257]);
        assert_eq!(&out[261..], &[0, 0, 0, 1, 0x41]);
        assert!(append_sample(&mut out, &buffer, 1, 2).is_none());
        let mut short = AnnexB::with_capacity(2);
        append_sample(&mut short, &buffer, 2, 1).unwrap();
        assert_eq!(&short[..], &[0, 0, 0, 1, 1]);
    }

    #[test]
    fn keyframes_require_supported_lengths_and_all_parameter_set_types() {
        for width in -1..=6 {
            assert_eq!(nal_length_size(width).is_some(), matches!(width, 1 | 2 | 4));
        }
        let avc: &[&[u8]] = &[&[0x67, 100, 0, 51], &[0x68, 1]];
        let hevc: &[&[u8]] = &[
            &[0x40, 1, 1],
            &[0x42, 1, 1, 4, 8, 0, 0, 0, 0xbe, 8, 0, 0, 0, 0, 120],
            &[0x44, 1, 1],
        ];
        for (is_hevc, sets, expected) in [
            (false, avc, "avc1.640033"),
            (true, hevc, "hvc1.4.10.L120.BE.8"),
        ] {
            let valid = sets.iter().copied().map(Some);
            let (_, codec) = collect_parameter_sets(is_hevc, valid.clone()).unwrap();
            assert_eq!(codec, expected);
            assert!(collect_parameter_sets(is_hevc, valid.clone().chain([None])).is_none());
            assert!(
                collect_parameter_sets(is_hevc, valid.clone().chain([Some(&[][..])])).is_none()
            );
            for missing in 0..sets.len() {
                let subset = valid
                    .clone()
                    .enumerate()
                    .filter_map(|(i, set)| (i != missing).then_some(set));
                assert!(collect_parameter_sets(is_hevc, subset).is_none());
            }
        }
        assert!(collect_parameter_sets(false, [Some(&[0x67, 1][..]), Some(avc[1])]).is_none());
    }

    #[test]
    fn aged_and_full_encoder_slots_trigger_nonterminal_completion() {
        let state = CallbackState::new(VideoCodec::H264, "avc1.640033");
        let before = Instant::now();
        let first = state.reserve(Duration::ZERO).unwrap();
        assert!(!state.needs_completion(before));
        assert!(state.needs_completion(Instant::now() + SLOT_TIMEOUT));
        let second = state.reserve(Duration::ZERO).unwrap();
        let next = state
            .reserve_or_complete(Duration::ZERO, || {
                state.finish(first, Ok(None));
                state.finish(second, Ok(None));
                Ok(())
            })
            .unwrap();
        state.finish(next, Ok(None));
        assert!(!state.needs_completion(Instant::now() + SLOT_TIMEOUT));
        assert!(state.reserve(Duration::ZERO).is_ok());
    }

    #[test]
    fn synchronous_submission_and_idle_completion_leave_the_session_reusable() {
        let mut source = SyntheticFrameSource::new(320, 180, 60);
        let mut cfg = EncoderConfig::default_h264(320, 180);
        cfg.allow_software_fallback = true;
        let mut encoder = VideoToolboxEncoder::new(cfg).unwrap();
        let first = source.next_frame(Duration::ZERO).unwrap().unwrap();
        encoder.submit_frame(&first).unwrap();
        encoder.complete_pending().unwrap();
        assert_eq!(encoder.drain_ready().unwrap().len(), 1);
        encoder.bounded_delay = false;
        for _ in 0..3 {
            let raw = source.next_frame(Duration::ZERO).unwrap().unwrap();
            assert_eq!(encoder.submit(&raw).unwrap().len(), 1);
            assert!(!encoder.has_pending());
        }
    }

    #[test]
    fn output_slots_are_bounded_and_released_on_callback_failure_or_drop() {
        let state = Arc::new(CallbackState::new(VideoCodec::H264, "avc1.640033"));
        let first = state.reserve(Duration::ZERO).unwrap();
        let second = state.reserve(Duration::ZERO).unwrap();
        assert_ne!(first, second);
        assert!(matches!(
            state.reserve(Duration::from_millis(2)),
            Err(EncodeError::Timeout)
        ));
        let worker = Arc::clone(&state);
        let task = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(5));
            unsafe {
                compression_output_callback(
                    Arc::as_ptr(&worker).cast_mut().cast(),
                    std::ptr::from_ref(&SLOT_IDS[first]).cast_mut().cast(),
                    -1,
                    VTEncodeInfoFlags::empty(),
                    std::ptr::null_mut(),
                );
            }
        });
        assert_eq!(state.reserve(Duration::from_secs(1)).unwrap(), first);
        task.join().unwrap();
        assert!(matches!(state.drain(), Err(EncodeError::VideoToolbox(-1))));
        unsafe {
            compression_output_callback(
                Arc::as_ptr(&state).cast_mut().cast(),
                std::ptr::from_ref(&SLOT_IDS[second]).cast_mut().cast(),
                0,
                VTEncodeInfoFlags::FrameDropped,
                std::ptr::null_mut(),
            );
        }
        state.finish(second, Ok(None));
        assert!(state.drain().unwrap().is_empty());
        assert_eq!(state.reserve(Duration::ZERO).unwrap(), second);
        assert!(matches!(
            state.reserve(Duration::ZERO),
            Err(EncodeError::Timeout)
        ));
    }

    #[test]
    fn asynchronous_frames_drain_in_order_and_flush_closes_the_session() {
        let mut source = SyntheticFrameSource::new(320, 180, 60);
        let mut cfg = EncoderConfig::default_h264(320, 180);
        cfg.allow_software_fallback = true;
        let mut encoder = VideoToolboxEncoder::new(cfg).unwrap();
        let mut frames = vec![];
        for _ in 0..16 {
            let frame = source.next_frame(Duration::ZERO).unwrap().unwrap();
            frames.extend(encoder.submit(&frame).unwrap());
            frames.extend(encoder.drain_ready().unwrap());
        }
        frames.extend(encoder.flush().unwrap());
        assert_eq!(frames.len(), 16);
        assert!(frames[0].keyframe);
        assert!(
            frames
                .windows(2)
                .all(|pair| pair[0].timestamp_us < pair[1].timestamp_us)
        );
        assert!(!encoder.has_pending());
        assert!(encoder.last_encode_duration() > Duration::ZERO);
        assert!(encoder.flush().unwrap().is_empty());
        let frame = source.next_frame(Duration::ZERO).unwrap().unwrap();
        assert!(matches!(encoder.submit(&frame), Err(EncodeError::Closed)));
    }

    #[test]
    fn rapid_session_replacement_releases_callback_state_with_work_pending() {
        let mut source = SyntheticFrameSource::new(320, 180, 60);
        let mut cfg = EncoderConfig::default_h264(320, 180);
        cfg.allow_software_fallback = true;
        for qp in [None, Some(36), Some(32)].into_iter().cycle().take(12) {
            cfg.max_allowed_frame_qp = qp;
            let mut encoder = VideoToolboxEncoder::new(cfg).unwrap();
            let context = Arc::downgrade(&encoder.shared_state);
            for _ in 0..MAX_INFLIGHT_FRAMES {
                let frame = source.next_frame(Duration::ZERO).unwrap().unwrap();
                encoder.submit(&frame).unwrap();
            }
            drop(encoder);
            assert!(context.upgrade().is_none());
        }
    }

    #[test]
    fn hevc_profiles_encode_a_keyframe_or_select_a_supported_fallback() {
        let mut source = SyntheticFrameSource::new(640, 360, 60);
        let mut cfg = EncoderConfig::default_h264(640, 360);
        cfg.allow_software_fallback = true;
        for requested in [VideoCodec::HevcMain10, VideoCodec::Hevc444] {
            cfg.codec = requested;
            let mut encoder = crate::encode::create_platform_encoder_with_fallback(cfg).unwrap();
            assert!(requested.fallback_chain().contains(&encoder.codec()));
            let raw = source.next_frame(Duration::ZERO).unwrap().unwrap();
            let mut output = encoder.submit(&raw).unwrap();
            output.extend(encoder.flush().unwrap());
            assert_eq!(output.len(), 1);
            assert!(output[0].keyframe);
            let codec = encoder.codec_string();
            assert!(matches_requested_profile(encoder.codec(), Some(&codec)));
            eprintln!(
                "Requested {requested:?}, active {:?} ({codec})",
                encoder.codec()
            );
        }
    }

    #[test]
    fn rext_constraint_bytes_distinguish_chroma_and_depth() {
        for (byte, expected, profile) in [
            (0xbd, "hvc1.4.10.L120.BD.8", Some(VideoCodec::Hevc422)),
            (0xbc, "hvc1.4.10.L120.BC.8", Some(VideoCodec::Hevc444)),
            (
                0xbe,
                "hvc1.4.10.L120.BE.8",
                Some(VideoCodec::Hevc444EightBit),
            ),
        ] {
            let sps = [0x42, 1, 1, 4, 8, 0, 0, 0, byte, 8, 0, 0, 0, 0, 120];
            let actual = parse_hevc_sps_codec_string(&sps);
            assert_eq!(actual.as_deref(), Some(expected));
            for codec in [
                VideoCodec::Hevc422,
                VideoCodec::Hevc444,
                VideoCodec::Hevc444EightBit,
            ] {
                assert_eq!(
                    matches_requested_profile(codec, actual.as_deref()),
                    Some(codec) == profile
                );
            }
        }
        assert_eq!(
            default_codec_string_for_config(VideoCodec::Hevc444, 3840, 2160),
            "hvc1.4.10.L153.BC.8"
        );
        assert_eq!(
            default_codec_string_for_config(VideoCodec::HevcMain10, 1920, 1080),
            "hvc1.2.4.L120.B0"
        );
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
        let mut frames = match encoder.encode(&raw) {
            Err(EncodeError::UnsupportedProfile(VideoCodec::Hevc422)) => {
                // The source pixel format can constrain the profile at first submission.
                cfg.codec = VideoCodec::Hevc420;
                encoder = crate::encode::create_platform_encoder_with_fallback(cfg).unwrap();
                encoder.encode(&raw).unwrap()
            }
            result => result.expect("encode frame"),
        };
        frames.extend(encoder.flush().expect("flush encoder"));

        assert_eq!(frames.len(), 1);
        assert!(frames[0].keyframe && frames[0].codec_config);
        assert!(
            VideoCodec::Hevc422
                .fallback_chain()
                .contains(&encoder.codec())
        );
        assert!(matches_requested_profile(
            encoder.codec(),
            Some(&encoder.codec_string())
        ));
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
