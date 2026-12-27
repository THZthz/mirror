use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::ws::{CloseFrame, Message, WebSocket, close_code};
use bytes::Bytes;
use futures_util::{Sink, SinkExt, StreamExt};
use thiserror::Error;
use tokio::sync::{mpsc, oneshot, watch};
use tracing::{debug, info, warn};

use crate::capture::{CaptureReconfigure, CaptureSource, DisplayGeometry};
use crate::clipboard::{
    ClipboardContent, ClipboardImageStore, ClipboardProvider, PreparedImage, read_snapshot,
};
use crate::config::{ConnectionProfile, MAX_FPS, QualityPreset, ResolutionScale};
use crate::cursor::CursorProvider;
use crate::encode::{EncoderConfig, VideoCodec, VideoEncoder, create_platform_encoder};
use crate::input::SessionInput;
use crate::protocol::{
    ClientCapabilitiesPacket, CursorMode, DisplayListPacket, PipelineMetricsPacket,
    StreamInfoPacket, VideoFramePacket, WireMessage,
};

pub mod abr;
mod cursor;
mod video_budget;

use abr::{AdaptiveBitrateController, IdrRecoveryLimiter, RttAckTracker};

pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(5);
pub const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(15);

/// Polling interval for host-to-client clipboard sync.
const CLIPBOARD_POLL_INTERVAL: Duration = Duration::from_millis(400);

/// Bounded video frame queue between the encoder thread and the WSS writer task.
const VIDEO_QUEUE_CAPACITY: usize = 4;

/// Bound an active frame write, including its configuration, after budget admission.
const VIDEO_WRITE_TIMEOUT: Duration = Duration::from_secs(5);

/// Bounded control message queue between the reader/pipeline tasks and the WSS writer task.
const CONTROL_QUEUE_CAPACITY: usize = 64;

const METRICS_INTERVAL: Duration = Duration::from_millis(500);

fn duration_us(duration: Duration) -> u32 {
    duration.as_micros().min(u128::from(u32::MAX)) as u32
}

fn slow_send_threshold(profile: ConnectionProfile) -> Duration {
    Duration::from_millis(match profile {
        ConnectionProfile::Tunnel => 250,
        ConnectionProfile::WifiLan => 40,
        ConnectionProfile::WiredLan | ConnectionProfile::Direct => 20,
    })
}

/// Minimum interval between repeated slow-send or stale-frame warnings.
const LOG_THROTTLE_INTERVAL: Duration = Duration::from_secs(2);

/// Maximum time to wait for the writer task to flush a Close frame during teardown.
const WRITER_SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(750);

/// RFC 6455 limit for WebSocket Close frame reason text (125-byte payload minus 2-byte code).
const MAX_WS_CLOSE_REASON_BYTES: usize = 123;

#[derive(Clone, Copy)]
struct StreamGeneration {
    id: u64,
    profile: ConnectionProfile,
}

#[derive(Debug)]
struct QueuedVideoFrame {
    generation: u64,
    seq: u32,
    encoded_at: Instant,
    stream_info: Option<Bytes>,
    bytes: Bytes,
}

impl QueuedVideoFrame {
    fn is_stale(&self, current_generation: u64) -> bool {
        self.generation < current_generation
    }
}

struct ThrottledCounter {
    interval: Duration,
    last_emit: Option<Instant>,
    suppressed: u64,
}

impl ThrottledCounter {
    fn new(interval: Duration) -> Self {
        Self {
            interval,
            last_emit: None,
            suppressed: 0,
        }
    }

    /// Returns `Some(suppressed_since_last)` when a log entry should be emitted now.
    fn should_emit(&mut self, now: Instant) -> Option<u64> {
        match self.last_emit {
            Some(last) if now.saturating_duration_since(last) < self.interval => {
                self.suppressed += 1;
                None
            }
            _ => {
                let count = self.suppressed;
                self.suppressed = 0;
                self.last_emit = Some(now);
                Some(count)
            }
        }
    }
}

fn send_control(control_tx: &mpsc::Sender<WireMessage>, msg: WireMessage, kind: &'static str) {
    if let Err(err) = control_tx.try_send(msg) {
        warn!(kind, error = %err, "control queue send failed");
    }
}

#[derive(Debug, Error)]
pub enum TransportError {
    #[error("transport closed")]
    Closed,
    #[error("websocket send failed: {0}")]
    SendFailed(String),
}

pub type TransportFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Pluggable transport abstraction so WSS can be complemented by WebRTC without changing the pipeline.
pub trait Transport: Send {
    fn send_message<'a>(&'a mut self, msg: WireMessage)
    -> TransportFuture<'a, Result<(), TransportError>>;

    fn recv_message<'a>(
        &'a mut self,
    ) -> TransportFuture<'a, Option<Result<WireMessage, TransportError>>>;
}

/// Safety timeout before resuming from drain if a client stopped ACKing entirely (never fires
/// while the local send queue is still full).
const MAX_DRAIN_WAIT: Duration = Duration::from_millis(4_000);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameDecision {
    Send,
    DropAndRequestIdr,
    DropWaitingForIdr,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum CongestionPhase {
    #[default]
    Streaming,
    /// Holding all frames (including keyframes) so TCP/tunnel buffers drain before sending a large IDR.
    Draining(Instant),
    /// Pipe has drained; waiting for a clean recovery IDR keyframe to resume streaming.
    AwaitingIdr,
}

/// Drain-then-IDR state machine for TCP/WSS congestion control.
///
/// When backpressure or tunnel bufferbloat occurs, all frames (including large keyframes) are
/// held until in-flight frames drain, preventing keyframe storms from compounding TCP queues.
/// Once drained, a single IDR keyframe resumes clean WebCodecs decoding.
#[derive(Debug, Default)]
pub struct DropUntilIdrController {
    phase: CongestionPhase,
}

impl DropUntilIdrController {
    pub fn new() -> Self {
        Self {
            phase: CongestionPhase::Streaming,
        }
    }

    pub fn is_waiting_for_idr(&self) -> bool {
        !matches!(self.phase, CongestionPhase::Streaming)
    }

    pub fn is_draining(&self) -> bool {
        matches!(self.phase, CongestionPhase::Draining(_))
    }

    pub fn reset(&mut self) {
        self.phase = CongestionPhase::Streaming;
    }

    /// Transitions from `Draining` to `AwaitingIdr` once the tunnel has drained (or timed out
    /// when the local queue has capacity). Returns `true` on the transition so the caller can
    /// clear stale RTT samples and request a recovery IDR.
    pub fn check_drain_complete(&mut self, queue_has_space: bool, drained: bool, now: Instant) -> bool {
        if !queue_has_space {
            return false;
        }
        if let CongestionPhase::Draining(since) = self.phase
            && (drained || now.saturating_duration_since(since) >= MAX_DRAIN_WAIT)
        {
            self.phase = CongestionPhase::AwaitingIdr;
            return true;
        }
        false
    }

    pub fn evaluate(&mut self, is_keyframe: bool, congested: bool) -> FrameDecision {
        self.evaluate_at(is_keyframe, congested, Instant::now())
    }

    pub fn evaluate_at(&mut self, is_keyframe: bool, congested: bool, now: Instant) -> FrameDecision {
        match self.phase {
            CongestionPhase::Streaming => {
                if congested {
                    self.phase = CongestionPhase::Draining(now);
                    FrameDecision::DropAndRequestIdr
                } else {
                    FrameDecision::Send
                }
            }
            CongestionPhase::Draining(_) => FrameDecision::DropWaitingForIdr,
            CongestionPhase::AwaitingIdr => {
                if is_keyframe {
                    self.phase = CongestionPhase::Streaming;
                    FrameDecision::Send
                } else {
                    FrameDecision::DropWaitingForIdr
                }
            }
        }
    }

    fn require_keyframe(&mut self) {
        if !self.is_draining() {
            self.phase = CongestionPhase::AwaitingIdr;
        }
    }

    pub fn mark_dropped_frame(&mut self) {
        self.phase = CongestionPhase::Draining(Instant::now());
    }
}

/// Tracks client liveness via heartbeat pongs or incoming messages to detect half-open tunnels.
#[derive(Debug, Clone)]
pub struct HeartbeatTracker {
    timeout: Duration,
    last_seen: Instant,
}

impl HeartbeatTracker {
    pub fn new(timeout: Duration) -> Self {
        Self {
            timeout,
            last_seen: Instant::now(),
        }
    }

    pub fn record_activity(&mut self, now: Instant) {
        self.last_seen = now;
    }

    pub fn is_expired(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.last_seen) >= self.timeout
    }
}

enum PipelineCommand {
    RequestKeyframe,
    SetCursorMode(CursorMode),
    SetQualityPreset(QualityPreset),
    SetConnectionProfile(ConnectionProfile),
    SetTargetFps(u32),
    UpdateCapabilities(ClientCapabilitiesPacket),
    SetResolutionScale(ResolutionScale),
    SelectDisplay(u32),
}

impl PipelineCommand {
    fn from_message(msg: &WireMessage) -> Option<Self> {
        Some(match *msg {
            WireMessage::KeyFrameRequest => Self::RequestKeyframe,
            WireMessage::SetCursorMode { mode } => Self::SetCursorMode(mode),
            WireMessage::SetConnectionProfile { profile } => Self::SetConnectionProfile(profile),
            WireMessage::SetTargetFps { fps } => {
                Self::SetTargetFps(u32::from(fps).clamp(15, MAX_FPS))
            }
            WireMessage::SetQualityPreset(preset) => Self::SetQualityPreset(preset),
            WireMessage::ClientCapabilities(caps) => Self::UpdateCapabilities(caps),
            WireMessage::SetResolutionScale(scale) => Self::SetResolutionScale(scale),
            WireMessage::SelectDisplay { display_id } => Self::SelectDisplay(display_id),
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Copy)]
pub struct SessionParams {
    pub profile: ConnectionProfile,
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub max_bitrate_kbps: u32,
    pub allow_software_fallback: bool,
}

enum HostClipboardUpdate {
    Text(String),
    Image(PreparedImage),
    Empty,
}

struct ClipboardPollOutcome {
    epoch: u64,
    change_count: i64,
    update: HostClipboardUpdate,
}

struct SyncedText {
    text: String,
    change_count: i64,
    epoch: u64,
}

struct ClipboardNotification {
    write_epoch: u64,
    message: WireMessage,
}

/// Clipboard updates have a single replaceable slot independent of the FIFO for
/// other controls. Wait for socket capacity before selecting the latest value.
struct ClipboardControl {
    pending: watch::Receiver<Option<ClipboardNotification>>,
    images: Arc<ClipboardImageStore>,
}

impl ClipboardControl {
    async fn changed(&mut self) -> Result<(), watch::error::RecvError> {
        if self.images.writing() {
            self.images.wait_for_writes().await;
        }
        self.pending.changed().await
    }

    async fn send_pending<S: Sink<Message> + Unpin>(
        &mut self,
        sink: &mut S,
    ) -> Result<(), S::Error> {
        std::future::poll_fn(|cx| Pin::new(&mut *sink).poll_ready(cx)).await?;
        {
            let store = self.images.lock();
            if self.images.writing() {
                // A failed write leaves the host notification valid.
                self.pending.mark_changed();
                return Ok(());
            }
            let pending = self.pending.borrow_and_update();
            let Some(notification) = pending.as_ref() else {
                return Ok(());
            };
            if notification.write_epoch != store.write_epoch {
                return Ok(());
            }
            if let WireMessage::ClipboardImageReady { image_id, .. } = notification.message
                && store.image_id() != Some(image_id)
            {
                return Ok(());
            }
            // Validation and handoff to the ready sink are atomic with a client commit.
            Pin::new(&mut *sink).start_send(Message::Binary(notification.message.encode()))?;
        }
        sink.flush().await
    }
}

struct ClipboardSyncState {
    provider: Arc<dyn ClipboardProvider>,
    image_store: Arc<ClipboardImageStore>,
    notifications: watch::Sender<Option<ClipboardNotification>>,
    last_change_count: Option<i64>,
    last_synced_text: Option<SyncedText>,
}

impl ClipboardSyncState {
    fn new(
        provider: Arc<dyn ClipboardProvider>,
        image_store: Arc<ClipboardImageStore>,
    ) -> (Self, ClipboardControl) {
        let (notifications, pending) = watch::channel(None);
        let control = ClipboardControl {
            pending,
            images: Arc::clone(&image_store),
        };
        (
            Self {
                provider,
                image_store,
                notifications,
                last_change_count: None,
                last_synced_text: None,
            },
            control,
        )
    }

    fn spawn_poll_host_change(&self) -> tokio::task::JoinHandle<Option<ClipboardPollOutcome>> {
        let provider = Arc::clone(&self.provider);
        let since = self.last_change_count;
        let epoch = self.image_store.lock().write_epoch;
        tokio::task::spawn_blocking(move || {
            let (change_count, content) =
                read_snapshot(provider.as_ref(), since, |cb| cb.read_content())?;
            let update = match content.ok()? {
                Some(ClipboardContent::ImagePng(png)) => {
                    HostClipboardUpdate::Image(PreparedImage::new(png)?)
                }
                Some(ClipboardContent::Text(text)) => HostClipboardUpdate::Text(text),
                None => HostClipboardUpdate::Empty,
            };
            Some(ClipboardPollOutcome {
                epoch,
                change_count,
                update,
            })
        })
    }

    fn apply_poll_outcome(&mut self, outcome: ClipboardPollOutcome, initial: bool) {
        let mut store = self.image_store.lock();
        if outcome.epoch != store.write_epoch || self.image_store.writing() {
            return;
        }
        self.last_change_count = Some(outcome.change_count);
        let message = match outcome.update {
            HostClipboardUpdate::Image(image) => {
                self.last_synced_text = None;
                // The cache may already identify an upload replaced during startup.
                if initial && store.image_id().is_none() {
                    return;
                }
                store.store_host_image(image).map(|(image_id, byte_len)| {
                    WireMessage::ClipboardImageReady { image_id, byte_len }
                })
            }
            HostClipboardUpdate::Text(text) => {
                store.clear_active_image();
                // An equal string in a new format advances only the polling cursor.
                if self
                    .last_synced_text
                    .as_ref()
                    .is_some_and(|synced| synced.epoch == outcome.epoch && synced.text == text)
                {
                    return;
                }
                self.last_synced_text = Some(SyncedText {
                    text: text.clone(),
                    change_count: outcome.change_count,
                    epoch: outcome.epoch,
                });
                (!initial).then_some(WireMessage::ClipboardText(text))
            }
            HostClipboardUpdate::Empty => {
                store.clear_active_image();
                self.last_synced_text = None;
                self.notifications.send_replace(None);
                None
            }
        };
        if let Some(message) = message {
            self.notifications.send_replace(Some(ClipboardNotification {
                write_epoch: outcome.epoch,
                message,
            }));
        }
    }

    async fn apply_from_client(&mut self, text: String, input: &Arc<SessionInput>) {
        let duplicate = self
            .last_synced_text
            .as_ref()
            .filter(|synced| synced.text == text)
            .map(|synced| (synced.epoch, synced.change_count));
        let provider = Arc::clone(&self.provider);
        let owner = Arc::clone(input);
        let writer = Arc::clone(input);
        let write = self.image_store.write_client(
            move || !owner.is_cancelled(),
            move |epoch| {
                if let Some((previous, revision)) = duplicate
                    && previous == epoch
                    && revision == provider.change_count()
                {
                    return Some(None);
                }
                if writer.is_cancelled() {
                    return None;
                }
                let count = provider.write_text_with_count(&text)?;
                Some(Some((text, count)))
            },
            |store, written| {
                let (text, change_count) = written?;
                store.write_epoch += 1;
                store.clear_active_image();
                Some(SyncedText {
                    text,
                    change_count,
                    epoch: store.write_epoch,
                })
            },
        );
        // Preserve the ordering of clipboard text and subsequent paste keystrokes.
        tokio::select! {
            biased;
            _ = input.cancelled() => {}
            result = write => if let Ok(Some(synced)) = result {
                self.notifications.send_replace(None);
                self.last_change_count = Some(synced.change_count);
                self.last_synced_text = Some(synced);
            }
        }
    }
}

struct SessionGuard {
    input: Arc<SessionInput>,
}

impl Drop for SessionGuard {
    fn drop(&mut self) {
        self.input.revoke();
    }
}

/// A normal close tells the displaced viewer to stop reconnecting.
pub(crate) fn preempted_close_frame() -> CloseFrame {
    CloseFrame {
        code: close_code::NORMAL,
        reason: "Another connection took over this session".into(),
    }
}

pub(crate) struct SessionSockets {
    pub control: WebSocket,
    pub video: Option<oneshot::Receiver<WebSocket>>,
}

/// Stop new handoffs and include a socket already delivered during cancellation.
fn take_pending_video(receiver: &mut Option<oneshot::Receiver<WebSocket>>) -> Option<WebSocket> {
    let mut receiver = receiver.take()?;
    receiver.close();
    receiver.try_recv().ok()
}

/// Run blocking capture startup without delaying a preemption close.
async fn start_session_resource<T: Send + 'static>(
    sockets: SessionSockets,
    input: &Arc<SessionInput>,
    create: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Option<(SessionSockets, T)> {
    let owner = Arc::clone(input);
    let startup = async move {
        tokio::task::spawn_blocking(move || {
            if owner.is_cancelled() {
                return None;
            }
            Some(create())
        })
        .await
        .unwrap_or_else(|err| Some(Err(err.to_string())))
    };
    let result = tokio::select! {
        biased;
        _ = input.cancelled() => None,
        result = startup => result,
    };
    let error = match result {
        Some(Ok(resource)) if !input.is_cancelled() => return Some((sockets, resource)),
        Some(Err(reason)) => Some(reason),
        _ => None,
    };
    close_startup(sockets, input, error).await;
    None
}

async fn close_startup(mut sockets: SessionSockets, input: &SessionInput, error: Option<String>) {
    let frame = match error {
        Some(reason) if !input.is_cancelled() => {
            warn!(session_id = input.id, %reason, "streaming session startup failed");
            CloseFrame {
                code: close_code::ERROR,
                reason: crate::protocol::truncate_utf8_at_char_boundary(
                    &reason,
                    MAX_WS_CLOSE_REASON_BYTES,
                )
                .to_owned()
                .into(),
            }
        }
        _ => preempted_close_frame(),
    };
    let video = take_pending_video(&mut sockets.video);
    close_sockets(sockets.control, video, frame).await;
}

/// Flush both close frames concurrently, even if one TCP connection is backpressured.
async fn close_sockets<S: Sink<Message> + Unpin>(
    mut control: S,
    video: Option<S>,
    frame: CloseFrame,
) {
    let _ = tokio::time::timeout(Duration::from_millis(500), async {
        let _ = tokio::join!(control.send(Message::Close(Some(frame.clone()))), async {
            if let Some(mut video) = video {
                let _ = video.send(Message::Close(Some(frame))).await;
            }
        });
    })
    .await;
}

/// Collect startup settings under one absolute deadline. Replay unrelated messages in order
/// once input, clipboard and heartbeat handling are active.
async fn negotiate_startup(
    socket: &mut WebSocket,
    input: &SessionInput,
    settings: &mut VideoSettings,
) -> Option<Vec<Message>> {
    use tokio::time::Instant;
    let deadline = Instant::now() + Duration::from_millis(150);
    let mut until = deadline;
    let mut deferred = Vec::new();
    let mut bytes = 0;
    while deferred.len() < CONTROL_QUEUE_CAPACITY && bytes < 64 * 1024 {
        let msg = tokio::select! {
            biased;
            _ = input.cancelled() => return None,
            _ = tokio::time::sleep_until(until) => break,
            incoming = socket.recv() => incoming?.ok()?,
        };
        match &msg {
            Message::Close(_) => return None,
            Message::Text(_) | Message::Pong(_) => continue,
            _ => (),
        }
        if let Message::Binary(payload) = &msg {
            if payload.len() <= 8
                && let Ok(message) = WireMessage::decode(payload.clone())
                && let Some(cmd) = PipelineCommand::from_message(&message)
            {
                if matches!(cmd, PipelineCommand::UpdateCapabilities(_)) {
                    // Leave room for adjacent scale, display and rate controls in the same burst.
                    until = deadline.min(Instant::now() + Duration::from_millis(10));
                }
                settings.apply(cmd);
                continue;
            }
            bytes += payload.len();
        }
        deferred.push(msg);
    }
    Some(deferred)
}

/// Runs one streaming session with either a shared socket or a dedicated video socket.
///
/// Owns capture, encoding, adaptive bitrate control, drop-until-IDR backpressure, decode-ACK
/// tracking, heartbeats, clipboard sync, input injection, and input release on exit
/// or preemption.
pub(crate) async fn run_wss_session(
    mut sockets: SessionSockets,
    create_capture: impl FnOnce(CaptureReconfigure) -> Result<Box<dyn CaptureSource>, String>
    + Send
    + 'static,
    input: Arc<SessionInput>,
    clipboard: Arc<dyn ClipboardProvider>,
    clipboard_images: Arc<ClipboardImageStore>,
    cursor: Arc<dyn CursorProvider>,
    params: SessionParams,
) {
    let mut settings = VideoSettings {
        profile: params.profile,
        cursor_mode: CursorMode::Embedded,
        fps: params.fps,
        preset: None,
        codec: VideoCodec::H264,
        capabilities: ClientCapabilitiesPacket::default(),
        scale: ResolutionScale::Native100,
        display_id: None,
    };
    let Some(deferred) = negotiate_startup(&mut sockets.control, &input, &mut settings).await
    else {
        if input.is_cancelled() {
            close_startup(sockets, &input, None).await;
        }
        return;
    };
    let Some((sockets, capture)) = start_session_resource(sockets, &input, move || {
        create_capture(settings.capture_config())
    })
    .await
    else {
        return;
    };
    let geometry = capture.geometry();
    settings.display_id = Some(geometry.display_id);
    if !input.start(geometry.display_id) {
        return close_startup(sockets, &input, None).await;
    }
    let session_guard = SessionGuard {
        input: Arc::clone(&input),
    };

    let initial_displays = build_display_list(capture.as_ref(), geometry.display_id);

    let (video_tx, video_rx) = mpsc::channel::<QueuedVideoFrame>(VIDEO_QUEUE_CAPACITY);
    let (control_tx, control_rx) = mpsc::channel::<WireMessage>(CONTROL_QUEUE_CAPACITY);
    let (ws_pong_tx, ws_pong_rx) = mpsc::channel::<Bytes>(8);
    let (cmd_tx, cmd_rx) = std::sync::mpsc::channel::<PipelineCommand>();
    let (cursor_tx, cursor_rx) = watch::channel(settings.cursor_mode);

    let (pipeline_generation, writer_generation) = watch::channel(StreamGeneration {
        id: 1,
        profile: settings.profile,
    });
    let queue_us = Arc::new(AtomicU32::new(0));
    let writer_queue_us = Arc::clone(&queue_us);
    let mut tracker = RttAckTracker::new();
    tracker.set_profile(settings.profile);
    let ack_tracker = Arc::new(Mutex::new(tracker));

    send_control(
        &control_tx,
        WireMessage::DisplayList(initial_displays),
        "display_list",
    );

    let (ready_tx, ready_rx) = oneshot::channel();
    let (pipeline_failed_tx, mut pipeline_failed_rx) = oneshot::channel();
    let pipeline_ack_tracker = Arc::clone(&ack_tracker);
    let pipeline_control_tx = control_tx.clone();
    let pipeline_input = Arc::clone(&input);
    if input.is_cancelled() {
        return close_startup(sockets, &input, None).await;
    }
    let pipeline_handle = std::thread::Builder::new()
        .name("mirror-pipeline".to_owned())
        .spawn(move || {
            #[cfg(target_os = "macos")]
            crate::scheduling::prioritize_pipeline();

            // Control commands accumulate until the video writer can deliver the first IDR.
            if ready_rx.blocking_recv().is_err() {
                return;
            }
            run_capture_encode_loop(
                capture,
                settings,
                pipeline_input,
                geometry,
                params,
                video_tx,
                pipeline_control_tx,
                cmd_rx,
                pipeline_failed_tx,
                pipeline_generation,
                cursor_tx,
                queue_us,
                pipeline_ack_tracker,
            );
        })
        .expect("failed to spawn capture/encode thread");

    let (mut clipboard_sync, clipboard_control) =
        ClipboardSyncState::new(clipboard, clipboard_images);
    let mut clipboard_poll_task = Some(clipboard_sync.spawn_poll_host_change());
    let cursor_task = tokio::spawn(cursor::sync(cursor, cursor_rx, control_tx.clone()));
    let mut initial_poll = true;
    let (mut control_sink, ws_stream) = sockets.control.split();
    let mut ws_stream = futures_util::stream::iter(deferred.into_iter().map(Ok)).chain(ws_stream);
    let (writer_cancel_tx, writer_cancel_rx) = oneshot::channel();
    let writer_input = Arc::clone(&input);
    let mut writer_handle = tokio::spawn(async move {
        let control = ControlQueue {
            messages: control_rx,
            clipboard: clipboard_control,
            pongs: ws_pong_rx,
        };
        let video = VideoQueue {
            frames: video_rx,
            generation: writer_generation,
            queue_us: writer_queue_us,
        };
        let mut pending = sockets.video;
        let mut video_sink = None;
        let write = async {
            if let Some(receiver) = pending.as_mut() {
                let profile = video.generation.clone();
                tokio::select! {
                    result = run_control_writer(&mut control_sink, control, profile) => result,
                    result = run_video_channel(receiver, &mut video_sink, ready_tx, video) => result,
                }
            } else {
                let _ = ready_tx.send(());
                run_ws_writer(&mut control_sink, Some(control), video).await
            }
        };
        // A blocked video send must neither delay controls nor prevent a takeover close.
        let (frame, result) = tokio::select! {
            biased;
            shutdown = writer_cancel_rx => (shutdown.unwrap_or_else(|_| channel_closed_frame()), ("cancelled", None)),
            _ = writer_input.cancelled() => (preempted_close_frame(), ("preempted", None)),
            result = write => (channel_closed_frame(), result),
        };
        if video_sink.is_none() {
            video_sink = take_pending_video(&mut pending).map(|socket| socket.split().0);
        }
        close_sockets(control_sink, video_sink, frame).await;
        result
    });

    let mut heartbeat = HeartbeatTracker::new(HEARTBEAT_TIMEOUT);

    let mut ping_interval = tokio::time::interval(HEARTBEAT_INTERVAL);
    ping_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ping_interval.tick().await;

    let mut clipboard_interval = tokio::time::interval(CLIPBOARD_POLL_INTERVAL);
    clipboard_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    clipboard_interval.tick().await;

    info!(
        display_id = geometry.display_id,
        width = geometry.pixel_width,
        height = geometry.pixel_height,
        fps = settings.fps,
        profile = ?settings.profile,
        "WSS streaming session active"
    );

    let mut exit_detail: Option<String> = None;
    let mut close_frame = channel_closed_frame();
    let read_control = async {
        loop {
            tokio::select! {
                biased;

                _ = ping_interval.tick() => {
                    let now = Instant::now();
                    if heartbeat.is_expired(now) {
                        warn!("client heartbeat timeout exceeded; closing session");
                        break "heartbeat_timeout";
                    }
                    let ping = WireMessage::HeartbeatPing { timestamp_ms: unix_now_ms() };
                    send_control(&control_tx, ping, "heartbeat_ping");
                }

                _ = clipboard_interval.tick() => {
                    if clipboard_poll_task.is_none() {
                        clipboard_poll_task = Some(clipboard_sync.spawn_poll_host_change());
                    }
                }

                poll_res = async {
                    clipboard_poll_task
                        .as_mut()
                        .expect("clipboard poll task guarded")
                        .await
                }, if clipboard_poll_task.is_some() => {
                    clipboard_poll_task = None;
                    let initial = std::mem::take(&mut initial_poll);
                    match poll_res {
                        Ok(Some(outcome)) => {
                            input.with_active(|_| clipboard_sync.apply_poll_outcome(outcome, initial));
                        }
                        Ok(None) => {}
                        Err(err) => {
                            warn!(error = %err, "blocking clipboard poll task failed");
                        }
                    }
                }

                incoming = ws_stream.next() => {
                    match incoming {
                        Some(Ok(Message::Binary(payload))) => {
                            heartbeat.record_activity(Instant::now());
                            handle_client_binary(
                                payload,
                                &input,
                                &mut clipboard_sync,
                                &cmd_tx,
                                &control_tx,
                                &ack_tracker,
                            ).await;
                        }
                        Some(Ok(Message::Pong(_))) => {
                            heartbeat.record_activity(Instant::now());
                        }
                        Some(Ok(Message::Ping(data))) => {
                            heartbeat.record_activity(Instant::now());
                            if let Err(err) = ws_pong_tx.try_send(data) {
                                warn!(error = %err, "failed to enqueue WebSocket pong");
                            }
                        }
                        Some(Ok(Message::Close(_))) => {
                            info!("WSS client sent close frame");
                            break "client_close";
                        }
                        None => {
                            info!("WSS client stream ended");
                            break "stream_eof";
                        }
                        Some(Ok(Message::Text(_))) => {
                            heartbeat.record_activity(Instant::now());
                        }
                        Some(Err(err)) => {
                            warn!(error = %err, "WSS read error");
                            exit_detail = Some(err.to_string());
                            break "read_error";
                        }
                    }
                }
            }
        }
    };

    // A stalled clipboard operation must not mask the loss of the video channel.
    let reader_exit_reason = tokio::select! {
        biased;
        _ = input.cancelled() => {
            close_frame = preempted_close_frame();
            "preempted"
        }

        result = &mut writer_handle => {
            let (reason, detail) =
                result.unwrap_or_else(|err| ("task_failed", Some(err.to_string())));
            info!(
                writer_exit = reason,
                error = detail.as_deref().unwrap_or(""),
                "WSS reader exiting because writer task stopped"
            );
            exit_detail = detail;
            "writer_stopped"
        }

        failure = &mut pipeline_failed_rx => {
            let reason =
                failure.unwrap_or_else(|_| "Capture pipeline stopped unexpectedly".to_owned());
            let close_reason = crate::protocol::truncate_utf8_at_char_boundary(
                &reason,
                MAX_WS_CLOSE_REASON_BYTES,
            )
            .to_owned();
            warn!(reason = %close_reason, "WSS reader exiting because capture/encode pipeline failed");
            exit_detail = Some(close_reason.clone());
            close_frame = CloseFrame {
                code: close_code::ERROR,
                reason: close_reason.into(),
            };
            "pipeline_failed"
        }

        reason = read_control => reason,
    };

    debug!(reason = reader_exit_reason, "WSS reader task exiting");

    cursor_task.abort();
    let _ = writer_cancel_tx.send(close_frame);
    drop(session_guard);
    // A completed writer may already have been joined by the session supervisor.
    if !writer_handle.is_finished()
        && tokio::time::timeout(WRITER_SHUTDOWN_TIMEOUT, &mut writer_handle)
            .await
            .is_err()
    {
        warn!(
            timeout_ms = WRITER_SHUTDOWN_TIMEOUT.as_millis() as u64,
            "WSS writer did not exit before shutdown timeout; aborting task"
        );
        writer_handle.abort();
    }

    let _ = tokio::task::spawn_blocking(move || {
        let _ = pipeline_handle.join();
    })
    .await;
    if let Some(detail) = exit_detail.as_deref() {
        info!(
            reader_exit = reader_exit_reason,
            error = detail,
            "WSS streaming session terminated"
        );
    } else {
        info!(
            reader_exit = reader_exit_reason,
            "WSS streaming session terminated cleanly"
        );
    }
}

type WsSink = futures_util::stream::SplitSink<WebSocket, Message>;
type WriterExit = (&'static str, Option<String>);

fn channel_closed_frame() -> CloseFrame {
    CloseFrame {
        code: close_code::ERROR,
        reason: "Streaming channel closed".into(),
    }
}

struct VideoQueue {
    frames: mpsc::Receiver<QueuedVideoFrame>,
    generation: watch::Receiver<StreamGeneration>,
    queue_us: Arc<AtomicU32>,
}

struct ControlQueue {
    messages: mpsc::Receiver<WireMessage>,
    clipboard: ClipboardControl,
    pongs: mpsc::Receiver<Bytes>,
}

enum ControlEvent {
    Message(Message, &'static str),
    Clipboard,
}

impl ControlQueue {
    async fn next(&mut self) -> ControlEvent {
        tokio::select! {
            biased;
            Some(data) = self.pongs.recv() => ControlEvent::Message(Message::Pong(data), "ws_pong"),
            Some(msg) = self.messages.recv() => ControlEvent::Message(Message::Binary(msg.encode()), "control"),
            Ok(()) = self.clipboard.changed() => ControlEvent::Clipboard,
        }
    }

    async fn send<S: Sink<Message> + Unpin>(
        &mut self,
        event: ControlEvent,
        sink: &mut S,
        threshold: Duration,
        log: &mut ThrottledCounter,
    ) -> Result<(), String>
    where
        S::Error: std::fmt::Display,
    {
        match event {
            ControlEvent::Message(msg, kind) => {
                send_ws_frame(sink, msg, kind, threshold, log).await
            }
            ControlEvent::Clipboard => self
                .clipboard
                .send_pending(sink)
                .await
                .map_err(|err| err.to_string()),
        }
    }
}

async fn run_control_writer(
    sink: &mut WsSink,
    mut control: ControlQueue,
    generation: watch::Receiver<StreamGeneration>,
) -> WriterExit {
    let mut log = ThrottledCounter::new(LOG_THROTTLE_INTERVAL);
    loop {
        let event = control.next().await;
        let threshold = slow_send_threshold(generation.borrow().profile);
        if let Err(err) = control.send(event, sink, threshold, &mut log).await {
            return ("send_error", Some(err));
        }
    }
}

async fn run_video_channel(
    receiver: &mut oneshot::Receiver<WebSocket>,
    sink: &mut Option<WsSink>,
    ready: oneshot::Sender<()>,
    video: VideoQueue,
) -> WriterExit {
    let Ok(Ok(socket)) = tokio::time::timeout(HEARTBEAT_TIMEOUT, receiver).await else {
        return ("video_attachment_timeout", None);
    };
    let (sender, mut incoming) = socket.split();
    let sink = sink.insert(sender);
    let _ = ready.send(());
    tokio::select! {
        result = run_ws_writer(sink, None, video) => result,
        _ = async {
            // Axum handles WebSocket ping/pong. Application messages belong on control.
            while matches!(incoming.next().await, Some(Ok(Message::Ping(_) | Message::Pong(_)))) {}
        } => ("video_disconnected", None),
    }
}

/// The same budget, generation checks and ordered video writes apply to both transports.
async fn run_ws_writer<S: Sink<Message> + Unpin>(
    ws_sink: &mut S,
    mut control: Option<ControlQueue>,
    video: VideoQueue,
) -> WriterExit
where
    S::Error: std::fmt::Display,
{
    let VideoQueue {
        frames: mut video_rx,
        mut generation,
        queue_us,
    } = video;
    let mut slow_send_log = ThrottledCounter::new(LOG_THROTTLE_INTERVAL);
    let mut stale_drop_log = ThrottledCounter::new(LOG_THROTTLE_INTERVAL);
    let mut active = *generation.borrow_and_update();
    let mut budget = video_budget::VideoBudget::for_profile(active.profile);
    let mut pending_video: Option<QueuedVideoFrame> = None;
    let mut video_ready_at = Instant::now();

    let (exit_reason, exit_error) = loop {
        let threshold = slow_send_threshold(active.profile);
        let queued = tokio::select! {
            biased;

            Ok(()) = generation.changed() => {
                active = *generation.borrow_and_update();
                budget.set_profile(active.profile);
                pending_video = None;
                continue;
            }

            Some((queue, event)) = async {
                let queue = control.as_mut()?;
                let event = queue.next().await;
                Some((queue, event))
            } => {
                if let Err(err) = queue.send(event, ws_sink, threshold, &mut slow_send_log).await {
                    break ("send_error", Some(err));
                }
                continue;
            }

            Some(queued) = video_rx.recv(), if pending_video.is_none() => queued,

            _ = async { tokio::time::sleep_until(video_ready_at.into()).await }, if pending_video.is_some() => {
                pending_video.take().expect("pending video")
            }

            else => break ("channels_closed", None),
        };

        // A configuration update may race the video receive branch.
        let latest = *generation.borrow_and_update();
        if active.id != latest.id {
            active = latest;
            budget.set_profile(active.profile);
        }
        if queued.is_stale(active.id) {
            if let Some(suppressed) = stale_drop_log.should_emit(Instant::now()) {
                debug!(
                    frame_gen = queued.generation,
                    active_gen = active.id,
                    seq = queued.seq,
                    suppressed,
                    "dropped stale video frame"
                );
            }
            continue;
        }
        let now = Instant::now();
        let size = queued.bytes.len() + queued.stream_info.as_ref().map_or(0, Bytes::len);
        let Some(ready_at) = budget.ready_at(size, now) else {
            warn!(
                size,
                seq = queued.seq,
                "video message exceeds one-second payload budget; closing stream"
            );
            break ("video_frame_too_large", None);
        };
        if ready_at > now {
            video_ready_at = ready_at;
            pending_video = Some(queued);
            continue;
        }
        budget.record(size, now);
        queue_us.store(
            duration_us(now.saturating_duration_since(queued.encoded_at)),
            Ordering::Relaxed,
        );
        let write = async {
            let threshold = slow_send_threshold(active.profile);
            if let Some(info) = queued.stream_info {
                send_ws_frame(
                    ws_sink,
                    Message::Binary(info),
                    "stream_info",
                    threshold,
                    &mut slow_send_log,
                )
                .await?;
            }
            send_ws_frame(
                ws_sink,
                Message::Binary(queued.bytes),
                "video",
                threshold,
                &mut slow_send_log,
            )
            .await
        };
        match tokio::time::timeout(VIDEO_WRITE_TIMEOUT, write).await {
            Ok(Ok(())) => (),
            Ok(Err(err)) => break ("send_error", Some(err)),
            Err(_) => break ("video_write_timeout", Some("Video write timed out".into())),
        }
    };

    debug!(
        reason = exit_reason,
        error = exit_error.as_deref().unwrap_or(""),
        "WSS writer task exiting"
    );
    (exit_reason, exit_error)
}

async fn send_ws_frame<S: Sink<Message> + Unpin>(
    ws_sink: &mut S,
    msg: Message,
    kind: &'static str,
    threshold: Duration,
    slow_send_log: &mut ThrottledCounter,
) -> Result<(), String>
where
    S::Error: std::fmt::Display,
{
    let started = Instant::now();
    let res = ws_sink.send(msg).await;
    let elapsed = started.elapsed();
    if elapsed >= threshold
        && let Some(suppressed) = slow_send_log.should_emit(Instant::now())
    {
        warn!(
            kind,
            elapsed_ms = elapsed.as_millis() as u64,
            suppressed,
            "slow WebSocket send detected (backpressure)"
        );
    }
    if let Err(err) = res {
        warn!(kind, error = %err, "WSS write error");
        return Err(err.to_string());
    }
    Ok(())
}

async fn handle_client_binary(
    payload: Bytes,
    input: &Arc<SessionInput>,
    clipboard_sync: &mut ClipboardSyncState,
    cmd_tx: &std::sync::mpsc::Sender<PipelineCommand>,
    control_tx: &mpsc::Sender<WireMessage>,
    ack_tracker: &Mutex<RttAckTracker>,
) {
    let msg = match WireMessage::decode(payload) {
        Ok(m) => m,
        Err(err) => {
            debug!(error = %err, "ignoring malformed client binary message");
            return;
        }
    };

    if let Some(cmd) = PipelineCommand::from_message(&msg) {
        input.with_active(|_| {
            let _ = cmd_tx.send(cmd);
        });
        return;
    }
    match msg {
        WireMessage::InputEvent(event) => {
            if let Some(Err(err)) = input.with_active(|injector| injector.inject(event)) {
                debug!(error = %err, "input injection failed");
            }
        }
        WireMessage::DecodeAck(ack) => {
            if let Ok(mut guard) = ack_tracker.lock() {
                guard.record_feedback(ack.seq, Instant::now(), ack.client_pressure);
            }
        }
        WireMessage::ClipboardText(text) => {
            debug!(bytes = text.len(), "applying clipboard text from client");
            clipboard_sync.apply_from_client(text, input).await;
        }
        WireMessage::HeartbeatPing { timestamp_ms } => {
            send_control(
                control_tx,
                WireMessage::HeartbeatPong { timestamp_ms },
                "heartbeat_pong",
            );
        }
        _ => {}
    }
}

fn build_stream_info(
    codec: VideoCodec,
    geometry: DisplayGeometry,
    fps: u32,
    bitrate_kbps: u32,
    max_bitrate_kbps: u32,
    codec_string: String,
) -> StreamInfoPacket {
    StreamInfoPacket {
        codec,
        scale_factor: geometry.scale_factor.min(u8::MAX as u32) as u8,
        width: geometry.pixel_width,
        height: geometry.pixel_height,
        fps,
        bitrate_kbps,
        max_bitrate_kbps,
        codec_string,
    }
}

fn build_display_list(capture: &dyn CaptureSource, active_display_id: u32) -> DisplayListPacket {
    let displays = capture.list_displays();
    let active_index = displays
        .iter()
        .position(|d| d.id == active_display_id)
        .unwrap_or(0)
        .min(u8::MAX as usize) as u8;
    DisplayListPacket {
        active_index,
        displays,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct VideoSettings {
    profile: ConnectionProfile,
    cursor_mode: CursorMode,
    fps: u32,
    preset: Option<QualityPreset>,
    codec: VideoCodec,
    capabilities: ClientCapabilitiesPacket,
    scale: ResolutionScale,
    display_id: Option<u32>,
}

impl VideoSettings {
    fn apply(&mut self, cmd: PipelineCommand) {
        match cmd {
            PipelineCommand::RequestKeyframe => (),
            PipelineCommand::SetCursorMode(mode) => self.cursor_mode = mode,
            PipelineCommand::SetQualityPreset(preset) => self.preset = Some(preset),
            PipelineCommand::SetConnectionProfile(profile) => {
                if self.profile != profile {
                    self.profile = profile;
                    self.preset.get_or_insert(QualityPreset::Medium);
                }
            }
            PipelineCommand::SetTargetFps(fps) => self.fps = fps,
            PipelineCommand::UpdateCapabilities(caps) => {
                self.capabilities = caps;
                self.codec = caps.negotiate_video_codec();
            }
            PipelineCommand::SetResolutionScale(scale) => self.scale = scale,
            PipelineCommand::SelectDisplay(id) => self.display_id = Some(id),
        }
    }

    fn bitrates(self, params: SessionParams) -> (u32, u32) {
        match self.preset {
            Some(preset) => preset.bitrates_for_profile_and_codec(self.profile, self.codec),
            None => (params.bitrate_kbps, params.max_bitrate_kbps),
        }
    }

    fn capture_config(self) -> CaptureReconfigure {
        CaptureReconfigure {
            display_id: self.display_id,
            shows_cursor: self.cursor_mode == CursorMode::Embedded,
            scale: self.scale,
            fps: self.fps,
            codec: self.codec,
        }
    }

    /// Hardware rollback must respect the current browser advertisement.
    fn rollback(self, active: Self) -> Option<Self> {
        self.capabilities
            .video_codecs()
            .any(|codec| codec == active.codec)
            .then_some(Self {
                capabilities: self.capabilities,
                ..active
            })
    }

    fn remaining_codecs(self) -> impl Iterator<Item = VideoCodec> {
        self.capabilities
            .video_codecs()
            .skip_while(move |&codec| codec != self.codec)
    }

    fn rebuild_encoder(
        &mut self,
        geometry: DisplayGeometry,
        params: SessionParams,
    ) -> Result<Box<dyn VideoEncoder>, crate::encode::EncodeError> {
        let mut last_error = crate::encode::EncodeError::UnsupportedPlatform;
        for codec in self.remaining_codecs() {
            self.codec = codec;
            let (bitrate_kbps, max_bitrate_kbps) = self.bitrates(params);
            match create_platform_encoder(EncoderConfig {
                width: geometry.pixel_width,
                height: geometry.pixel_height,
                fps: self.fps,
                bitrate_kbps,
                max_bitrate_kbps,
                codec,
                max_allowed_frame_qp: self.profile.max_allowed_frame_qp(),
                allow_software_fallback: params.allow_software_fallback,
            }) {
                Ok(encoder) => return Ok(encoder),
                Err(err) => {
                    info!(?codec, error = %err, "encoder profile unavailable");
                    last_error = err;
                }
            }
        }
        Err(last_error)
    }
}

#[allow(clippy::too_many_arguments)]
fn run_capture_encode_loop(
    mut capture: Box<dyn CaptureSource>,
    mut settings: VideoSettings,
    input: Arc<SessionInput>,
    mut geometry: DisplayGeometry,
    params: SessionParams,
    video_tx: mpsc::Sender<QueuedVideoFrame>,
    control_tx: mpsc::Sender<WireMessage>,
    cmd_rx: std::sync::mpsc::Receiver<PipelineCommand>,
    pipeline_failed_tx: oneshot::Sender<String>,
    stream_generation: watch::Sender<StreamGeneration>,
    cursor_tx: watch::Sender<CursorMode>,
    queue_us: Arc<AtomicU32>,
    ack_tracker: Arc<Mutex<RttAckTracker>>,
) {
    if input.is_cancelled() {
        return;
    }
    // Apply controls received during capture startup or video attachment before selecting hardware.
    let initial = settings;
    for cmd in cmd_rx.try_iter() {
        settings.apply(cmd);
    }
    if initial.capture_config() != settings.capture_config() {
        match capture.reconfigure(settings.capture_config()) {
            Ok(g) => geometry = g,
            Err(err) => {
                warn!(%err, "could not apply initial capture changes");
                let Some(restored) = settings.rollback(initial) else {
                    let _ = pipeline_failed_tx
                        .send(format!("cannot retain capture for this browser: {err}"));
                    return;
                };
                settings = restored;
            }
        }
    }
    settings.display_id = Some(geometry.display_id);
    if initial.display_id != settings.display_id {
        input.set_display(geometry.display_id);
        send_control(
            &control_tx,
            WireMessage::DisplayList(build_display_list(capture.as_ref(), geometry.display_id)),
            "display_list",
        );
    }
    if initial.cursor_mode != settings.cursor_mode {
        cursor_tx.send_replace(settings.cursor_mode);
    }
    if initial.profile != settings.profile {
        stream_generation.send_modify(|g| {
            g.id += 1;
            g.profile = settings.profile;
        });
        if let Ok(mut tracker) = ack_tracker.lock() {
            tracker.set_profile(settings.profile);
        }
    }
    let requested = settings.capture_config();
    let mut encoder = match settings.rebuild_encoder(geometry, params) {
        Ok(encoder) => encoder,
        Err(err) => {
            let _ = pipeline_failed_tx.send(format!("encoder startup failed: {err}"));
            return;
        }
    };
    if requested.codec != settings.codec
        && let Err(err) = capture.reconfigure(settings.capture_config())
    {
        warn!(%err, "could not adjust capture for fallback codec");
    }
    let mut congestion = DropUntilIdrController::new();
    let (avg, peak) = encoder.bitrates();
    let mut abr = AdaptiveBitrateController::new(avg, peak);
    let mut idr_limiter = IdrRecoveryLimiter::default();
    let mut idr_pending = false;
    let mut force_idr = true;
    let mut next_seq: u32 = 1;
    let mut active_generation = stream_generation.borrow().id;
    let mut announced_codec = encoder.codec_string();
    let mut announce_stream = true;
    let mut fallback = None;
    abr.set_profile(settings.profile);
    idr_limiter.set_profile(settings.profile);
    capture.set_profile(settings.profile);
    let mut next_metrics_at = Instant::now();
    let mut encode_us = 0;

    while !input.is_cancelled() {
        let mut next = settings;
        if let Some(codec) = fallback.take() {
            next.codec = codec;
        }
        let mut preset_requested = false;
        let mut cursor_toggled = false;
        for cmd in cmd_rx.try_iter() {
            match cmd {
                PipelineCommand::RequestKeyframe => idr_pending = true,
                PipelineCommand::SetCursorMode(mode) => cursor_toggled |= next.cursor_mode != mode,
                PipelineCommand::SetQualityPreset(_) => preset_requested = true,
                _ => (),
            }
            next.apply(cmd);
        }

        // Changes to unused profile support alone must not reset ABR or request an IDR.
        if next.codec == settings.codec {
            settings.capabilities = next.capabilities;
        }
        if next != settings || preset_requested || cursor_toggled {
            // Apply simultaneous capture changes in one SCStream update. Cursor composition
            // alone does not alter the encoder, adaptive rates or decoder state.
            let same_video = VideoSettings {
                cursor_mode: next.cursor_mode,
                ..settings
            };
            let requested = next.capture_config();
            let video_changed = requested != same_video.capture_config();
            let mut next_geometry = geometry;
            if video_changed || next.cursor_mode != settings.cursor_mode {
                next_geometry = match capture.reconfigure(requested) {
                    Ok(g) => g,
                    Err(err) => {
                        warn!(error = %err, ?next, "capture reconfiguration failed");
                        let Some(restored) = next.rollback(settings) else {
                            let _ = pipeline_failed_tx
                                .send(format!("cannot retain capture for this browser: {err}"));
                            return;
                        };
                        settings = restored;
                        continue;
                    }
                };
            }
            let reconfigure =
                video_changed || next_geometry != geometry || next.profile != settings.profile;
            if cursor_toggled {
                // Keep the accepted composition across encoder rollback. A quick switch away
                // and back also needs a fresh state even if the final mode is unchanged.
                settings.cursor_mode = next.cursor_mode;
                cursor_tx.send_replace(settings.cursor_mode);
                if !reconfigure && next == settings && !preset_requested {
                    continue;
                }
            }
            let mut fps_updated_in_place = false;
            if reconfigure {
                let fps_only =
                    next == VideoSettings {
                        fps: next.fps,
                        ..settings
                    } && !preset_requested;
                if fps_only && next_geometry == geometry && !encoder.has_pending() {
                    fps_updated_in_place = encoder.update_fps(next.fps).is_ok();
                }
                if !fps_updated_in_place {
                    match next.rebuild_encoder(next_geometry, params) {
                        Ok(new_encoder) => encoder = new_encoder,
                        Err(err) => {
                            let Some(restored) = next.rollback(settings) else {
                                let _ = pipeline_failed_tx
                                    .send(format!("no compatible encoder: {err}"));
                                return;
                            };
                            settings = restored;
                            warn!(error = %err, "encoder creation failed, restoring capture settings");
                            if let Err(rollback) = capture.reconfigure(settings.capture_config()) {
                                let _ = pipeline_failed_tx.send(format!(
                                    "encoder rebuild failed: {err}; capture rollback failed: {rollback}"
                                ));
                                break;
                            }
                            continue;
                        }
                    }
                }
                if requested.codec != next.codec {
                    match capture.reconfigure(next.capture_config()) {
                        Ok(g) => next_geometry = g,
                        Err(err) => {
                            warn!(error = %err, "could not adjust capture for fallback codec")
                        }
                    }
                }
                geometry = next_geometry;
                next.display_id = Some(geometry.display_id);
                input.set_display(geometry.display_id);
                announced_codec = encoder.codec_string();
            } else {
                let (avg, peak) = next.bitrates(params);
                if let Err(err) = encoder.update_bitrate(avg, peak) {
                    warn!(error = %err, "failed to update encoder bitrate");
                    continue;
                }
            }

            // Publish only settings accepted by both capture and encoder.
            if reconfigure {
                congestion.reset();
                capture.set_profile(next.profile);
                idr_limiter.set_profile(next.profile);
                abr.set_profile(next.profile);
                if let Ok(mut tracker) = ack_tracker.lock() {
                    tracker.set_profile(next.profile);
                    tracker.reset(next_seq);
                }
                active_generation = active_generation.saturating_add(1);
                stream_generation.send_replace(StreamGeneration {
                    id: active_generation,
                    profile: next.profile,
                });
                encode_us = 0;
                queue_us.store(0, Ordering::Relaxed);
            }
            if next.display_id != settings.display_id {
                send_control(
                    &control_tx,
                    WireMessage::DisplayList(build_display_list(
                        capture.as_ref(),
                        geometry.display_id,
                    )),
                    "display_list",
                );
            }
            settings = next;
            let (avg, peak) = encoder.bitrates();
            if !fps_updated_in_place {
                abr.set_target(avg, peak);
            }
            force_idr = true;
            next_metrics_at = Instant::now();
            info!(?settings, avg, peak, "updated stream settings");
            announce_stream = true;
        }

        let now = Instant::now();
        if now >= next_metrics_at {
            let (avg_bitrate_kbps, max_bitrate_kbps) = encoder.bitrates();
            let metrics = PipelineMetricsPacket {
                profile: settings.profile,
                target_fps: settings.fps as u16,
                avg_bitrate_kbps,
                max_bitrate_kbps,
                encode_us,
                queue_us: queue_us.load(Ordering::Relaxed),
                capture_pixel_format: capture.pixel_format(),
            };
            // Telemetry is expendable when the control queue is busy.
            let _ = control_tx.try_send(WireMessage::PipelineMetrics(metrics));
            next_metrics_at = now + METRICS_INTERVAL;
        }

        if congestion.is_draining() {
            let now = Instant::now();
            let queue_has_space = video_tx.capacity() > 0;
            let drained = queue_has_space
                && ack_tracker
                    .lock()
                    .map(|t| t.is_drained(next_seq, abr.current_bitrates().1))
                    .unwrap_or(true);
            if congestion.check_drain_complete(queue_has_space, drained, now) {
                if let Ok(mut guard) = ack_tracker.lock() {
                    guard.reset_inflight_keep_baseline(next_seq);
                }
                abr.note_drain_exit(now);
                idr_pending = true;
            }
        }

        // Check deferred requests even when capture is idle. The deadline shortens the
        // capture wait so a cooldown never depends on a subsequent screen update.
        let mut poll_timeout = Duration::from_millis(16);
        if !congestion.is_draining() && video_tx.capacity() > 0 {
            if idr_pending && !force_idr {
                let remaining = idr_limiter.remaining(Instant::now());
                force_idr = remaining.is_zero();
                poll_timeout = poll_timeout.min(remaining);
            }
            if force_idr {
                capture.request_refresh();
            }
        }

        // Drain even on a stationary desktop. Poll briefly only while VT owns a frame.
        let mut output = encoder.drain_ready();
        if matches!(&output, Ok(frames) if frames.is_empty()) {
            if encoder.has_pending() {
                poll_timeout = poll_timeout.min(Duration::from_millis(1));
            }
            match capture.next_frame(poll_timeout) {
                Ok(Some(mut captured)) if !congestion.is_draining() => {
                    if input.is_cancelled() {
                        break;
                    }
                    if captured.force_idr && video_tx.capacity() == 0 {
                        captured.force_idr = false;
                    }
                    if force_idr {
                        encoder.request_keyframe();
                        idr_limiter.record_forced_idr(Instant::now());
                        force_idr = false;
                        idr_pending = true;
                    }
                    output = encoder.submit(&captured);
                }
                Ok(_) => continue,
                Err(err) => {
                    let _ = pipeline_failed_tx.send(format!("capture error: {err}"));
                    break;
                }
            }
        }

        let encoded_frames = match output {
            Ok(frames) if frames.is_empty() => continue,
            Ok(frames) => frames,
            Err(err) => {
                if matches!(err, crate::encode::EncodeError::UnsupportedProfile(_)) {
                    info!(error = %err, codec = ?settings.codec, "encoder profile unavailable for capture format");
                } else {
                    warn!(error = %err, codec = ?settings.codec, "video encoder returned error");
                }
                congestion.require_keyframe();
                // A hardware session can reject a profile on its first actual pixel buffer.
                if settings.codec.is_hevc() && !matches!(err, crate::encode::EncodeError::Timeout) {
                    fallback = settings.remaining_codecs().nth(1);
                }
                idr_pending = true;
                continue;
            }
        };

        let encoded_at = Instant::now();
        encode_us = duration_us(encoder.last_encode_duration());
        let current_codec = encoder.codec_string();
        if current_codec != announced_codec {
            announced_codec = current_codec;
            announce_stream = true;
        }

        let now = Instant::now();
        for frame in encoded_frames {
            let queue_full = video_tx.capacity() == 0;
            let (inflight_congested, has_ack, client_pressure, diag) = ack_tracker
                .lock()
                .map(|t| {
                    (
                        t.is_congested(next_seq, settings.fps, now, abr.current_bitrates().1),
                        t.has_ack(),
                        t.client_pressure(now),
                        (
                            t.diagnostic(next_seq, settings.fps),
                            t.pending_bytes(),
                            t.oldest_pending_age(now),
                        ),
                    )
                })
                .unwrap_or_default();
            let congested = queue_full || inflight_congested;

            match congestion.evaluate_at(frame.keyframe, congested, now) {
                FrameDecision::Send => {
                    if frame.keyframe {
                        idr_pending = false;
                    }
                    let seq = next_seq;
                    next_seq = next_seq.wrapping_add(1).max(1);
                    let encoded_bytes = frame.data.len();
                    // Keep configuration with the first frame it describes, including across
                    // queue pressure, codec parameter changes and generation invalidation.
                    let stream_info = announce_stream.then(|| {
                        let (avg, peak) = encoder.bitrates();
                        WireMessage::StreamInfo(build_stream_info(
                            encoder.codec(),
                            geometry,
                            settings.fps,
                            avg,
                            peak,
                            announced_codec.clone(),
                        ))
                        .encode()
                    });
                    match video_tx.try_send(QueuedVideoFrame {
                        stream_info,
                        generation: active_generation,
                        seq,
                        encoded_at,
                        bytes: VideoFramePacket::encode_frame(seq, frame),
                    }) {
                        Ok(()) => {
                            announce_stream = false;
                            if let Ok(mut guard) = ack_tracker.lock() {
                                guard.record_sent(seq, now, encoded_bytes);
                            }
                            if !congested
                                && has_ack
                                && !client_pressure
                                && let Some((next_avg, next_max)) = abr.on_healthy_tick(now)
                                && encoder.update_bitrate(next_avg, next_max).is_ok()
                            {
                                info!(next_avg, next_max, "ABR recovered bitrate upward");
                                announce_stream = true;
                            }
                        }
                        Err(mpsc::error::TrySendError::Full(_)) => {
                            congestion.mark_dropped_frame();
                            announce_stream |= apply_congestion_backoff(
                                now,
                                &mut abr,
                                encoder.as_mut(),
                                true,
                                diag,
                            );
                        }
                        Err(mpsc::error::TrySendError::Closed(_)) => {
                            return;
                        }
                    }
                }
                FrameDecision::DropAndRequestIdr => {
                    debug!("delivery congestion detected, draining queue before recovery IDR");
                    if queue_full || (has_ack && !client_pressure) {
                        announce_stream |= apply_congestion_backoff(
                            now,
                            &mut abr,
                            encoder.as_mut(),
                            queue_full,
                            diag,
                        );
                    }
                }
                FrameDecision::DropWaitingForIdr => {
                    debug!("dropping P-frame while awaiting IDR");
                }
            }
        }
    }
}

fn apply_congestion_backoff(
    now: Instant,
    abr: &mut AdaptiveBitrateController,
    encoder: &mut dyn VideoEncoder,
    queue_full: bool,
    diag: ((u32, u32, u64, u64), usize, Duration),
) -> bool {
    if let Some((next_avg, next_max)) = abr.on_congestion(now)
        && encoder.update_bitrate(next_avg, next_max).is_ok()
    {
        let ((inflight, max_inflight, baseline_ms, queueing_ms), pending_bytes, oldest_pending_age) = diag;
        info!(
            next_avg,
            next_max,
            queue_full,
            pending_bytes,
            oldest_pending_ms = oldest_pending_age.as_millis() as u64,
            inflight,
            max_inflight,
            baseline_ms,
            queueing_ms,
            "ABR reduced bitrate under congestion"
        );
        return true;
    }
    false
}

fn unix_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::clipboard::InMemoryClipboard;
    use crate::input::{InputEvent, RecordingInputSink};

    const HOST_PNG: &[u8] = b"\x89PNG\r\n\x1a\nhost";
    const CLIENT_PNG: &[u8] = b"\x89PNG\r\n\x1a\nclient";

    fn active_input() -> Arc<SessionInput> {
        let input = Arc::new(SessionInput::new(
            1,
            Arc::new(RecordingInputSink::default()),
        ));
        assert!(input.start(1));
        input
    }

    async fn next_notification(control: &mut ClipboardControl) -> Option<WireMessage> {
        if !control.pending.has_changed().unwrap() {
            return None;
        }
        let mut sent = Vec::new();
        control.send_pending(&mut sent).await.unwrap();
        sent.pop().map(|message| {
            let Message::Binary(data) = message else {
                panic!("expected binary clipboard control")
            };
            WireMessage::decode(data).unwrap()
        })
    }

    #[tokio::test(start_paused = true)]
    async fn idle_video_has_no_deadline_but_a_stalled_write_stops_the_writer() {
        for stream_info in [None, Some(Bytes::from_static(b"config"))] {
            let (tx, frames) = mpsc::channel(1);
            let (_generation, generation) = watch::channel(StreamGeneration {
                id: 1,
                profile: ConnectionProfile::Tunnel,
            });
            let video = VideoQueue {
                frames,
                generation,
                queue_us: Arc::default(),
            };
            let mut sink = Box::pin(futures_util::sink::unfold((), |_, _: Message| {
                std::future::pending::<Result<(), std::io::Error>>()
            }));
            let mut writer = std::pin::pin!(run_ws_writer(&mut sink, None, video));
            assert!(
                tokio::time::timeout(HEARTBEAT_TIMEOUT * 2, &mut writer)
                    .await
                    .is_err()
            );
            tx.send(QueuedVideoFrame {
                generation: 1,
                seq: 1,
                encoded_at: Instant::now(),
                stream_info,
                bytes: Bytes::from_static(b"video"),
            })
            .await
            .unwrap();
            let start = tokio::time::Instant::now();
            let (reason, _) = tokio::time::timeout(VIDEO_WRITE_TIMEOUT * 2, writer)
                .await
                .unwrap();
            assert_eq!(reason, "video_write_timeout");
            assert!(start.elapsed() >= VIDEO_WRITE_TIMEOUT);
        }
    }

    #[test]
    fn encoder_fallback_and_rollback_require_the_advertised_depth() {
        use crate::encode::CodecPreference;
        let mut settings = VideoSettings {
            profile: ConnectionProfile::Tunnel,
            cursor_mode: CursorMode::Local,
            fps: 60,
            preset: None,
            codec: VideoCodec::H264,
            capabilities: Default::default(),
            scale: ResolutionScale::Native100,
            display_id: None,
        };
        let mut caps = ClientCapabilitiesPacket {
            hevc_444_10: true,
            preferred_codec: CodecPreference::Hevc444,
            ..Default::default()
        };
        settings.apply(PipelineCommand::UpdateCapabilities(caps));
        assert_eq!(
            settings.remaining_codecs().collect::<Vec<_>>(),
            [VideoCodec::Hevc444, VideoCodec::H264]
        );
        let ten_bit = settings;
        caps.hevc_444_8 = true;
        settings.apply(PipelineCommand::UpdateCapabilities(caps));
        assert_eq!(
            settings.remaining_codecs().nth(1),
            Some(VideoCodec::Hevc444EightBit)
        );
        assert!(settings.rollback(ten_bit).is_some());
        caps.hevc_444_10 = false;
        settings.apply(PipelineCommand::UpdateCapabilities(caps));
        assert!(settings.rollback(ten_bit).is_none());
        assert_eq!(
            settings.remaining_codecs().collect::<Vec<_>>(),
            [VideoCodec::Hevc444EightBit, VideoCodec::H264]
        );
    }

    #[test]
    fn encoder_failure_suppresses_dependent_frames_through_recovery() {
        let mut state = DropUntilIdrController::new();
        state.require_keyframe();
        for _ in 0..3 {
            assert_eq!(
                state.evaluate(false, false),
                FrameDecision::DropWaitingForIdr
            );
        }
        assert_eq!(state.evaluate(true, false), FrameDecision::Send);
        assert_eq!(state.evaluate(false, false), FrameDecision::Send);
        state.mark_dropped_frame();
        state.require_keyframe();
        assert!(state.is_draining());
    }

    #[test]
    fn direct_pressure_feedback_allows_immediate_recovery_idr() {
        let start = Instant::now();
        let now = start + Duration::from_millis(5);
        let mut tracker = RttAckTracker::new();
        tracker.set_profile(ConnectionProfile::Direct);
        for seq in 1..=4 {
            tracker.record_sent(seq, start, 1200);
            tracker.record_ack(seq, now);
        }
        for seq in 5..=8 {
            tracker.record_sent(seq, now, 1200);
        }
        let mut congestion = DropUntilIdrController::new();
        let blocked = tracker.is_congested(9, 60, now, 100_000);
        assert_eq!(
            congestion.evaluate_at(false, blocked, now),
            FrameDecision::DropAndRequestIdr
        );
        assert!(!tracker.is_drained(9, 100_000));
        let recovered = now + Duration::from_millis(20);
        for seq in 5..=8 {
            tracker.record_feedback(seq, recovered, true);
        }
        assert_eq!(tracker.pending_bytes(), 0);
        assert_eq!(tracker.inflight_frames(9), 0);
        assert_eq!(tracker.baseline_rtt(), Some(Duration::from_millis(5)));
        assert_eq!(tracker.latest_rtt(), None);
        assert!(congestion.check_drain_complete(true, tracker.is_drained(9, 100_000), recovered));
        assert_eq!(
            congestion.evaluate_at(true, false, recovered),
            FrameDecision::Send
        );
    }

    #[tokio::test]
    async fn superseded_polls_cannot_replace_or_clear_a_client_upload() {
        let clipboard = Arc::new(InMemoryClipboard::new());
        let images = Arc::new(ClipboardImageStore::new());
        let (mut sync, mut control) = ClipboardSyncState::new(clipboard.clone(), images.clone());
        for image in [true, false] {
            if image {
                clipboard.write_image_png(HOST_PNG);
            } else {
                clipboard.write_text("host");
            }
            let poll = sync.spawn_poll_host_change().await.unwrap().unwrap();
            let epoch = poll.epoch;
            let id = images
                .write_client_image(
                    clipboard.clone(),
                    PreparedImage::new(CLIENT_PNG).unwrap(),
                    || true,
                )
                .await
                .unwrap();
            assert_eq!(images.lock().write_epoch, epoch + 1);
            sync.apply_poll_outcome(poll, false);
            assert_eq!(images.get(Some(id)).unwrap().png, CLIENT_PNG);
            let echo = sync.spawn_poll_host_change().await.unwrap().unwrap();
            sync.apply_poll_outcome(echo, false);
            assert_eq!(next_notification(&mut control).await, None);
        }
    }

    #[tokio::test]
    async fn client_text_deduplication_requires_the_same_pasteboard_revision() {
        let clipboard = Arc::new(InMemoryClipboard::new());
        let images = Arc::new(ClipboardImageStore::new());
        let (mut sync, mut control) = ClipboardSyncState::new(clipboard.clone(), images.clone());
        let input = active_input();
        sync.apply_from_client("copy".into(), &input).await;
        sync.apply_from_client("copy".into(), &input).await;
        assert_eq!(clipboard.change_count(), 1);
        clipboard.write_image_png(HOST_PNG);
        let poll = sync.spawn_poll_host_change().await.unwrap().unwrap();
        assert!(images.get(None).is_none());
        sync.apply_from_client("copy".into(), &input).await;
        assert_eq!(clipboard.change_count(), 3);
        assert_eq!(clipboard.read_text().as_deref(), Some("copy"));
        sync.apply_poll_outcome(poll, false);
        assert!(images.get(None).is_none());
        assert_eq!(next_notification(&mut control).await, None);
        assert!(sync.spawn_poll_host_change().await.unwrap().is_none());

        // A host app can copy the same string with additional pasteboard formats.
        clipboard.write_text("copy");
        let poll = sync.spawn_poll_host_change().await.unwrap().unwrap();
        sync.apply_poll_outcome(poll, false);
        assert_eq!(next_notification(&mut control).await, None);
        sync.apply_from_client("copy".into(), &input).await;
        assert_eq!(clipboard.change_count(), 5);
    }

    #[tokio::test]
    async fn host_copy_immediately_after_client_write_remains_visible_to_polling() {
        struct ReplacingClipboard(InMemoryClipboard);
        impl ClipboardProvider for ReplacingClipboard {
            fn change_count(&self) -> i64 {
                self.0.change_count()
            }
            fn read_text(&self) -> Option<String> {
                self.0.read_text()
            }
            fn write_text_with_count(&self, text: &str) -> Option<i64> {
                let count = self.0.write_text_with_count(text)?;
                self.0.write_text("host");
                Some(count)
            }
        }
        let (mut sync, mut control) = ClipboardSyncState::new(
            Arc::new(ReplacingClipboard(InMemoryClipboard::new())),
            Arc::new(ClipboardImageStore::new()),
        );
        let input = active_input();
        sync.apply_from_client("client".into(), &input).await;
        let poll = sync.spawn_poll_host_change().await.unwrap().unwrap();
        sync.apply_poll_outcome(poll, false);
        assert_eq!(
            next_notification(&mut control).await,
            Some(WireMessage::ClipboardText("host".into()))
        );
    }

    #[tokio::test]
    async fn clipboard_coalesces_changes_and_commits_empty_and_duplicate_revisions() {
        let clipboard = Arc::new(InMemoryClipboard::new());
        let images = Arc::new(ClipboardImageStore::new());
        let (mut sync, mut control) = ClipboardSyncState::new(clipboard.clone(), images.clone());
        let mut poll = async || {
            let outcome = sync.spawn_poll_host_change().await.unwrap().unwrap();
            sync.apply_poll_outcome(outcome, false);
            assert_eq!(sync.last_change_count, Some(clipboard.change_count()));
            assert!(sync.spawn_poll_host_change().await.unwrap().is_none());
        };
        // No writer consumes notifications while the host changes formats.
        clipboard.write_text("superseded");
        poll().await;
        clipboard.write_image_png(HOST_PNG);
        poll().await;
        let id = images.get(None).unwrap().id;
        clipboard.write_image_png(HOST_PNG);
        poll().await;
        assert_eq!(images.get(None).unwrap().id, id);
        clipboard.clear();
        poll().await;
        assert!(images.get(None).is_none());
        assert_eq!(next_notification(&mut control).await, None);

        clipboard.write_text("intermediate");
        poll().await;
        clipboard.write_image_png(HOST_PNG);
        poll().await;
        clipboard.write_image_png(HOST_PNG);
        poll().await;
        let Some(WireMessage::ClipboardImageReady { image_id, .. }) =
            next_notification(&mut control).await
        else {
            panic!("expected a clipboard image announcement");
        };
        assert_ne!(image_id, id);
        assert_eq!(images.get(Some(image_id)).unwrap().png, HOST_PNG);
        assert_eq!(next_notification(&mut control).await, None);
    }

    #[tokio::test]
    async fn pending_controls_are_revalidated_when_the_sink_becomes_ready() {
        let clipboard = Arc::new(InMemoryClipboard::new());
        let images = Arc::new(ClipboardImageStore::new());
        let (mut sync, mut control) = ClipboardSyncState::new(clipboard.clone(), images.clone());
        let input = active_input();
        for text in [true, false] {
            if text {
                clipboard.write_text("host");
            } else {
                clipboard.write_image_png(HOST_PNG);
            }
            let poll = sync.spawn_poll_host_change().await.unwrap().unwrap();
            sync.apply_poll_outcome(poll, false);
            control.changed().await.unwrap();
            assert!(control.pending.borrow().is_some());
            // Hold the sink behind an outstanding ping while the client writes.
            let (resume, wait) = oneshot::channel();
            let mut sink = Box::pin(futures_util::sink::unfold(
                Some(wait),
                |gate, message| async move {
                    assert!(
                        matches!(message, Message::Ping(_)),
                        "sent stale clipboard data"
                    );
                    gate.unwrap().await.unwrap();
                    Ok::<_, ()>(None)
                },
            ));
            sink.feed(Message::Ping(Bytes::new())).await.unwrap();
            let mut send = std::pin::pin!(control.send_pending(&mut sink));
            assert!(futures_util::poll!(&mut send).is_pending());
            if text {
                sync.apply_from_client("client".into(), &input).await;
            } else {
                images
                    .write_client_image(
                        clipboard.clone(),
                        PreparedImage::new(CLIENT_PNG).unwrap(),
                        || true,
                    )
                    .await
                    .unwrap();
            }
            resume.send(()).unwrap();
            send.await.unwrap();
        }
    }

    #[tokio::test]
    async fn failed_client_write_preserves_a_pending_host_notification() {
        let clipboard = Arc::new(InMemoryClipboard::new());
        let images = Arc::new(ClipboardImageStore::new());
        let (mut sync, mut control) = ClipboardSyncState::new(clipboard.clone(), images.clone());
        clipboard.write_text("host");
        let poll = sync.spawn_poll_host_change().await.unwrap().unwrap();
        sync.apply_poll_outcome(poll, false);
        control.changed().await.unwrap();
        let (started, writing) = oneshot::channel();
        let (resume, wait) = oneshot::channel();
        let write = tokio::spawn(async move {
            images
                .write_client(
                    || true,
                    move |_| {
                        started.send(()).unwrap();
                        wait.blocking_recv().unwrap();
                        None::<()>
                    },
                    |_, _| unreachable!(),
                )
                .await
        });
        writing.await.unwrap();
        let mut sent = Vec::new();
        control.send_pending(&mut sent).await.unwrap();
        assert!(sent.is_empty());
        assert!(futures_util::poll!(Box::pin(control.changed())).is_pending());
        resume.send(()).unwrap();
        assert_eq!(
            write.await.unwrap(),
            Err(crate::clipboard::ClipboardWriteError::Failed)
        );
        assert_eq!(
            next_notification(&mut control).await,
            Some(WireMessage::ClipboardText("host".into()))
        );
    }

    #[tokio::test]
    async fn unavailable_content_retries_the_same_revision_without_clearing_the_image() {
        use crate::clipboard::ClipboardUnavailable;
        struct DelayedClipboard(std::sync::atomic::AtomicBool);
        impl ClipboardProvider for DelayedClipboard {
            fn change_count(&self) -> i64 {
                42
            }
            fn read_text(&self) -> Option<String> {
                Some("ready".into())
            }
            fn write_text_with_count(&self, _: &str) -> Option<i64> {
                unreachable!()
            }
            fn read_content(&self) -> Result<Option<ClipboardContent>, ClipboardUnavailable> {
                if self.0.swap(false, Ordering::Relaxed) {
                    Err(ClipboardUnavailable)
                } else {
                    Ok(self.read_text().map(ClipboardContent::Text))
                }
            }
        }
        for initial in [true, false] {
            let images = Arc::new(ClipboardImageStore::new());
            images.store_host_image(HOST_PNG);
            let clipboard = Arc::new(DelayedClipboard(std::sync::atomic::AtomicBool::new(true)));
            let (mut sync, mut control) = ClipboardSyncState::new(clipboard, images.clone());
            if !initial {
                sync.last_change_count = Some(41);
            }
            let previous = sync.last_change_count;
            assert!(sync.spawn_poll_host_change().await.unwrap().is_none());
            assert_eq!(sync.last_change_count, previous);
            assert!(images.get(None).is_some());
            let poll = sync.spawn_poll_host_change().await.unwrap().unwrap();
            sync.apply_poll_outcome(poll, false);
            assert_eq!(sync.last_change_count, Some(42));
            assert!(images.get(None).is_none());
            assert_eq!(
                next_notification(&mut control).await,
                Some(WireMessage::ClipboardText("ready".into()))
            );
        }
    }

    #[tokio::test]
    async fn revoked_reader_and_late_guard_cannot_change_active_viewer_state() {
        let sink = Arc::new(RecordingInputSink::default());
        let clipboard = Arc::new(InMemoryClipboard::new());
        let (mut sync, _control) =
            ClipboardSyncState::new(clipboard.clone(), Arc::new(ClipboardImageStore::new()));
        let (cmd_tx, cmd_rx) = std::sync::mpsc::channel();
        let (control_tx, _control_rx) = mpsc::channel(1);
        let tracker = Mutex::new(RttAckTracker::new());
        let mut deliver = async |session: &Arc<SessionInput>, msg: WireMessage| {
            handle_client_binary(
                msg.encode(),
                session,
                &mut sync,
                &cmd_tx,
                &control_tx,
                &tracker,
            )
            .await;
        };
        let start = |id| {
            let input = Arc::new(SessionInput::new(id, sink.clone()));
            assert!(input.start(id as u32));
            SessionGuard { input }
        };
        let first = start(1);
        first.input.revoke();
        let second = start(2);
        let held = InputEvent::Key {
            code: "MetaLeft".into(),
            pressed: true,
        };
        deliver(&second.input, WireMessage::InputEvent(held.clone())).await;
        deliver(&second.input, WireMessage::ClipboardText("active".into())).await;
        deliver(
            &first.input,
            WireMessage::InputEvent(InputEvent::ReleaseAllModifiers),
        )
        .await;
        deliver(&first.input, WireMessage::InputEvent(held.clone())).await;
        deliver(&first.input, WireMessage::ClipboardText("displaced".into())).await;
        deliver(&first.input, WireMessage::SelectDisplay { display_id: 42 }).await;
        first.input.set_display(42);
        drop(first);
        assert!(cmd_rx.try_recv().is_err());
        assert_eq!(sink.selected_display(), 2);
        assert_eq!(clipboard.read_text().as_deref(), Some("active"));
        assert_eq!(
            sink.snapshot(),
            [InputEvent::ReleaseAllModifiers, held.clone()]
        );
        assert_eq!(sink.session_ends(), 1);
        let owner = second.input.clone();
        drop(second);
        assert!(owner.is_cancelled());
        assert_eq!(
            sink.snapshot(),
            [
                InputEvent::ReleaseAllModifiers,
                held,
                InputEvent::ReleaseAllModifiers
            ]
        );
        assert_eq!(sink.session_ends(), 2);
    }

    #[test]
    fn drops_all_p_frames_until_next_idr() {
        let t0 = Instant::now();
        let mut ctrl = DropUntilIdrController::new();
        assert_eq!(ctrl.evaluate_at(true, false, t0), FrameDecision::Send);
        assert_eq!(ctrl.evaluate_at(false, false, t0), FrameDecision::Send);

        // Congestion enters draining phase and holds both P-frames and keyframes until pipe clears.
        assert_eq!(
            ctrl.evaluate_at(false, true, t0),
            FrameDecision::DropAndRequestIdr
        );
        assert!(ctrl.is_draining());
        assert!(ctrl.is_waiting_for_idr());
        assert_eq!(
            ctrl.evaluate_at(true, true, t0 + Duration::from_millis(50)),
            FrameDecision::DropWaitingForIdr
        );

        // Never break out of draining while the local send queue is still full.
        assert!(!ctrl.check_drain_complete(false, true, t0 + Duration::from_secs(10)));
        // Once the pipe drains with queue capacity, transitions to awaiting IDR.
        assert!(ctrl.check_drain_complete(true, true, t0 + Duration::from_millis(100)));
        assert!(!ctrl.is_draining());
        assert!(ctrl.is_waiting_for_idr());
        assert_eq!(
            ctrl.evaluate_at(false, false, t0 + Duration::from_millis(120)),
            FrameDecision::DropWaitingForIdr
        );

        // Next IDR resets the state machine back to streaming.
        assert_eq!(
            ctrl.evaluate_at(true, false, t0 + Duration::from_millis(140)),
            FrameDecision::Send
        );
        assert!(!ctrl.is_waiting_for_idr());
        assert_eq!(
            ctrl.evaluate_at(false, false, t0 + Duration::from_millis(160)),
            FrameDecision::Send
        );
    }

    #[test]
    fn heartbeat_tracker_expires_after_timeout() {
        let start = Instant::now();
        let mut tracker = HeartbeatTracker {
            timeout: Duration::from_secs(15),
            last_seen: start,
        };
        assert!(!tracker.is_expired(start + Duration::from_secs(10)));
        assert!(tracker.is_expired(start + Duration::from_secs(15)));
        tracker.record_activity(start + Duration::from_secs(14));
        assert!(!tracker.is_expired(start + Duration::from_secs(20)));
    }

    #[test]
    fn queued_video_frame_detects_stale_generation() {
        let pkt = VideoFramePacket {
            seq: 1,
            timestamp_us: 0,
            keyframe: false,
            codec_config: false,
            payload: Bytes::new(),
        };
        let frame = QueuedVideoFrame {
            generation: 2,
            seq: pkt.seq,
            encoded_at: Instant::now(),
            stream_info: None,
            bytes: pkt.encode(),
        };
        assert!(!frame.is_stale(1));
        assert!(!frame.is_stale(2));
        assert!(frame.is_stale(3));
    }

    #[test]
    fn throttled_counter_suppresses_within_interval_and_reports_count() {
        let t0 = Instant::now();
        let mut counter = ThrottledCounter::new(Duration::from_secs(2));
        assert_eq!(counter.should_emit(t0), Some(0));
        assert_eq!(counter.should_emit(t0 + Duration::from_millis(500)), None);
        assert_eq!(counter.should_emit(t0 + Duration::from_millis(1500)), None);
        assert_eq!(counter.should_emit(t0 + Duration::from_secs(2)), Some(2));
    }

    #[test]
    fn truncate_utf8_bytes_respects_char_boundaries_and_limit() {
        let ascii = "a".repeat(150);
        assert_eq!(
            crate::protocol::truncate_utf8_at_char_boundary(&ascii, MAX_WS_CLOSE_REASON_BYTES)
                .len(),
            123
        );

        let multi = format!("{}é", "x".repeat(122));
        let truncated =
            crate::protocol::truncate_utf8_at_char_boundary(&multi, MAX_WS_CLOSE_REASON_BYTES);
        assert!(truncated.len() <= MAX_WS_CLOSE_REASON_BYTES);
        assert_eq!(truncated.len(), 122);
        assert!(truncated.is_ascii());
    }
}
