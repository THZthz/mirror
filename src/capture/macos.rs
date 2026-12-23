use std::collections::VecDeque;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::time::{Duration, Instant};

use block2::RcBlock;
use dispatch2::{DispatchQueue, DispatchQueueAttr, DispatchRetained};
use objc2::rc::Retained;
use objc2::runtime::{NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{AnyThread, DefinedClass, define_class, msg_send};
use objc2_core_audio_types::{AudioBuffer, AudioBufferList};
use objc2_core_foundation::{CFDictionary, CFNumber, CFRetained, CFString, CFType};
use objc2_core_graphics::{
    CGDisplayBounds, CGDisplayCopyDisplayMode, CGDisplayIsMain, CGGetActiveDisplayList,
    CGMainDisplayID, kCGColorSpaceSRGB, kCGDisplayStreamYCbCrMatrix_ITU_R_709_2,
};
use objc2_core_media::{
    CMBlockBuffer, CMSampleBuffer, CMTime,
    kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
};
use objc2_core_video::{
    CVPixelBuffer, CVPixelBufferGetHeight, CVPixelBufferGetPixelFormatType, CVPixelBufferGetWidth,
    kCVImageBufferColorPrimariesKey, kCVImageBufferTransferFunctionKey,
    kCVImageBufferYCbCrMatrixKey, kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
    kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
    kCVPixelFormatType_422YpCbCr10BiPlanarVideoRange,
    kCVPixelFormatType_444YpCbCr10BiPlanarFullRange, kCVPixelFormatType_ARGB2101010LEPacked,
};
use objc2_foundation::{NSArray, NSError};
use objc2_screen_capture_kit::{
    SCCaptureResolutionType, SCContentFilter, SCDisplay, SCFrameStatus, SCShareableContent,
    SCStream, SCStreamConfiguration, SCStreamDelegate, SCStreamFrameInfoStatus, SCStreamOutput,
    SCStreamOutputType,
};
use tracing::{debug, info, warn};

use super::power::DisplayWakeGuard;
use super::{
    CaptureError, CaptureReconfigure, CaptureSource, CapturedAudioPcm, CapturedFrame,
    DisplayGeometry, DisplayInfo, FrameBuffer,
};
use crate::config::{ColorRange, ResolutionScale};

/// Debounce after the last live screen update before emitting a still-frame quality refresh.
const STILL_REFRESH_DELAY: Duration = Duration::from_millis(600);
/// Minimum cooldown between still-frame forced IDRs to avoid HiDPI IDR spikes during typing/scrolling.
const STILL_REFRESH_COOLDOWN: Duration = Duration::from_secs(5);

fn allow_still_refresh_idr(last_idr_at: Option<Instant>, now: Instant, cooldown: Duration) -> bool {
    last_idr_at.is_none_or(|prev| now.saturating_duration_since(prev) >= cooldown)
}
const AUDIO_SAMPLE_RATE: u32 = 48_000;
const AUDIO_CHANNELS: u8 = 2;
const MAX_PENDING_AUDIO_CHUNKS: usize = 32;

/// Thread-safe wrapper around a retained read-only CoreVideo pixel buffer.
#[derive(Clone)]
pub struct SendPixelBuffer(pub CFRetained<CVPixelBuffer>);

// SAFETY: IOSurface-backed CVPixelBuffers delivered by ScreenCaptureKit are immutable after
// delivery and reference-counted via thread-safe CoreFoundation retain/release.
unsafe impl Send for SendPixelBuffer {}
unsafe impl Sync for SendPixelBuffer {}

impl std::fmt::Debug for SendPixelBuffer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SendPixelBuffer")
            .field("width", &CVPixelBufferGetWidth(&self.0))
            .field("height", &CVPixelBufferGetHeight(&self.0))
            .finish()
    }
}

struct SharedCaptureState {
    latest: Option<PendingFrame>,
    audio_chunks: VecDeque<CapturedAudioPcm>,
    stopped_error: Option<String>,
    closed: bool,
    started_at: Instant,
    last_screen_status: Option<SCFrameStatus>,
}

struct PendingFrame {
    pixel_buffer: SendPixelBuffer,
    width: u32,
    height: u32,
    captured_at: Instant,
}

struct OutputIvars {
    state: Arc<(Mutex<SharedCaptureState>, Condvar)>,
    logged_first_frame_color: AtomicBool,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[ivars = OutputIvars]
    struct CaptureDelegate;

    unsafe impl NSObjectProtocol for CaptureDelegate {}

    unsafe impl SCStreamOutput for CaptureDelegate {
        #[unsafe(method(stream:didOutputSampleBuffer:ofType:))]
        unsafe fn stream_did_output_sample_buffer_of_type(
            &self,
            _stream: &SCStream,
            sample_buffer: &CMSampleBuffer,
            output_type: SCStreamOutputType,
        ) {
            if output_type == SCStreamOutputType::Screen {
                let status = screen_frame_status(sample_buffer);
                let (lock, _) = &*self.ivars().state;
                {
                    let mut guard = lock.lock().expect("capture state lock poisoned");
                    if status != guard.last_screen_status {
                        // Idle/complete can alternate frequently on a normal desktop; only log unusual states.
                        if status.is_some_and(|s| {
                            s != SCFrameStatus::Complete && s != SCFrameStatus::Idle
                        }) {
                            info!(?status, "ScreenCaptureKit frame status changed");
                        }
                        guard.last_screen_status = status;
                    }
                }
                if status.is_some_and(|s| s != SCFrameStatus::Complete) {
                    return;
                }
                let Some(image_buf) = (unsafe { sample_buffer.image_buffer() }) else {
                    return;
                };
                let width = CVPixelBufferGetWidth(&image_buf) as u32;
                let height = CVPixelBufferGetHeight(&image_buf) as u32;
                if width == 0 || height == 0 {
                    return;
                }

                if !self
                    .ivars()
                    .logged_first_frame_color
                    .swap(true, Ordering::Relaxed)
                {
                    let actual_format = CVPixelBufferGetPixelFormatType(&image_buf);
                    let primaries = unsafe {
                        cv_buffer_string_attachment(&image_buf, kCVImageBufferColorPrimariesKey)
                    };
                    let transfer = unsafe {
                        cv_buffer_string_attachment(&image_buf, kCVImageBufferTransferFunctionKey)
                    };
                    let ycbcr_matrix = unsafe {
                        cv_buffer_string_attachment(&image_buf, kCVImageBufferYCbCrMatrixKey)
                    };
                    info!(
                        pixel_format = %fourcc_to_string(actual_format),
                        primaries = primaries.as_deref().unwrap_or("<unset>"),
                        transfer = transfer.as_deref().unwrap_or("<unset>"),
                        ycbcr_matrix = ycbcr_matrix.as_deref().unwrap_or("<unset>"),
                        "ScreenCaptureKit first frame CVPixelBuffer color attachments"
                    );
                }

                let ivars = self.ivars();
                let (lock, cv) = &*ivars.state;
                let mut guard = lock.lock().expect("capture state lock poisoned");
                guard.latest = Some(PendingFrame {
                    pixel_buffer: SendPixelBuffer(image_buf),
                    width,
                    height,
                    captured_at: Instant::now(),
                });
                cv.notify_one();
            } else if output_type == SCStreamOutputType::Audio
                && let Some(samples) = extract_interleaved_stereo_f32(sample_buffer)
                && !samples.is_empty()
            {
                let ivars = self.ivars();
                let (lock, _cv) = &*ivars.state;
                let mut guard = lock.lock().expect("capture state lock poisoned");
                let timestamp_us = guard.started_at.elapsed().as_micros() as u64;
                if guard.audio_chunks.len() >= MAX_PENDING_AUDIO_CHUNKS {
                    guard.audio_chunks.pop_front();
                }
                guard.audio_chunks.push_back(CapturedAudioPcm {
                    timestamp_us,
                    sample_rate: AUDIO_SAMPLE_RATE,
                    channels: AUDIO_CHANNELS,
                    samples,
                });
            }
        }
    }

    unsafe impl SCStreamDelegate for CaptureDelegate {
        #[unsafe(method(stream:didStopWithError:))]
        unsafe fn stream_did_stop_with_error(&self, _stream: &SCStream, error: &NSError) {
            let message = error.localizedDescription().to_string();
            warn!(error = %message, "ScreenCaptureKit stream stopped with error");
            let (lock, cv) = &*self.ivars().state;
            let mut guard = lock.lock().expect("capture state lock poisoned");
            guard.stopped_error = Some(message);
            cv.notify_all();
        }
    }
);

fn cv_buffer_string_attachment(image_buf: &CVPixelBuffer, key: &CFString) -> Option<String> {
    let value = unsafe { image_buf.attachment(key, std::ptr::null_mut()) }?;
    value.downcast_ref::<CFString>().map(|s| s.to_string())
}

/// ScreenCaptureKit supplies a status number in the first sample attachment dictionary.
fn screen_frame_status(sample: &CMSampleBuffer) -> Option<SCFrameStatus> {
    // SAFETY: The retained sample attachment array and its CF objects stay alive during access.
    unsafe {
        let attachments = sample.sample_attachments_array(false)?;
        if attachments.count() == 0 {
            return None;
        }
        let value = attachments.value_at_index(0).cast::<CFType>().as_ref()?;
        let dictionary = value.downcast_ref::<CFDictionary>()?;
        let key =
            SCStreamFrameInfoStatus as *const objc2_foundation::NSString as *const std::ffi::c_void;
        let value = dictionary.value(key).cast::<CFType>().as_ref()?;
        let status = value.downcast_ref::<CFNumber>()?.as_i64()?;
        Some(SCFrameStatus(status as _))
    }
}

impl CaptureDelegate {
    fn new(state: Arc<(Mutex<SharedCaptureState>, Condvar)>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(OutputIvars {
            state,
            logged_first_frame_color: AtomicBool::new(false),
        });
        unsafe { msg_send![super(this), init] }
    }
}

/// Extracts interleaved 2-channel f32 PCM from a ScreenCaptureKit audio `CMSampleBuffer`.
fn extract_interleaved_stereo_f32(sample_buffer: &CMSampleBuffer) -> Option<Vec<f32>> {
    let mut needed_size: usize = 0;
    let probe_rc = unsafe {
        sample_buffer.audio_buffer_list_with_retained_block_buffer(
            &mut needed_size,
            std::ptr::null_mut(),
            0,
            None,
            None,
            kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
            std::ptr::null_mut(),
        )
    };
    if probe_rc != 0 || needed_size < std::mem::size_of::<AudioBufferList>() {
        return None;
    }

    // Allocate 16-byte aligned backing storage for the variable-length AudioBufferList.
    let u128_count = needed_size.div_ceil(std::mem::size_of::<u128>());
    let mut storage = vec![0u128; u128_count];
    let abl_ptr = storage.as_mut_ptr().cast::<AudioBufferList>();
    let mut raw_block_buf: *mut CMBlockBuffer = std::ptr::null_mut();

    let rc = unsafe {
        sample_buffer.audio_buffer_list_with_retained_block_buffer(
            std::ptr::null_mut(),
            abl_ptr,
            u128_count * std::mem::size_of::<u128>(),
            None,
            None,
            kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
            &mut raw_block_buf,
        )
    };

    // Retain ownership of the returned CMBlockBuffer so it is released when this function exits.
    let _retained_block =
        NonNull::new(raw_block_buf).map(|ptr| unsafe { CFRetained::from_raw(ptr) });

    if rc != 0 {
        return None;
    }

    let num_buffers = unsafe { (*abl_ptr).mNumberBuffers } as usize;
    if num_buffers == 0 {
        return None;
    }

    let first_buf_ptr = unsafe { std::ptr::addr_of!((*abl_ptr).mBuffers).cast::<AudioBuffer>() };
    let buffers = unsafe { std::slice::from_raw_parts(first_buf_ptr, num_buffers) };

    if num_buffers == 1 {
        let b0 = &buffers[0];
        if b0.mData.is_null() || b0.mDataByteSize == 0 {
            return None;
        }
        let sample_count = (b0.mDataByteSize as usize) / std::mem::size_of::<f32>();
        let raw = unsafe { std::slice::from_raw_parts(b0.mData.cast::<f32>(), sample_count) };
        if b0.mNumberChannels >= 2 {
            return Some(raw.to_vec());
        }
        // Duplicate mono channel into stereo.
        let mut stereo = Vec::with_capacity(raw.len() * 2);
        for &s in raw {
            stereo.push(s);
            stereo.push(s);
        }
        return Some(stereo);
    }

    // Non-interleaved (planar) audio buffers: interleave channel 0 and channel 1.
    let left_buf = &buffers[0];
    let right_buf = &buffers[1];
    if left_buf.mData.is_null() || right_buf.mData.is_null() {
        return None;
    }
    let left_len = (left_buf.mDataByteSize as usize) / std::mem::size_of::<f32>();
    let right_len = (right_buf.mDataByteSize as usize) / std::mem::size_of::<f32>();
    let frames = left_len.min(right_len);
    if frames == 0 {
        return None;
    }
    let left = unsafe { std::slice::from_raw_parts(left_buf.mData.cast::<f32>(), frames) };
    let right = unsafe { std::slice::from_raw_parts(right_buf.mData.cast::<f32>(), frames) };

    let mut interleaved = Vec::with_capacity(frames * 2);
    for i in 0..frames {
        interleaved.push(left[i]);
        interleaved.push(right[i]);
    }
    Some(interleaved)
}

/// Queries logical and scaled pixel geometry for the given `CGDirectDisplayID`.
pub fn query_display_geometry(
    display_id: u32,
    hidpi: bool,
    scale: ResolutionScale,
) -> DisplayGeometry {
    let bounds = CGDisplayBounds(display_id);
    let logical_width = bounds.size.width.round().max(1.0) as u32;
    let logical_height = bounds.size.height.round().max(1.0) as u32;

    let (native_px_w, native_px_h) = CGDisplayCopyDisplayMode(display_id)
        .map(|mode| {
            let pw = objc2_core_graphics::CGDisplayMode::pixel_width(Some(&mode)) as u32;
            let ph = objc2_core_graphics::CGDisplayMode::pixel_height(Some(&mode)) as u32;
            (pw.max(logical_width), ph.max(logical_height))
        })
        .unwrap_or((logical_width, logical_height));

    let raw_scale = ((native_px_w as f64) / (logical_width as f64))
        .round()
        .max(1.0) as u32;

    let (base_px_w, base_px_h, scale_factor) = if hidpi {
        (native_px_w & !1, native_px_h & !1, raw_scale)
    } else {
        (logical_width & !1, logical_height & !1, 1)
    };

    DisplayGeometry {
        display_id,
        pixel_width: scale.scale_even(base_px_w),
        pixel_height: scale.scale_even(base_px_h),
        logical_width,
        logical_height,
        scale_factor,
    }
}

/// Queries logical and native pixel geometry for `CGMainDisplayID()`.
pub fn query_main_display_geometry(hidpi: bool) -> DisplayGeometry {
    query_display_geometry(CGMainDisplayID(), hidpi, ResolutionScale::Native100)
}

/// Enumerates all active CoreGraphics displays sorted with the main display first.
pub fn list_active_displays(hidpi: bool) -> Vec<DisplayInfo> {
    let mut ids = [0u32; 16];
    let mut count: u32 = 0;
    let rc = unsafe { CGGetActiveDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) };
    let slice = if rc.0 == 0 && count > 0 {
        &ids[..count.min(ids.len() as u32) as usize]
    } else {
        let main = CGMainDisplayID();
        return vec![display_info_for_id(main, 1, hidpi)];
    };

    let mut displays: Vec<DisplayInfo> = slice
        .iter()
        .enumerate()
        .map(|(idx, &id)| display_info_for_id(id, idx + 1, hidpi))
        .collect();
    displays.sort_by_key(|d| !d.is_main);
    displays
}

fn display_info_for_id(display_id: u32, index: usize, hidpi: bool) -> DisplayInfo {
    let geom = query_display_geometry(display_id, hidpi, ResolutionScale::Native100);
    let is_main = CGDisplayIsMain(display_id);
    let name = if is_main {
        format!(
            "Main Display ({}x{})",
            geom.logical_width, geom.logical_height
        )
    } else {
        format!(
            "Display {index} ({}x{})",
            geom.logical_width, geom.logical_height
        )
    };
    DisplayInfo {
        id: display_id,
        name,
        pixel_width: geom.pixel_width,
        pixel_height: geom.pixel_height,
        logical_width: geom.logical_width,
        logical_height: geom.logical_height,
        scale_factor: geom.scale_factor,
        is_main,
    }
}

struct ActiveStream {
    stream: Retained<SCStream>,
    _delegate: Retained<CaptureDelegate>,
    _video_queue: DispatchRetained<DispatchQueue>,
    _audio_queue: Option<DispatchRetained<DispatchQueue>>,
    state: Arc<(Mutex<SharedCaptureState>, Condvar)>,
}

impl ActiveStream {
    fn stop(&self) {
        let (lock, cv) = &*self.state;
        {
            let mut guard = lock.lock().expect("capture state lock poisoned");
            guard.closed = true;
            cv.notify_all();
        }
        let (tx, rx) = mpsc::sync_channel::<()>(1);
        let stop_block = RcBlock::new(move |_err: *mut NSError| {
            let _ = tx.send(());
        });
        unsafe {
            self.stream
                .stopCaptureWithCompletionHandler(Some(&stop_block));
        }
        let _ = rx.recv_timeout(Duration::from_secs(2));
    }
}

/// Returns the ordered ScreenCaptureKit pixel format candidates for the requested chroma depth and range.
fn candidate_pixel_formats(high_chroma_10bit: bool, color_range: ColorRange) -> &'static [u32] {
    match (high_chroma_10bit, color_range) {
        (true, ColorRange::Full) => &[
            kCVPixelFormatType_444YpCbCr10BiPlanarFullRange,
            kCVPixelFormatType_ARGB2101010LEPacked,
            kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
            kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
        ],
        (true, ColorRange::Video) => &[
            kCVPixelFormatType_ARGB2101010LEPacked,
            kCVPixelFormatType_422YpCbCr10BiPlanarVideoRange,
            kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
        ],
        (false, ColorRange::Full) => &[
            kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
            kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
        ],
        (false, ColorRange::Video) => &[kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange],
    }
}

fn is_high_chroma_10bit_format(pixel_format: u32) -> bool {
    pixel_format == kCVPixelFormatType_444YpCbCr10BiPlanarFullRange
        || pixel_format == kCVPixelFormatType_ARGB2101010LEPacked
        || pixel_format == kCVPixelFormatType_422YpCbCr10BiPlanarVideoRange
}

fn uses_ycbcr_color_matrix_override(pixel_format: u32) -> bool {
    pixel_format == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
        || pixel_format == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
}

fn fourcc_to_string(code: u32) -> String {
    let bytes = code.to_be_bytes();
    if bytes.iter().all(|b| b.is_ascii_graphic() || *b == b' ') {
        String::from_utf8_lossy(&bytes).into_owned()
    } else {
        format!("0x{code:08x}")
    }
}

/// Native macOS ScreenCaptureKit capture source supporting multi-display, scaling, and system audio.
pub struct ScreenCaptureKitSource {
    fps: u32,
    hidpi: bool,
    color_range: ColorRange,
    scale: ResolutionScale,
    high_chroma_10bit: bool,
    active_pixel_format: u32,
    capture_audio: bool,
    geometry: DisplayGeometry,
    active: ActiveStream,
    _wake_guard: DisplayWakeGuard,
    started_at: Instant,
    seq: u64,
    last_sent_buffer: Option<SendPixelBuffer>,
    last_motion_at: Option<Instant>,
    still_refresh_pending: bool,
    last_still_refresh_at: Option<Instant>,
}

// SAFETY: SCStream and DispatchQueue handles are managed exclusively by this struct on the
// capture thread and stopped cleanly in Drop.
unsafe impl Send for ScreenCaptureKitSource {}

impl ScreenCaptureKitSource {
    fn try_restore_previous_stream(&mut self, cause: &CaptureError) {
        warn!(
            error = %cause,
            display_id = self.geometry.display_id,
            width = self.geometry.pixel_width,
            height = self.geometry.pixel_height,
            high_chroma_10bit = self.high_chroma_10bit,
            color_range = ?self.color_range,
            capture_audio = self.capture_audio,
            "capture reconfigure failed; attempting to restore previous ScreenCaptureKit stream"
        );
        match start_sc_stream(
            self.geometry.display_id,
            self.geometry,
            self.fps,
            self.hidpi,
            self.high_chroma_10bit,
            self.color_range,
            self.capture_audio,
            self.started_at,
        ) {
            Ok((restored, pixel_format)) => {
                self.active = restored;
                self.active_pixel_format = pixel_format;
                self.high_chroma_10bit = is_high_chroma_10bit_format(pixel_format);
                info!(
                    display_id = self.geometry.display_id,
                    pixel_format = %fourcc_to_string(pixel_format),
                    "restored previous ScreenCaptureKit stream after reconfigure error"
                );
            }
            Err(restore_err) => {
                warn!(
                    error = %restore_err,
                    "failed to restore previous ScreenCaptureKit stream; capture remains stopped"
                );
            }
        }
    }

    pub fn start(fps: u32, hidpi: bool, color_range: ColorRange) -> Result<Self, CaptureError> {
        let wake_guard = DisplayWakeGuard::acquire("Mirror remote desktop streaming session");
        let started_at = Instant::now();
        let display_id = CGMainDisplayID();
        let scale = ResolutionScale::Native100;
        let geometry = query_display_geometry(display_id, hidpi, scale);

        let (active, active_pixel_format) = start_sc_stream(
            display_id,
            geometry,
            fps,
            hidpi,
            false,
            color_range,
            false,
            started_at,
        )?;

        Ok(Self {
            fps,
            hidpi,
            color_range,
            scale,
            high_chroma_10bit: is_high_chroma_10bit_format(active_pixel_format),
            active_pixel_format,
            capture_audio: false,
            geometry,
            active,
            _wake_guard: wake_guard,
            started_at,
            seq: 0,
            last_sent_buffer: None,
            last_motion_at: None,
            still_refresh_pending: false,
            last_still_refresh_at: None,
        })
    }
}

#[allow(clippy::too_many_arguments)]
fn start_sc_stream(
    target_display_id: u32,
    geometry: DisplayGeometry,
    fps: u32,
    hidpi: bool,
    high_chroma_10bit: bool,
    color_range: ColorRange,
    capture_audio: bool,
    started_at: Instant,
) -> Result<(ActiveStream, u32), CaptureError> {
    let (tx, rx) = mpsc::sync_channel::<Result<Retained<SCDisplay>, String>>(1);
    let completion = RcBlock::new(move |content: *mut SCShareableContent, err: *mut NSError| {
        if !err.is_null() {
            let msg = unsafe { &*err }.localizedDescription().to_string();
            let _ = tx.send(Err(msg));
            return;
        }
        if content.is_null() {
            let _ = tx.send(Err("SCShareableContent returned null".to_owned()));
            return;
        }
        let content = unsafe { &*content };
        let displays = unsafe { content.displays() };
        let chosen = displays
            .iter()
            .find(|d| unsafe { d.displayID() } == target_display_id)
            .or_else(|| displays.iter().next());
        match chosen {
            Some(display) => {
                let _ = tx.send(Ok(display));
            }
            None => {
                let _ = tx.send(Err("no active displays returned by ScreenCaptureKit".into()));
            }
        }
    });

    unsafe {
        SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(
            false,
            true,
            &completion,
        );
    }

    let display = rx
        .recv_timeout(Duration::from_secs(10))
        .map_err(|_| CaptureError::StreamFailed("timed out querying SCShareableContent".into()))?
        .map_err(CaptureError::PermissionDenied)?;

    let excluded_windows = NSArray::new();
    let filter = unsafe {
        SCContentFilter::initWithDisplay_excludingWindows(
            SCContentFilter::alloc(),
            &display,
            &excluded_windows,
        )
    };

    let candidates = candidate_pixel_formats(high_chroma_10bit, color_range);
    let mut last_error: Option<CaptureError> = None;

    for (idx, &pixel_format) in candidates.iter().enumerate() {
        let config = unsafe { SCStreamConfiguration::new() };
        unsafe {
            config.setWidth(geometry.pixel_width as usize);
            config.setHeight(geometry.pixel_height as usize);
            config.setMinimumFrameInterval(CMTime {
                value: 1,
                timescale: fps.max(1) as i32,
                flags: objc2_core_media::CMTimeFlags(1),
                epoch: 0,
            });
            config.setPixelFormat(pixel_format);
            // Map the captured desktop into sRGB; only static global CFString constants may be
            // passed to ScreenCaptureKit's unretained color space/matrix setters.
            config.setColorSpaceName(kCGColorSpaceSRGB);
            if uses_ycbcr_color_matrix_override(pixel_format) {
                config.setColorMatrix(kCGDisplayStreamYCbCrMatrix_ITU_R_709_2);
            }
            config.setShowsCursor(true);
            config.setCapturesAudio(capture_audio);
            if capture_audio {
                config.setSampleRate(AUDIO_SAMPLE_RATE as isize);
                config.setChannelCount(AUDIO_CHANNELS as isize);
                config.setExcludesCurrentProcessAudio(true);
            }
            config.setQueueDepth(3);
            config.setCaptureResolution(if hidpi {
                SCCaptureResolutionType::Best
            } else {
                SCCaptureResolutionType::Nominal
            });
        }

        let state = Arc::new((
            Mutex::new(SharedCaptureState {
                latest: None,
                audio_chunks: VecDeque::new(),
                stopped_error: None,
                closed: false,
                started_at,
                last_screen_status: None,
            }),
            Condvar::new(),
        ));
        let delegate = CaptureDelegate::new(Arc::clone(&state));
        let stream_delegate = ProtocolObject::from_ref(&*delegate);
        let stream_output = ProtocolObject::from_ref(&*delegate);

        let stream = unsafe {
            SCStream::initWithFilter_configuration_delegate(
                SCStream::alloc(),
                &filter,
                &config,
                Some(stream_delegate),
            )
        };

        let video_queue = DispatchQueue::new("dev.mirror.screencapture", DispatchQueueAttr::SERIAL);
        let add_video_res = unsafe {
            stream
                .addStreamOutput_type_sampleHandlerQueue_error(
                    stream_output,
                    SCStreamOutputType::Screen,
                    Some(&video_queue),
                )
                .map_err(|err| CaptureError::StreamFailed(err.localizedDescription().to_string()))
        };
        if let Err(err) = add_video_res {
            if idx + 1 < candidates.len() {
                warn!(
                    pixel_format = %fourcc_to_string(pixel_format),
                    error = %err,
                    "ScreenCaptureKit rejected screen output for pixel format; trying fallback"
                );
                last_error = Some(err);
                continue;
            }
            return Err(err);
        }

        let audio_queue = if capture_audio {
            let q = DispatchQueue::new("dev.mirror.screencapture.audio", DispatchQueueAttr::SERIAL);
            let add_audio_res = unsafe {
                stream
                    .addStreamOutput_type_sampleHandlerQueue_error(
                        stream_output,
                        SCStreamOutputType::Audio,
                        Some(&q),
                    )
                    .map_err(|err| {
                        CaptureError::StreamFailed(err.localizedDescription().to_string())
                    })
            };
            if let Err(err) = add_audio_res {
                if idx + 1 < candidates.len() {
                    warn!(
                        pixel_format = %fourcc_to_string(pixel_format),
                        error = %err,
                        "ScreenCaptureKit rejected audio output for pixel format; trying fallback"
                    );
                    last_error = Some(err);
                    continue;
                }
                return Err(err);
            }
            Some(q)
        } else {
            None
        };

        let (start_tx, start_rx) = mpsc::sync_channel::<Result<(), (isize, String)>>(1);
        let start_block = RcBlock::new(move |err: *mut NSError| {
            if err.is_null() {
                let _ = start_tx.send(Ok(()));
            } else {
                let ns_err = unsafe { &*err };
                let code = ns_err.code();
                let msg = ns_err.localizedDescription().to_string();
                let _ = start_tx.send(Err((code, msg)));
            }
        });
        unsafe {
            stream.startCaptureWithCompletionHandler(Some(&start_block));
        }

        let start_res = start_rx
            .recv_timeout(Duration::from_secs(10))
            .map_err(|_| CaptureError::StreamFailed("timed out starting SCStream".into()))
            .and_then(|res| res.map_err(|(code, msg)| classify_sc_start_error(code, msg)));

        match start_res {
            Ok(()) => {
                let active_high_chroma = is_high_chroma_10bit_format(pixel_format);
                info!(
                    display_id = target_display_id,
                    pixel_width = geometry.pixel_width,
                    pixel_height = geometry.pixel_height,
                    logical_width = geometry.logical_width,
                    logical_height = geometry.logical_height,
                    scale_factor = geometry.scale_factor,
                    pixel_format = %fourcc_to_string(pixel_format),
                    color_range = ?color_range,
                    high_chroma_10bit = active_high_chroma,
                    capture_audio,
                    fps,
                    "ScreenCaptureKit capture started"
                );
                return Ok((
                    ActiveStream {
                        stream,
                        _delegate: delegate,
                        _video_queue: video_queue,
                        _audio_queue: audio_queue,
                        state,
                    },
                    pixel_format,
                ));
            }
            Err(err @ CaptureError::PermissionDenied(_)) => {
                return Err(err);
            }
            Err(err) => {
                if idx + 1 < candidates.len() {
                    warn!(
                        pixel_format = %fourcc_to_string(pixel_format),
                        error = %err,
                        "ScreenCaptureKit failed to start with pixel format; trying fallback"
                    );
                    last_error = Some(err);
                    continue;
                }
                return Err(err);
            }
        }
    }

    Err(last_error
        .unwrap_or_else(|| CaptureError::StreamFailed("no capture pixel formats available".into())))
}

impl CaptureSource for ScreenCaptureKitSource {
    fn geometry(&self) -> DisplayGeometry {
        self.geometry
    }

    fn list_displays(&self) -> Vec<DisplayInfo> {
        list_active_displays(self.hidpi)
    }

    fn drain_audio(&mut self) -> Vec<CapturedAudioPcm> {
        let (lock, _cv) = &*self.active.state;
        let mut guard = lock.lock().expect("capture state lock poisoned");
        guard.audio_chunks.drain(..).collect()
    }

    fn reconfigure(&mut self, req: CaptureReconfigure) -> Result<DisplayGeometry, CaptureError> {
        let next_display = req.display_id.unwrap_or(self.geometry.display_id);
        let next_geometry = query_display_geometry(next_display, self.hidpi, req.scale);
        if next_geometry == self.geometry
            && req.scale == self.scale
            && req.high_chroma_10bit == self.high_chroma_10bit
            && req.capture_audio == self.capture_audio
        {
            return Ok(self.geometry);
        }

        info!(
            display_id = next_display,
            width = next_geometry.pixel_width,
            height = next_geometry.pixel_height,
            scale = ?req.scale,
            high_chroma_10bit = req.high_chroma_10bit,
            color_range = ?self.color_range,
            capture_audio = req.capture_audio,
            "reconfiguring ScreenCaptureKit stream"
        );

        self.active.stop();
        let (next_stream, active_pixel_format) = match start_sc_stream(
            next_display,
            next_geometry,
            self.fps,
            self.hidpi,
            req.high_chroma_10bit,
            self.color_range,
            req.capture_audio,
            self.started_at,
        ) {
            Ok(started) => started,
            Err(err) => {
                self.try_restore_previous_stream(&err);
                return Err(err);
            }
        };

        self.active = next_stream;
        self.active_pixel_format = active_pixel_format;
        self.geometry = next_geometry;
        self.scale = req.scale;
        self.high_chroma_10bit = is_high_chroma_10bit_format(active_pixel_format);
        self.capture_audio = req.capture_audio;
        self.last_sent_buffer = None;
        self.still_refresh_pending = false;
        Ok(self.geometry)
    }

    fn next_frame(&mut self, timeout: Duration) -> Result<Option<CapturedFrame>, CaptureError> {
        let (lock, cv) = &*self.active.state;
        let mut guard = lock.lock().expect("capture state lock poisoned");

        let wait_duration = if self.still_refresh_pending {
            let elapsed = self
                .last_motion_at
                .map(|t| t.elapsed())
                .unwrap_or(STILL_REFRESH_DELAY);
            let remaining = STILL_REFRESH_DELAY.saturating_sub(elapsed);
            timeout.min(remaining)
        } else {
            timeout
        };

        if guard.latest.is_none() && guard.stopped_error.is_none() && !guard.closed {
            let (next_guard, _) = cv
                .wait_timeout(guard, wait_duration)
                .expect("capture condvar poisoned");
            guard = next_guard;
        }

        if let Some(err) = guard.stopped_error.take() {
            return Err(CaptureError::StreamFailed(err));
        }

        if guard.closed && guard.latest.is_none() {
            return Err(CaptureError::StreamFailed(
                "capture stream is closed".into(),
            ));
        }

        if let Some(pending) = guard.latest.take() {
            drop(guard);
            let seq = self.seq;
            self.seq += 1;
            self.last_sent_buffer = Some(pending.pixel_buffer.clone());
            self.last_motion_at = Some(pending.captured_at);
            self.still_refresh_pending = true;

            return Ok(Some(CapturedFrame {
                seq,
                timestamp_us: pending
                    .captured_at
                    .saturating_duration_since(self.started_at)
                    .as_micros() as u64,
                width: pending.width,
                height: pending.height,
                still_refresh: false,
                buffer: FrameBuffer::PixelBuffer(pending.pixel_buffer),
            }));
        }

        drop(guard);

        // If motion stopped and the debounce period elapsed, re-emit the last frame once so
        // VideoToolbox converges crisp text detail on the stationary desktop.
        if self.still_refresh_pending
            && self
                .last_motion_at
                .is_some_and(|t| t.elapsed() >= STILL_REFRESH_DELAY)
        {
            self.still_refresh_pending = false;
            if let Some(buf) = self.last_sent_buffer.clone() {
                let now = Instant::now();
                let force_idr =
                    allow_still_refresh_idr(self.last_still_refresh_at, now, STILL_REFRESH_COOLDOWN);
                if force_idr {
                    self.last_still_refresh_at = Some(now);
                    debug!(
                        seq = self.seq,
                        delay_ms = STILL_REFRESH_DELAY.as_millis() as u64,
                        cooldown_ms = STILL_REFRESH_COOLDOWN.as_millis() as u64,
                        "emitting still-frame quality refresh (forced IDR)"
                    );
                } else {
                    let elapsed = self
                        .last_still_refresh_at
                        .map(|t| now.saturating_duration_since(t))
                        .unwrap_or_default();
                    let remaining_ms =
                        STILL_REFRESH_COOLDOWN.saturating_sub(elapsed).as_millis() as u64;
                    debug!(
                        seq = self.seq,
                        remaining_ms,
                        "emitting still-frame refresh as P-frame (forced IDR in cooldown)"
                    );
                }
                let seq = self.seq;
                self.seq += 1;
                return Ok(Some(CapturedFrame {
                    seq,
                    timestamp_us: self.started_at.elapsed().as_micros() as u64,
                    width: self.geometry.pixel_width,
                    height: self.geometry.pixel_height,
                    still_refresh: force_idr,
                    buffer: FrameBuffer::PixelBuffer(buf),
                }));
            }
        }

        Ok(None)
    }
}

impl Drop for ScreenCaptureKitSource {
    fn drop(&mut self) {
        self.active.stop();
        info!("ScreenCaptureKit capture stopped");
    }
}

/// Classifies a ScreenCaptureKit `startCaptureWithCompletionHandler` error.
///
/// Code `-3801` corresponds to `SCStreamErrorUserDeclined`. Only permission/TCC errors are
/// mapped to `CaptureError::PermissionDenied`; other failures become `CaptureError::StreamFailed`.
fn classify_sc_start_error(code: isize, msg: String) -> CaptureError {
    const SC_STREAM_ERROR_USER_DECLINED: isize = -3801;
    let lower = msg.to_ascii_lowercase();
    let is_permission = code == SC_STREAM_ERROR_USER_DECLINED
        || lower.contains("declined")
        || lower.contains("permission")
        || lower.contains("not authorized")
        || lower.contains("tcc")
        || lower.contains("denied");
    if is_permission {
        CaptureError::PermissionDenied(msg)
    } else {
        CaptureError::StreamFailed(msg)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_sc_start_error_distinguishes_permission_from_stream_failures() {
        assert!(matches!(
            classify_sc_start_error(-3801, "user declined".into()),
            CaptureError::PermissionDenied(_)
        ));
        assert!(matches!(
            classify_sc_start_error(0, "Screen Recording permission required".into()),
            CaptureError::PermissionDenied(_)
        ));
        assert!(matches!(
            classify_sc_start_error(-3802, "failed to start stream due to invalid display".into()),
            CaptureError::StreamFailed(_)
        ));
        assert!(matches!(
            classify_sc_start_error(-3802, "screen recording stream stopped unexpectedly".into()),
            CaptureError::StreamFailed(_)
        ));
    }

    #[test]
    fn still_refresh_idr_cooldown_throttles_bursts() {
        let t0 = Instant::now();
        assert!(allow_still_refresh_idr(None, t0, STILL_REFRESH_COOLDOWN));
        assert!(!allow_still_refresh_idr(
            Some(t0),
            t0 + Duration::from_millis(4_999),
            STILL_REFRESH_COOLDOWN
        ));
        assert!(allow_still_refresh_idr(
            Some(t0),
            t0 + STILL_REFRESH_COOLDOWN,
            STILL_REFRESH_COOLDOWN
        ));
        assert!(allow_still_refresh_idr(
            Some(t0),
            t0 + STILL_REFRESH_COOLDOWN + Duration::from_secs(2),
            STILL_REFRESH_COOLDOWN
        ));
    }

    #[test]
    fn candidate_pixel_formats_match_chroma_depth_and_color_range() {
        assert_eq!(
            candidate_pixel_formats(true, ColorRange::Full),
            &[
                kCVPixelFormatType_444YpCbCr10BiPlanarFullRange,
                kCVPixelFormatType_ARGB2101010LEPacked,
                kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
                kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
            ]
        );
        assert_eq!(
            candidate_pixel_formats(true, ColorRange::Video),
            &[
                kCVPixelFormatType_ARGB2101010LEPacked,
                kCVPixelFormatType_422YpCbCr10BiPlanarVideoRange,
                kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
            ]
        );
        assert_eq!(
            candidate_pixel_formats(false, ColorRange::Full),
            &[
                kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
                kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
            ]
        );
        assert_eq!(
            candidate_pixel_formats(false, ColorRange::Video),
            &[kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange]
        );
    }

    #[test]
    fn pixel_format_helpers_classify_fourcc_and_matrix_override() {
        assert_eq!(
            fourcc_to_string(kCVPixelFormatType_444YpCbCr10BiPlanarFullRange),
            "xf44"
        );
        assert_eq!(
            fourcc_to_string(kCVPixelFormatType_ARGB2101010LEPacked),
            "l10r"
        );
        assert_eq!(
            fourcc_to_string(kCVPixelFormatType_420YpCbCr8BiPlanarFullRange),
            "420f"
        );
        assert_eq!(
            fourcc_to_string(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
            "420v"
        );

        assert!(is_high_chroma_10bit_format(
            kCVPixelFormatType_444YpCbCr10BiPlanarFullRange
        ));
        assert!(is_high_chroma_10bit_format(
            kCVPixelFormatType_ARGB2101010LEPacked
        ));
        assert!(!is_high_chroma_10bit_format(
            kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
        ));
        assert!(!is_high_chroma_10bit_format(
            kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        ));

        assert!(uses_ycbcr_color_matrix_override(
            kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
        ));
        assert!(uses_ycbcr_color_matrix_override(
            kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        ));
        assert!(!uses_ycbcr_color_matrix_override(
            kCVPixelFormatType_444YpCbCr10BiPlanarFullRange
        ));
        assert!(!uses_ycbcr_color_matrix_override(
            kCVPixelFormatType_ARGB2101010LEPacked
        ));
    }
}
