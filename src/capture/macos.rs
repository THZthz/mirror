use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::time::{Duration, Instant};

use block2::RcBlock;
use dispatch2::{DispatchQueue, DispatchQueueAttr, DispatchRetained};
use objc2::rc::Retained;
use objc2::runtime::{NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{AnyThread, DefinedClass, define_class, msg_send};
use objc2_core_foundation::CFRetained;
use objc2_core_graphics::{CGDisplayBounds, CGDisplayCopyDisplayMode, CGMainDisplayID};
use objc2_core_media::{CMSampleBuffer, CMTime};
use objc2_core_video::{
    CVPixelBuffer, CVPixelBufferGetHeight, CVPixelBufferGetWidth,
    kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
};
use objc2_foundation::{NSArray, NSError};
use objc2_screen_capture_kit::{
    SCCaptureResolutionType, SCContentFilter, SCDisplay, SCShareableContent, SCStream,
    SCStreamConfiguration, SCStreamDelegate, SCStreamOutput, SCStreamOutputType,
};
use tracing::{debug, info, warn};

use super::power::DisplayWakeGuard;
use super::{CaptureError, CaptureSource, CapturedFrame, DisplayGeometry, FrameBuffer};

/// Debounce after the last live screen update before emitting a still-frame quality refresh.
const STILL_REFRESH_DELAY: Duration = Duration::from_millis(250);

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
    stopped_error: Option<String>,
    closed: bool,
}

struct PendingFrame {
    pixel_buffer: SendPixelBuffer,
    width: u32,
    height: u32,
    captured_at: Instant,
}

struct OutputIvars {
    state: Arc<(Mutex<SharedCaptureState>, Condvar)>,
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
            if output_type != SCStreamOutputType::Screen {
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

impl CaptureDelegate {
    fn new(state: Arc<(Mutex<SharedCaptureState>, Condvar)>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(OutputIvars { state });
        unsafe { msg_send![super(this), init] }
    }
}

/// Queries logical and native pixel geometry for `CGMainDisplayID()`.
pub fn query_main_display_geometry(hidpi: bool) -> DisplayGeometry {
    let display_id = CGMainDisplayID();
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

    // Even dimensions are required by H.264 4:2:0 encoders.
    let (pixel_width, pixel_height, scale_factor) = if hidpi {
        (native_px_w & !1, native_px_h & !1, raw_scale)
    } else {
        (logical_width & !1, logical_height & !1, 1)
    };

    DisplayGeometry {
        pixel_width: pixel_width.max(2),
        pixel_height: pixel_height.max(2),
        logical_width,
        logical_height,
        scale_factor,
    }
}

/// Native macOS main-display ScreenCaptureKit capture source with zero-copy `CVPixelBuffer` output.
pub struct ScreenCaptureKitSource {
    geometry: DisplayGeometry,
    stream: Retained<SCStream>,
    _delegate: Retained<CaptureDelegate>,
    _queue: DispatchRetained<DispatchQueue>,
    _wake_guard: DisplayWakeGuard,
    state: Arc<(Mutex<SharedCaptureState>, Condvar)>,
    started_at: Instant,
    seq: u64,
    last_sent_buffer: Option<SendPixelBuffer>,
    last_motion_at: Option<Instant>,
    still_refresh_pending: bool,
}

// SAFETY: SCStream and DispatchQueue handles are managed exclusively by this struct on the
// capture thread and stopped cleanly in Drop.
unsafe impl Send for ScreenCaptureKitSource {}

impl ScreenCaptureKitSource {
    pub fn start(fps: u32, hidpi: bool) -> Result<Self, CaptureError> {
        let wake_guard = DisplayWakeGuard::acquire("Mirror remote desktop streaming session");
        let geometry = query_main_display_geometry(hidpi);
        let main_display_id = CGMainDisplayID();

        let (tx, rx) = mpsc::sync_channel::<Result<Retained<SCDisplay>, String>>(1);
        let completion = RcBlock::new(
            move |content: *mut SCShareableContent, err: *mut NSError| {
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
                    .find(|d| unsafe { d.displayID() } == main_display_id)
                    .or_else(|| displays.iter().next());
                match chosen {
                    Some(display) => {
                        let _ = tx.send(Ok(display));
                    }
                    None => {
                        let _ = tx.send(Err("no active displays returned by ScreenCaptureKit".into()));
                    }
                }
            },
        );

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
            config.setPixelFormat(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange);
            config.setShowsCursor(true);
            config.setCapturesAudio(false);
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
                stopped_error: None,
                closed: false,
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

        let queue = DispatchQueue::new("dev.mirror.screencapture", DispatchQueueAttr::SERIAL);

        unsafe {
            stream
                .addStreamOutput_type_sampleHandlerQueue_error(
                    stream_output,
                    SCStreamOutputType::Screen,
                    Some(&queue),
                )
                .map_err(|err| CaptureError::StreamFailed(err.localizedDescription().to_string()))?;
        }

        let (start_tx, start_rx) = mpsc::sync_channel::<Result<(), String>>(1);
        let start_block = RcBlock::new(move |err: *mut NSError| {
            if err.is_null() {
                let _ = start_tx.send(Ok(()));
            } else {
                let msg = unsafe { &*err }.localizedDescription().to_string();
                let _ = start_tx.send(Err(msg));
            }
        });
        unsafe {
            stream.startCaptureWithCompletionHandler(Some(&start_block));
        }

        start_rx
            .recv_timeout(Duration::from_secs(10))
            .map_err(|_| CaptureError::StreamFailed("timed out starting SCStream".into()))?
            .map_err(CaptureError::PermissionDenied)?;

        info!(
            pixel_width = geometry.pixel_width,
            pixel_height = geometry.pixel_height,
            logical_width = geometry.logical_width,
            logical_height = geometry.logical_height,
            scale_factor = geometry.scale_factor,
            fps,
            "ScreenCaptureKit main-display capture started"
        );

        Ok(Self {
            geometry,
            stream,
            _delegate: delegate,
            _queue: queue,
            _wake_guard: wake_guard,
            state,
            started_at: Instant::now(),
            seq: 0,
            last_sent_buffer: None,
            last_motion_at: None,
            still_refresh_pending: false,
        })
    }
}

impl CaptureSource for ScreenCaptureKitSource {
    fn geometry(&self) -> DisplayGeometry {
        self.geometry
    }

    fn next_frame(&mut self, timeout: Duration) -> Result<Option<CapturedFrame>, CaptureError> {
        let (lock, cv) = &*self.state;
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
                let seq = self.seq;
                self.seq += 1;
                debug!(seq, "emitting still-frame quality refresh");
                return Ok(Some(CapturedFrame {
                    seq,
                    timestamp_us: self.started_at.elapsed().as_micros() as u64,
                    width: self.geometry.pixel_width,
                    height: self.geometry.pixel_height,
                    still_refresh: true,
                    buffer: FrameBuffer::PixelBuffer(buf),
                }));
            }
        }

        Ok(None)
    }
}

impl Drop for ScreenCaptureKitSource {
    fn drop(&mut self) {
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
            self.stream.stopCaptureWithCompletionHandler(Some(&stop_block));
        }
        let _ = rx.recv_timeout(Duration::from_secs(2));
        info!("ScreenCaptureKit capture stopped");
    }
}
