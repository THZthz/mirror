use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::ws::{CloseFrame, Message, WebSocket};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use thiserror::Error;
use tokio::sync::{mpsc, watch};
use tracing::{debug, info, warn};

use crate::audio::{AudioEncoder, create_platform_opus_encoder};
use crate::capture::{CaptureReconfigure, CaptureSource, DisplayGeometry};
use crate::clipboard::{ClipboardContent, ClipboardImageStore, ClipboardProvider};
use crate::config::{QualityPreset, ResolutionScale};
use crate::encode::{
    EncoderConfig, VideoCodec, VideoEncoder, create_platform_encoder_with_fallback,
};
use crate::input::{InputEvent, InputInjector};
use crate::protocol::{
    AudioFramePacket, ClientCapabilitiesPacket, DisplayListPacket, StreamInfoPacket,
    VideoFramePacket, WireMessage,
};

pub mod abr;
mod video_budget;

use abr::{AdaptiveBitrateController, IdrRecoveryLimiter, RttAckTracker};

pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(5);
pub const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(15);

/// Polling interval for host-to-client clipboard sync.
const CLIPBOARD_POLL_INTERVAL: Duration = Duration::from_millis(400);

/// Bounded video frame queue between the encoder thread and the WSS writer task.
const VIDEO_QUEUE_CAPACITY: usize = 4;

/// Bounded audio packet queue between the pipeline thread and the WSS writer task.
const AUDIO_QUEUE_CAPACITY: usize = 16;

/// Bounded control message queue between the reader/pipeline tasks and the WSS writer task.
const CONTROL_QUEUE_CAPACITY: usize = 64;

/// Send latency threshold above which a WebSocket write logs a throttled backpressure warning.
const SLOW_SEND_WARN_THRESHOLD: Duration = Duration::from_millis(250);

/// Minimum interval between repeated slow-send or stale-frame warnings.
const LOG_THROTTLE_INTERVAL: Duration = Duration::from_secs(2);

/// Maximum time to wait for the writer task to flush a Close frame during teardown.
const WRITER_SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(750);

/// RFC 6455 limit for WebSocket Close frame reason text (125-byte payload minus 2-byte code).
const MAX_WS_CLOSE_REASON_BYTES: usize = 123;

#[derive(Debug, Clone, PartialEq, Eq)]
struct WriterShutdown {
    code: u16,
    reason: Option<String>,
}

#[derive(Debug)]
struct QueuedVideoFrame {
    generation: u64,
    packet: VideoFramePacket,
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
    SetQualityPreset(QualityPreset),
    UpdateCapabilities(ClientCapabilitiesPacket),
    SetResolutionScale(ResolutionScale),
    SelectDisplay(u32),
    SetAudioEnabled(bool),
}

#[derive(Debug, Clone, Copy)]
pub struct SessionParams {
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub max_bitrate_kbps: u32,
    pub allow_software_fallback: bool,
}

enum HostClipboardUpdate {
    Text(String),
    ImageReady { image_id: u64, byte_len: u32 },
}

struct ClipboardPollOutcome {
    epoch: u64,
    new_change_count: i64,
    new_synced_text: Option<String>,
    update: Option<HostClipboardUpdate>,
}

struct ClipboardSyncState {
    provider: Arc<dyn ClipboardProvider>,
    image_store: Arc<ClipboardImageStore>,
    last_change_count: i64,
    last_synced_text: Option<String>,
    client_write_epoch: u64,
}

impl ClipboardSyncState {
    fn new(provider: Arc<dyn ClipboardProvider>, image_store: Arc<ClipboardImageStore>) -> Self {
        let initial_count = provider.change_count();
        let initial_text = provider.read_text();
        Self {
            provider,
            image_store,
            last_change_count: initial_count,
            last_synced_text: initial_text,
            client_write_epoch: 0,
        }
    }

    fn spawn_poll_host_change(&self) -> tokio::task::JoinHandle<Option<ClipboardPollOutcome>> {
        let provider = Arc::clone(&self.provider);
        let image_store = Arc::clone(&self.image_store);
        let last_change_count = self.last_change_count;
        let last_synced_text = self.last_synced_text.clone();
        let epoch = self.client_write_epoch;

        tokio::task::spawn_blocking(move || {
            let count = provider.change_count();
            if count == last_change_count {
                return None;
            }
            match provider.read_content() {
                Some(ClipboardContent::ImagePng(png)) => {
                    let update = image_store
                        .store_host_image(png)
                        .map(|(image_id, byte_len)| HostClipboardUpdate::ImageReady {
                            image_id,
                            byte_len,
                        });
                    Some(ClipboardPollOutcome {
                        epoch,
                        new_change_count: count,
                        new_synced_text: None,
                        update,
                    })
                }
                Some(ClipboardContent::Text(text)) => {
                    image_store.clear_active_image();
                    if last_synced_text.as_deref() == Some(text.as_str()) {
                        return Some(ClipboardPollOutcome {
                            epoch,
                            new_change_count: count,
                            new_synced_text: Some(text),
                            update: None,
                        });
                    }
                    Some(ClipboardPollOutcome {
                        epoch,
                        new_change_count: count,
                        new_synced_text: Some(text.clone()),
                        update: Some(HostClipboardUpdate::Text(text)),
                    })
                }
                None => Some(ClipboardPollOutcome {
                    epoch,
                    new_change_count: count,
                    new_synced_text: last_synced_text,
                    update: None,
                }),
            }
        })
    }

    fn apply_poll_outcome(&mut self, outcome: ClipboardPollOutcome) -> Option<HostClipboardUpdate> {
        if outcome.epoch != self.client_write_epoch {
            return None;
        }
        self.last_change_count = outcome.new_change_count;
        self.last_synced_text = outcome.new_synced_text;
        outcome.update
    }

    fn apply_from_client(&mut self, text: String) {
        if self.last_synced_text.as_deref() == Some(text.as_str()) {
            return;
        }
        if self.provider.write_text(&text) {
            self.client_write_epoch += 1;
            self.image_store.clear_active_image();
            self.last_synced_text = Some(text);
            self.last_change_count = self.provider.change_count();
        }
    }
}

/// Runs a complete live streaming session over an upgraded Axum WebSocket.
///
/// Owns capture, encoding, adaptive bitrate control, drop-until-IDR backpressure, decode-ACK
/// tracking, heartbeats, clipboard sync, optional Opus audio streaming, input injection, and
/// guaranteed modifier release on exit or preemption.
pub async fn run_wss_session(
    socket: WebSocket,
    capture: Box<dyn CaptureSource>,
    input: Arc<dyn InputInjector>,
    clipboard: Arc<dyn ClipboardProvider>,
    clipboard_images: Arc<ClipboardImageStore>,
    params: SessionParams,
    mut cancel_rx: watch::Receiver<bool>,
) {
    let geometry = capture.geometry();
    input.set_display(geometry.display_id);

    let encoder_config = EncoderConfig {
        width: geometry.pixel_width,
        height: geometry.pixel_height,
        fps: params.fps,
        bitrate_kbps: params.bitrate_kbps,
        max_bitrate_kbps: params.max_bitrate_kbps,
        codec: VideoCodec::H264,
        allow_software_fallback: params.allow_software_fallback,
    };

    let encoder = match create_platform_encoder_with_fallback(encoder_config) {
        Ok(enc) => enc,
        Err(err) => {
            warn!(error = %err, "failed to initialize video encoder for session");
            let mut socket = socket;
            let _ = socket.close().await;
            return;
        }
    };

    struct SessionInputGuard(Arc<dyn InputInjector>);
    impl Drop for SessionInputGuard {
        fn drop(&mut self) {
            self.0.on_session_end();
        }
    }
    input.on_session_start();
    let _input_session_guard = SessionInputGuard(Arc::clone(&input));

    let initial_info = build_stream_info(
        encoder.codec(),
        geometry,
        params.fps,
        params.bitrate_kbps,
        params.max_bitrate_kbps,
        encoder.codec_string(),
    );
    let initial_displays = build_display_list(capture.as_ref(), geometry.display_id);

    let (video_tx, video_rx) = mpsc::channel::<QueuedVideoFrame>(VIDEO_QUEUE_CAPACITY);
    let (audio_tx, audio_rx) = mpsc::channel::<AudioFramePacket>(AUDIO_QUEUE_CAPACITY);
    let (control_tx, control_rx) = mpsc::channel::<WireMessage>(CONTROL_QUEUE_CAPACITY);
    let (ws_pong_tx, ws_pong_rx) = mpsc::channel::<Bytes>(8);
    let (cmd_tx, cmd_rx) = std::sync::mpsc::channel::<PipelineCommand>();

    let stop_flag = Arc::new(AtomicBool::new(false));
    let stream_generation = Arc::new(AtomicU64::new(1));
    let ack_tracker = Arc::new(Mutex::new(RttAckTracker::new()));

    send_control(
        &control_tx,
        WireMessage::DisplayList(initial_displays),
        "display_list",
    );
    send_control(
        &control_tx,
        WireMessage::StreamInfo(initial_info),
        "stream_info",
    );

    let (pipeline_failed_tx, mut pipeline_failed_rx) = watch::channel(None::<String>);
    let pipeline_stop = Arc::clone(&stop_flag);
    let pipeline_generation = Arc::clone(&stream_generation);
    let pipeline_ack_tracker = Arc::clone(&ack_tracker);
    let pipeline_control_tx = control_tx.clone();
    let pipeline_input = Arc::clone(&input);
    let pipeline_handle = std::thread::Builder::new()
        .name("mirror-pipeline".to_owned())
        .spawn(move || {
            run_capture_encode_loop(
                capture,
                encoder,
                pipeline_input,
                geometry,
                params,
                video_tx,
                audio_tx,
                pipeline_control_tx,
                cmd_rx,
                pipeline_stop,
                pipeline_failed_tx,
                pipeline_generation,
                pipeline_ack_tracker,
            );
        })
        .expect("failed to spawn capture/encode thread");

    let (ws_sink, mut ws_stream) = socket.split();
    let (writer_cancel_tx, writer_cancel_rx) = watch::channel(None::<WriterShutdown>);
    let (writer_done_tx, mut writer_done_rx) = watch::channel(None::<(&'static str, Option<String>)>);

    let writer_generation = Arc::clone(&stream_generation);
    let mut writer_handle = tokio::spawn(run_ws_writer(
        ws_sink,
        control_rx,
        audio_rx,
        video_rx,
        ws_pong_rx,
        writer_cancel_rx,
        writer_done_tx,
        writer_generation,
    ));

    let mut heartbeat = HeartbeatTracker::new(HEARTBEAT_TIMEOUT);
    let mut clipboard_sync = ClipboardSyncState::new(clipboard, clipboard_images);

    let mut ping_interval = tokio::time::interval(HEARTBEAT_INTERVAL);
    ping_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ping_interval.tick().await;

    let mut clipboard_interval = tokio::time::interval(CLIPBOARD_POLL_INTERVAL);
    clipboard_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    clipboard_interval.tick().await;
    let mut clipboard_poll_task: Option<tokio::task::JoinHandle<Option<ClipboardPollOutcome>>> =
        None;

    info!(
        display_id = geometry.display_id,
        width = geometry.pixel_width,
        height = geometry.pixel_height,
        fps = params.fps,
        "WSS streaming session active"
    );

    let mut exit_detail: Option<String> = None;
    let mut close_shutdown: Option<WriterShutdown> = None;
    let reader_exit_reason = loop {
        tokio::select! {
            biased;

            _ = cancel_rx.changed() => {
                if *cancel_rx.borrow() {
                    info!("WSS session cancelled (preempted or shutting down)");
                    break "cancelled";
                }
            }

            _ = pipeline_failed_rx.changed() => {
                if let Some(reason) = pipeline_failed_rx.borrow().clone() {
                    let close_reason = crate::protocol::truncate_utf8_at_char_boundary(&reason, MAX_WS_CLOSE_REASON_BYTES).to_owned();
                    warn!(reason = %close_reason, "WSS reader exiting because capture/encode pipeline failed");
                    exit_detail = Some(close_reason.clone());
                    close_shutdown = Some(WriterShutdown {
                        code: 1011,
                        reason: Some(close_reason),
                    });
                    break "pipeline_failed";
                }
            }

            _ = writer_done_rx.changed() => {
                if let Some((reason, detail)) = writer_done_rx.borrow().clone() {
                    info!(
                        writer_exit = reason,
                        error = detail.as_deref().unwrap_or(""),
                        "WSS reader exiting because writer task stopped"
                    );
                    exit_detail = detail;
                    break "writer_stopped";
                }
            }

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
                match poll_res {
                    Ok(Some(outcome)) => {
                        match clipboard_sync.apply_poll_outcome(outcome) {
                            Some(HostClipboardUpdate::Text(text)) => {
                                send_control(&control_tx, WireMessage::ClipboardText(text), "clipboard_text");
                            }
                            Some(HostClipboardUpdate::ImageReady { image_id, byte_len }) => {
                                send_control(
                                    &control_tx,
                                    WireMessage::ClipboardImageReady { image_id, byte_len },
                                    "clipboard_image_ready",
                                );
                            }
                            None => {}
                        }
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
                        );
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
                    Some(Ok(Message::Close(frame))) => {
                        info!(?frame, "WSS client sent close frame");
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
    };

    debug!(reason = reader_exit_reason, "WSS reader task exiting");

    let _ = writer_cancel_tx.send(Some(close_shutdown.unwrap_or(WriterShutdown {
        code: 1000,
        reason: None,
    })));
    let writer_finished = tokio::time::timeout(WRITER_SHUTDOWN_TIMEOUT, &mut writer_handle).await;
    if writer_finished.is_err() {
        warn!(
            timeout_ms = WRITER_SHUTDOWN_TIMEOUT.as_millis() as u64,
            "WSS writer did not exit before shutdown timeout; aborting task"
        );
        writer_handle.abort();
    }

    stop_flag.store(true, Ordering::SeqCst);
    let _ = input.inject(InputEvent::ReleaseAllModifiers);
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

#[allow(clippy::too_many_arguments)]
async fn run_ws_writer(
    mut ws_sink: futures_util::stream::SplitSink<WebSocket, Message>,
    mut control_rx: mpsc::Receiver<WireMessage>,
    mut audio_rx: mpsc::Receiver<AudioFramePacket>,
    mut video_rx: mpsc::Receiver<QueuedVideoFrame>,
    mut ws_pong_rx: mpsc::Receiver<Bytes>,
    mut cancel_rx: watch::Receiver<Option<WriterShutdown>>,
    done_tx: watch::Sender<Option<(&'static str, Option<String>)>>,
    current_generation: Arc<AtomicU64>,
) {
    let mut slow_send_log = ThrottledCounter::new(LOG_THROTTLE_INTERVAL);
    let mut stale_drop_log = ThrottledCounter::new(LOG_THROTTLE_INTERVAL);
    let mut budget = video_budget::VideoBudget::new();
    let mut pending_video: Option<QueuedVideoFrame> = None;
    let mut video_ready_at = Instant::now();

    let (exit_reason, exit_error) = loop {
        tokio::select! {
            biased;

            _ = cancel_rx.changed() => {
                let shutdown = cancel_rx.borrow().clone();
                if let Some(shutdown) = shutdown {
                    let close_msg = match shutdown.reason {
                        Some(reason) => Message::Close(Some(CloseFrame {
                            code: shutdown.code,
                            reason: crate::protocol::truncate_utf8_at_char_boundary(&reason, MAX_WS_CLOSE_REASON_BYTES).to_owned().into(),
                        })),
                        None => Message::Close(None),
                    };
                    let _ = tokio::time::timeout(
                        Duration::from_millis(500),
                        ws_sink.send(close_msg),
                    )
                    .await;
                    break ("cancelled", None);
                }
            }

            Some(pong_data) = ws_pong_rx.recv() => {
                if let Err(err) = send_ws_frame(&mut ws_sink, Message::Pong(pong_data), "ws_pong", &mut slow_send_log).await {
                    break ("send_error", Some(err));
                }
            }

            Some(ctrl_msg) = control_rx.recv() => {
                if let Err(err) = send_ws_frame(&mut ws_sink, Message::Binary(ctrl_msg.encode()), "control", &mut slow_send_log).await {
                    break ("send_error", Some(err));
                }
            }

            Some(audio_pkt) = audio_rx.recv() => {
                if let Err(err) = send_ws_frame(&mut ws_sink, Message::Binary(audio_pkt.encode()), "audio", &mut slow_send_log).await {
                    break ("send_error", Some(err));
                }
            }

            Some(queued) = video_rx.recv(), if pending_video.is_none() => {
                let active_gen = current_generation.load(Ordering::Acquire);
                if queued.is_stale(active_gen) {
                    if let Some(suppressed) = stale_drop_log.should_emit(Instant::now()) {
                        debug!(
                            frame_gen = queued.generation,
                            active_gen,
                            seq = queued.packet.seq,
                            suppressed,
                            "dropped stale video frame from previous stream generation"
                        );
                    }
                    continue;
                }
                let size = queued.packet.payload.len() + crate::protocol::VIDEO_FRAME_HEADER_LEN;
                let Some(ready) = budget.ready_at(size, Instant::now()) else {
                    warn!(size, seq = queued.packet.seq, "video message exceeds one-second payload budget; closing stream");
                    break ("video_frame_too_large", None);
                };
                video_ready_at = ready;
                pending_video = Some(queued);
            }

            _ = tokio::time::sleep_until(video_ready_at.into()), if pending_video.is_some() => {
                let queued = pending_video.take().expect("pending video");
                if queued.is_stale(current_generation.load(Ordering::Acquire)) {
                    continue;
                }
                let bytes = queued.packet.encode();
                budget.record(bytes.len(), Instant::now());
                if let Err(err) = send_ws_frame(&mut ws_sink, Message::Binary(bytes), "video", &mut slow_send_log).await {
                    break ("send_error", Some(err));
                }
            }

            else => {
                break ("channels_closed", None);
            }
        }
    };

    debug!(reason = exit_reason, error = exit_error.as_deref().unwrap_or(""), "WSS writer task exiting");
    let _ = done_tx.send(Some((exit_reason, exit_error)));
}

async fn send_ws_frame(
    ws_sink: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    msg: Message,
    kind: &'static str,
    slow_send_log: &mut ThrottledCounter,
) -> Result<(), String> {
    let started = Instant::now();
    let res = ws_sink.send(msg).await;
    let elapsed = started.elapsed();
    if elapsed >= SLOW_SEND_WARN_THRESHOLD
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

fn handle_client_binary(
    payload: Bytes,
    input: &Arc<dyn InputInjector>,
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

    match msg {
        WireMessage::InputEvent(event) => {
            if let Err(err) = input.inject(event) {
                debug!(error = %err, "input injection failed");
            }
        }
        WireMessage::DecodeAck(ack) => {
            if let Ok(mut guard) = ack_tracker.lock() {
                guard.record_ack(ack.seq, Instant::now());
            }
        }
        WireMessage::KeyFrameRequest => {
            let _ = cmd_tx.send(PipelineCommand::RequestKeyframe);
        }
        WireMessage::SetQualityPreset(preset) => {
            let _ = cmd_tx.send(PipelineCommand::SetQualityPreset(preset));
        }
        WireMessage::ClientCapabilities(caps) => {
            info!(?caps, "received client media capabilities");
            let _ = cmd_tx.send(PipelineCommand::UpdateCapabilities(caps));
        }
        WireMessage::SetResolutionScale(scale) => {
            info!(?scale, "updating resolution scale");
            let _ = cmd_tx.send(PipelineCommand::SetResolutionScale(scale));
        }
        WireMessage::SelectDisplay { display_id } => {
            info!(display_id, "switching active display");
            let _ = cmd_tx.send(PipelineCommand::SelectDisplay(display_id));
        }
        WireMessage::SetAudioEnabled(enabled) => {
            info!(enabled, "toggling system audio stream");
            let _ = cmd_tx.send(PipelineCommand::SetAudioEnabled(enabled));
        }
        WireMessage::ClipboardText(text) => {
            debug!(bytes = text.len(), "applying clipboard text from client");
            clipboard_sync.apply_from_client(text);
        }
        WireMessage::HeartbeatPing { timestamp_ms } => {
            send_control(
                control_tx,
                WireMessage::HeartbeatPong { timestamp_ms },
                "heartbeat_pong",
            );
        }
        WireMessage::HeartbeatPong { .. } => {}
        WireMessage::VideoFrame(_)
        | WireMessage::AudioFrame(_)
        | WireMessage::StreamInfo(_)
        | WireMessage::DisplayList(_)
        | WireMessage::ClipboardImageReady { .. } => {}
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

#[allow(clippy::too_many_arguments)]
fn run_capture_encode_loop(
    mut capture: Box<dyn CaptureSource>,
    mut encoder: Box<dyn VideoEncoder>,
    input: Arc<dyn InputInjector>,
    mut geometry: DisplayGeometry,
    params: SessionParams,
    video_tx: mpsc::Sender<QueuedVideoFrame>,
    audio_tx: mpsc::Sender<AudioFramePacket>,
    control_tx: mpsc::Sender<WireMessage>,
    cmd_rx: std::sync::mpsc::Receiver<PipelineCommand>,
    stop_flag: Arc<AtomicBool>,
    pipeline_failed_tx: watch::Sender<Option<String>>,
    stream_generation: Arc<AtomicU64>,
    ack_tracker: Arc<Mutex<RttAckTracker>>,
) {
    let mut congestion = DropUntilIdrController::new();
    let mut abr = AdaptiveBitrateController::new(params.bitrate_kbps, params.max_bitrate_kbps);
    let mut idr_limiter = IdrRecoveryLimiter::default();
    let mut idr_pending = false;

    let mut next_seq: u32 = 1;
    let mut next_audio_seq: u32 = 1;
    let mut active_generation: u64 = stream_generation.load(Ordering::Acquire);
    let mut announced_codec = encoder.codec_string();
    let mut desired_codec = encoder.codec();
    let mut resolution_scale = ResolutionScale::Native100;
    let mut active_preset: Option<QualityPreset> = None;
    let mut selected_display_id = geometry.display_id;
    let mut audio_enabled = false;
    let mut audio_encoder: Option<Box<dyn AudioEncoder>> = None;
    let mut client_supports_opus = true;
    let mut last_captured: Option<crate::capture::CapturedFrame> = None;

    let poll_timeout = Duration::from_millis(50);

    while !stop_flag.load(Ordering::Relaxed) {
        let prev_scale = resolution_scale;
        let prev_display_id = geometry.display_id;
        let prev_audio_enabled = audio_enabled;
        let mut prev_audio_encoder: Option<Box<dyn AudioEncoder>> = None;
        let mut audio_encoder_changed = false;
        let prev_codec = encoder.codec();
        let mut needs_capture_reconfigure = false;
        let mut needs_video_encoder_reconfigure = false;
        let mut display_changed = false;

        while let Ok(cmd) = cmd_rx.try_recv() {
            match cmd {
                PipelineCommand::RequestKeyframe => {
                    let now = Instant::now();
                    if idr_limiter.allow_auto_idr(now) {
                        encoder.request_keyframe();
                    }
                }
                PipelineCommand::SetQualityPreset(preset) => {
                    active_preset = Some(preset);
                    let codec = encoder.codec();
                    let (avg_kbps, max_kbps) = preset.bitrates_for_codec(codec);
                    info!(?preset, ?codec, avg_kbps, max_kbps, "updating stream quality preset");
                    let (cur_avg, cur_max) = abr.set_target(avg_kbps, max_kbps);
                    if let Err(err) = encoder.update_bitrate(cur_avg, cur_max) {
                        warn!(error = %err, "failed to update encoder bitrate");
                    } else {
                        idr_limiter.record_forced_idr(Instant::now());
                        encoder.request_keyframe();
                        send_control(
                            &control_tx,
                            WireMessage::StreamInfo(build_stream_info(
                                encoder.codec(),
                                geometry,
                                params.fps,
                                cur_avg,
                                cur_max,
                                encoder.codec_string(),
                            )),
                            "stream_info",
                        );
                    }
                }
                PipelineCommand::UpdateCapabilities(caps) => {
                    client_supports_opus = caps.opus_audio;
                    let negotiated = caps.negotiate_video_codec();
                    if negotiated != desired_codec || negotiated != encoder.codec() {
                        desired_codec = negotiated;
                        if let Some(preset) = active_preset {
                            let (avg_kbps, max_kbps) = preset.bitrates_for_codec(desired_codec);
                            abr.set_target(avg_kbps, max_kbps);
                        }
                        needs_capture_reconfigure = true;
                        needs_video_encoder_reconfigure = true;
                    }
                    if audio_enabled && !client_supports_opus {
                        info!("client does not support Opus; disabling audio without resetting video encoder");
                        audio_enabled = false;
                        let old = audio_encoder.take();
                        if !audio_encoder_changed {
                            prev_audio_encoder = old;
                            audio_encoder_changed = true;
                        }
                        needs_capture_reconfigure = true;
                    }
                }
                PipelineCommand::SetResolutionScale(scale) => {
                    if scale != resolution_scale {
                        resolution_scale = scale;
                        needs_capture_reconfigure = true;
                        needs_video_encoder_reconfigure = true;
                    }
                }
                PipelineCommand::SelectDisplay(display_id) => {
                    if display_id != selected_display_id {
                        selected_display_id = display_id;
                        display_changed = true;
                        needs_capture_reconfigure = true;
                        needs_video_encoder_reconfigure = true;
                    }
                }
                PipelineCommand::SetAudioEnabled(enabled) => {
                    let next_enabled = enabled && client_supports_opus;
                    if next_enabled != audio_enabled {
                        audio_enabled = next_enabled;
                        if audio_enabled {
                            match create_platform_opus_encoder() {
                                Ok(enc) => {
                                    let old = audio_encoder.replace(enc);
                                    if !audio_encoder_changed {
                                        prev_audio_encoder = old;
                                        audio_encoder_changed = true;
                                    }
                                }
                                Err(err) => {
                                    warn!(error = %err, "failed to initialize Opus encoder");
                                    audio_enabled = false;
                                    let old = audio_encoder.take();
                                    if !audio_encoder_changed {
                                        prev_audio_encoder = old;
                                        audio_encoder_changed = true;
                                    }
                                }
                            }
                        } else {
                            let old = audio_encoder.take();
                            if !audio_encoder_changed {
                                prev_audio_encoder = old;
                                audio_encoder_changed = true;
                            }
                        }
                        needs_capture_reconfigure = true;
                        info!(
                            audio_enabled,
                            "audio toggle requested capture-only reconfigure; preserving video encoder and ABR"
                        );
                    } else {
                        debug!(
                            requested = enabled,
                            client_supports_opus,
                            audio_enabled,
                            "skipping audio reconfigure because effective state is unchanged"
                        );
                    }
                }
            }
        }

        if needs_capture_reconfigure {
            let prev_geometry = geometry;
            let prev_reconf = CaptureReconfigure {
                display_id: Some(prev_display_id),
                scale: prev_scale,
                high_chroma_10bit: prev_codec == VideoCodec::Hevc422,
                capture_audio: prev_audio_enabled,
            };
            let reconf = CaptureReconfigure {
                display_id: Some(selected_display_id),
                scale: resolution_scale,
                high_chroma_10bit: desired_codec == VideoCodec::Hevc422,
                capture_audio: audio_enabled,
            };
            match capture.reconfigure(reconf) {
                Ok(next_geom) => {
                    geometry = next_geom;
                    selected_display_id = geometry.display_id;
                    input.set_display(geometry.display_id);
                }
                Err(err) => {
                    warn!(
                        error = %err,
                        display_id = selected_display_id,
                        scale = ?resolution_scale,
                        desired_codec = ?desired_codec,
                        audio_enabled,
                        "capture reconfigure failed; skipping encoder rebuild and keeping current StreamInfo"
                    );
                    desired_codec = prev_codec;
                    selected_display_id = prev_geometry.display_id;
                    resolution_scale = prev_scale;
                    audio_enabled = prev_audio_enabled;
                    if audio_encoder_changed {
                        audio_encoder = prev_audio_encoder.take();
                    }
                    continue;
                }
            }

            if !needs_video_encoder_reconfigure {
                info!(
                    audio_enabled,
                    display_id = geometry.display_id,
                    "reconfigured capture audio state without rebuilding video encoder or resetting ABR"
                );
                continue;
            }

            // Read preset target bitrates for the new encoder so a previous codec's congestion
            // dip never makes the new stream blurry, while deferring abr.reset_to_target() until
            // the encoder rebuild actually succeeds.
            let (cur_avg, cur_max) = abr.target_bitrates();
            let enc_cfg = EncoderConfig {
                width: geometry.pixel_width,
                height: geometry.pixel_height,
                fps: params.fps,
                bitrate_kbps: cur_avg,
                max_bitrate_kbps: cur_max,
                codec: desired_codec,
                allow_software_fallback: params.allow_software_fallback,
            };

            match create_platform_encoder_with_fallback(enc_cfg) {
                Ok(mut next_encoder) => {
                    abr.reset_to_target();
                    let actual_codec = next_encoder.codec();
                    if desired_codec == VideoCodec::Hevc422 && actual_codec != VideoCodec::Hevc422 {
                        // Keep desired_codec aligned with the fallback encoder and drop 10-bit 4:2:2 capture.
                        desired_codec = actual_codec;
                        if let Some(preset) = active_preset {
                            let (avg_kbps, max_kbps) = preset.bitrates_for_codec(actual_codec);
                            let (next_avg, next_max) = abr.set_target(avg_kbps, max_kbps);
                            let _ = next_encoder.update_bitrate(next_avg, next_max);
                        }
                        match capture.reconfigure(CaptureReconfigure {
                            display_id: Some(selected_display_id),
                            scale: resolution_scale,
                            high_chroma_10bit: false,
                            capture_audio: audio_enabled,
                        }) {
                            Ok(fallback_geom) => {
                                geometry = fallback_geom;
                                selected_display_id = geometry.display_id;
                                input.set_display(geometry.display_id);
                            }
                            Err(err) => {
                                warn!(
                                    error = %err,
                                    "failed to disable 10-bit 4:2:2 capture after HEVC fallback"
                                );
                            }
                        }
                    }
                    encoder = next_encoder;
                    announced_codec = encoder.codec_string();
                    congestion.reset();
                    idr_pending = false;
                    last_captured = None;
                    if let Ok(mut guard) = ack_tracker.lock() {
                        guard.reset(next_seq);
                    }
                    idr_limiter.record_forced_idr(Instant::now());
                    info!(
                        codec = ?actual_codec,
                        codec_string = %announced_codec,
                        width = geometry.pixel_width,
                        height = geometry.pixel_height,
                        bitrate_kbps = cur_avg,
                        max_bitrate_kbps = cur_max,
                        display_id = geometry.display_id,
                        audio_enabled,
                        "reconfigured capture/encode pipeline"
                    );
                    active_generation = active_generation.saturating_add(1);
                    stream_generation.store(active_generation, Ordering::Release);
                    if display_changed {
                        send_control(
                            &control_tx,
                            WireMessage::DisplayList(build_display_list(
                                capture.as_ref(),
                                geometry.display_id,
                            )),
                            "display_list",
                        );
                    }
                    send_control(
                        &control_tx,
                        WireMessage::StreamInfo(build_stream_info(
                            actual_codec,
                            geometry,
                            params.fps,
                            cur_avg,
                            cur_max,
                            announced_codec.clone(),
                        )),
                        "stream_info",
                    );
                }
                Err(err) => {
                    warn!(
                        error = %err,
                        "failed to recreate video encoder after reconfigure; rolling back capture"
                    );
                    match capture.reconfigure(prev_reconf) {
                        Ok(restored_geom) => {
                            geometry = restored_geom;
                            selected_display_id = geometry.display_id;
                            resolution_scale = prev_scale;
                            desired_codec = prev_codec;
                            audio_enabled = prev_audio_enabled;
                            if audio_encoder_changed {
                                audio_encoder = prev_audio_encoder.take();
                            }
                            input.set_display(geometry.display_id);
                        }
                        Err(rollback_err) => {
                            let raw_reason = format!(
                                "encoder rebuild failed: {err}; rollback failed: {rollback_err}"
                            );
                            let reason = crate::protocol::truncate_utf8_at_char_boundary(
                                &raw_reason,
                                MAX_WS_CLOSE_REASON_BYTES,
                            )
                            .to_owned();
                            warn!(
                                encoder_error = %err,
                                rollback_error = %rollback_err,
                                "capture rollback failed after encoder rebuild error; stopping pipeline"
                            );
                            let _ = pipeline_failed_tx.send(Some(reason));
                            break;
                        }
                    }
                }
            }
        }

        // Drain and encode any captured system audio chunks before waiting on video.
        if audio_enabled
            && let Some(ref mut aenc) = audio_encoder
        {
            for pcm in capture.drain_audio() {
                match aenc.encode_interleaved_f32(&pcm.samples, pcm.timestamp_us) {
                    Ok(frames) => {
                        for frame in frames {
                            let seq = next_audio_seq;
                            next_audio_seq = next_audio_seq.wrapping_add(1).max(1);
                            let pkt = AudioFramePacket {
                                seq,
                                timestamp_us: frame.timestamp_us,
                                channels: frame.channels,
                                sample_rate_khz: frame.sample_rate_khz,
                                payload: frame.data,
                            };
                            let _ = audio_tx.try_send(pkt);
                        }
                    }
                    Err(err) => {
                        debug!(error = %err, "Opus audio encode error");
                    }
                }
            }
        }

        // Check whether a draining tunnel has cleared so we can request a single recovery IDR
        // BEFORE encoding the next captured frame.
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
                if idr_limiter.allow_auto_idr(now) {
                    encoder.request_keyframe();
                    idr_pending = false;
                }
            }
        }

        let mut captured = match capture.next_frame(poll_timeout) {
            Ok(Some(frame)) => {
                if congestion.is_draining() {
                    last_captured = Some(frame);
                    continue;
                }
                last_captured = Some(frame.clone());
                frame
            }
            Ok(None) => {
                // If we finished draining and are waiting for an IDR while the screen went still,
                // re-encode the latest captured frame once so the viewer snaps to the final state.
                if !congestion.is_draining()
                    && congestion.is_waiting_for_idr()
                    && let Some(mut stale) = last_captured.take()
                {
                    stale.still_refresh = true;
                    stale
                } else {
                    continue;
                }
            }
            Err(err) => {
                let raw_reason = format!("capture error: {err}");
                let reason = crate::protocol::truncate_utf8_at_char_boundary(
                    &raw_reason,
                    MAX_WS_CLOSE_REASON_BYTES,
                )
                .to_owned();
                warn!(error = %err, "capture source returned error; stopping pipeline");
                let _ = pipeline_failed_tx.send(Some(reason));
                break;
            }
        };

        // Avoid injecting an extra still-frame keyframe while the tunnel is already backed up.
        if captured.still_refresh && video_tx.capacity() == 0 {
            captured.still_refresh = false;
        }

        let encoded_frames = match encoder.encode(&captured) {
            Ok(frames) => frames,
            Err(err) => {
                warn!(error = %err, "video encoder returned error");
                continue;
            }
        };

        let current_codec = encoder.codec_string();
        if current_codec != announced_codec {
            announced_codec = current_codec.clone();
            let (cur_avg, cur_max) = abr.current_bitrates();
            send_control(
                &control_tx,
                WireMessage::StreamInfo(build_stream_info(
                    encoder.codec(),
                    geometry,
                    params.fps,
                    cur_avg,
                    cur_max,
                    current_codec,
                )),
                "stream_info",
            );
        }

        let now = Instant::now();
        for frame in encoded_frames {
            let queue_full = video_tx.capacity() == 0;
            let (inflight_congested, has_ack, diag) = ack_tracker
                .lock()
                .map(|t| {
                    (
                        t.is_congested(next_seq, params.fps, now, abr.current_bitrates().1),
                        t.has_ack(),
                        (t.diagnostic(next_seq, params.fps), t.pending_bytes(), t.oldest_pending_age(now)),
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
                    let pkt = VideoFramePacket {
                        seq,
                        timestamp_us: frame.timestamp_us,
                        keyframe: frame.keyframe,
                        codec_config: frame.codec_config,
                        payload: frame.data,
                    };
                    match video_tx.try_send(QueuedVideoFrame {
                        generation: active_generation,
                        packet: pkt,
                    }) {
                        Ok(()) => {
                            if let Ok(mut guard) = ack_tracker.lock() {
                                guard.record_sent(seq, now, encoded_bytes);
                            }
                            if !congested
                                && has_ack
                                && let Some((next_avg, next_max)) = abr.on_healthy_tick(now)
                                && encoder.update_bitrate(next_avg, next_max).is_ok()
                            {
                                info!(next_avg, next_max, "ABR recovered bitrate upward");
                                send_control(
                                    &control_tx,
                                    WireMessage::StreamInfo(build_stream_info(
                                        encoder.codec(),
                                        geometry,
                                        params.fps,
                                        next_avg,
                                        next_max,
                                        encoder.codec_string(),
                                    )),
                                    "stream_info",
                                );
                            }
                        }
                        Err(mpsc::error::TrySendError::Full(_)) => {
                            congestion.mark_dropped_frame();
                            apply_congestion_backoff(
                                now,
                                &mut abr,
                                encoder.as_mut(),
                                geometry,
                                params.fps,
                                &control_tx,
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
                    debug!("tunnel congestion detected; draining queue before recovery IDR");
                    if queue_full || has_ack {
                        apply_congestion_backoff(
                            now,
                            &mut abr,
                            encoder.as_mut(),
                            geometry,
                            params.fps,
                            &control_tx,
                            queue_full,
                            diag,
                        );
                    }
                }
                FrameDecision::DropWaitingForIdr => {
                    debug!("dropping P-frame while awaiting IDR");
                    if !congestion.is_draining() && idr_pending && idr_limiter.allow_auto_idr(now) {
                        encoder.request_keyframe();
                        idr_pending = false;
                    }
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn apply_congestion_backoff(
    now: Instant,
    abr: &mut AdaptiveBitrateController,
    encoder: &mut dyn VideoEncoder,
    geometry: DisplayGeometry,
    fps: u32,
    control_tx: &mpsc::Sender<WireMessage>,
    queue_full: bool,
    diag: ((u32, u32, u64, u64), usize, Duration),
) {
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
        send_control(
            control_tx,
            WireMessage::StreamInfo(build_stream_info(
                encoder.codec(),
                geometry,
                fps,
                next_avg,
                next_max,
                encoder.codec_string(),
            )),
            "stream_info",
        );
    }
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
            packet: pkt,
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
