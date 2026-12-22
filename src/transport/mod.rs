use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::ws::{Message, WebSocket};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use thiserror::Error;
use tokio::sync::{mpsc, watch};
use tracing::{debug, info, warn};

use crate::audio::{AudioEncoder, create_platform_opus_encoder};
use crate::capture::{CaptureReconfigure, CaptureSource, DisplayGeometry};
use crate::clipboard::ClipboardProvider;
use crate::config::ResolutionScale;
use crate::encode::{
    EncoderConfig, VideoCodec, VideoEncoder, create_platform_encoder_with_fallback,
};
use crate::input::{InputEvent, InputInjector};
use crate::protocol::{
    AudioFramePacket, ClientCapabilitiesPacket, DisplayListPacket, StreamInfoPacket,
    VideoFramePacket, WireMessage,
};

pub mod abr;

use abr::{AdaptiveBitrateController, IdrRecoveryLimiter, RttAckTracker};

pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(5);
pub const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(15);

/// Polling interval for host-to-client clipboard sync.
const CLIPBOARD_POLL_INTERVAL: Duration = Duration::from_millis(400);

/// Bounded video frame queue between the encoder thread and the WSS writer task.
const VIDEO_QUEUE_CAPACITY: usize = 4;

/// Bounded audio packet queue between the pipeline thread and the WSS writer task.
const AUDIO_QUEUE_CAPACITY: usize = 16;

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
    UpdateBitrate { avg_kbps: u32, max_kbps: u32 },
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

struct ClipboardSyncState {
    provider: Arc<dyn ClipboardProvider>,
    last_change_count: i64,
    last_synced_text: Option<String>,
}

impl ClipboardSyncState {
    fn new(provider: Arc<dyn ClipboardProvider>) -> Self {
        let initial_count = provider.change_count();
        let initial_text = provider.read_text();
        Self {
            provider,
            last_change_count: initial_count,
            last_synced_text: initial_text,
        }
    }

    fn poll_host_change(&mut self) -> Option<String> {
        let count = self.provider.change_count();
        if count == self.last_change_count {
            return None;
        }
        self.last_change_count = count;
        let text = self.provider.read_text()?;
        if self.last_synced_text.as_deref() == Some(text.as_str()) {
            return None;
        }
        self.last_synced_text = Some(text.clone());
        Some(text)
    }

    fn apply_from_client(&mut self, text: String) {
        if self.last_synced_text.as_deref() == Some(text.as_str()) {
            return;
        }
        if self.provider.write_text(&text) {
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

    let initial_info = build_stream_info(
        encoder.codec(),
        geometry,
        params.fps,
        params.bitrate_kbps,
        params.max_bitrate_kbps,
        encoder.codec_string(),
    );
    let initial_displays = build_display_list(capture.as_ref(), geometry.display_id);

    let (video_tx, mut video_rx) = mpsc::channel::<VideoFramePacket>(VIDEO_QUEUE_CAPACITY);
    let (audio_tx, mut audio_rx) = mpsc::channel::<AudioFramePacket>(AUDIO_QUEUE_CAPACITY);
    let (control_tx, mut control_rx) = mpsc::channel::<WireMessage>(64);
    let (cmd_tx, cmd_rx) = std::sync::mpsc::channel::<PipelineCommand>();

    let stop_flag = Arc::new(AtomicBool::new(false));
    let ack_tracker = Arc::new(Mutex::new(RttAckTracker::new()));

    let _ = control_tx.try_send(WireMessage::DisplayList(initial_displays));
    let _ = control_tx.try_send(WireMessage::StreamInfo(initial_info));

    let pipeline_stop = Arc::clone(&stop_flag);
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
                pipeline_ack_tracker,
            );
        })
        .expect("failed to spawn capture/encode thread");

    let (mut ws_sink, mut ws_stream) = socket.split();
    let mut heartbeat = HeartbeatTracker::new(HEARTBEAT_TIMEOUT);
    let mut clipboard_sync = ClipboardSyncState::new(clipboard);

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
        fps = params.fps,
        "WSS streaming session active"
    );

    loop {
        tokio::select! {
            biased;

            _ = cancel_rx.changed() => {
                if *cancel_rx.borrow() {
                    info!("WSS session cancelled (preempted or shutting down)");
                    let _ = ws_sink.send(Message::Close(None)).await;
                    break;
                }
            }

            Some(ctrl_msg) = control_rx.recv() => {
                if ws_sink.send(Message::Binary(ctrl_msg.encode())).await.is_err() {
                    break;
                }
            }

            _ = ping_interval.tick() => {
                let now = Instant::now();
                if heartbeat.is_expired(now) {
                    warn!("client heartbeat timeout exceeded; closing session");
                    let _ = ws_sink.send(Message::Close(None)).await;
                    break;
                }
                let ping = WireMessage::HeartbeatPing { timestamp_ms: unix_now_ms() };
                if ws_sink.send(Message::Binary(ping.encode())).await.is_err() {
                    break;
                }
            }

            _ = clipboard_interval.tick() => {
                if let Some(text) = clipboard_sync.poll_host_change() {
                    let msg = WireMessage::ClipboardText(text);
                    if ws_sink.send(Message::Binary(msg.encode())).await.is_err() {
                        break;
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
                        if ws_sink.send(Message::Pong(data)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => {
                        info!("WSS client disconnected");
                        break;
                    }
                    Some(Ok(Message::Text(_))) => {
                        heartbeat.record_activity(Instant::now());
                    }
                    Some(Err(err)) => {
                        debug!(error = %err, "WSS read error");
                        break;
                    }
                }
            }

            Some(audio_pkt) = audio_rx.recv() => {
                if ws_sink.send(Message::Binary(audio_pkt.encode())).await.is_err() {
                    break;
                }
            }

            Some(video_pkt) = video_rx.recv() => {
                if ws_sink.send(Message::Binary(video_pkt.encode())).await.is_err() {
                    break;
                }
            }
        }
    }

    stop_flag.store(true, Ordering::SeqCst);
    let _ = input.inject(InputEvent::ReleaseAllModifiers);
    let _ = tokio::task::spawn_blocking(move || {
        let _ = pipeline_handle.join();
    })
    .await;
    info!("WSS streaming session terminated cleanly");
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
            let (avg_kbps, max_kbps) = preset.bitrates_kbps();
            info!(?preset, avg_kbps, max_kbps, "updating stream quality preset");
            let _ = cmd_tx.send(PipelineCommand::UpdateBitrate { avg_kbps, max_kbps });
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
            let _ = control_tx.try_send(WireMessage::HeartbeatPong { timestamp_ms });
        }
        WireMessage::HeartbeatPong { .. } => {}
        WireMessage::VideoFrame(_)
        | WireMessage::AudioFrame(_)
        | WireMessage::StreamInfo(_)
        | WireMessage::DisplayList(_) => {}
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
    video_tx: mpsc::Sender<VideoFramePacket>,
    audio_tx: mpsc::Sender<AudioFramePacket>,
    control_tx: mpsc::Sender<WireMessage>,
    cmd_rx: std::sync::mpsc::Receiver<PipelineCommand>,
    stop_flag: Arc<AtomicBool>,
    ack_tracker: Arc<Mutex<RttAckTracker>>,
) {
    let mut congestion = DropUntilIdrController::new();
    let mut abr = AdaptiveBitrateController::new(params.bitrate_kbps, params.max_bitrate_kbps);
    let mut idr_limiter = IdrRecoveryLimiter::default();
    let mut idr_pending = false;

    let mut next_seq: u32 = 1;
    let mut next_audio_seq: u32 = 1;
    let mut announced_codec = encoder.codec_string();
    let mut desired_codec = encoder.codec();
    let mut resolution_scale = ResolutionScale::Native100;
    let mut selected_display_id = geometry.display_id;
    let mut audio_enabled = false;
    let mut audio_encoder: Option<Box<dyn AudioEncoder>> = None;
    let mut client_supports_opus = true;
    let mut last_captured: Option<crate::capture::CapturedFrame> = None;

    let poll_timeout = Duration::from_millis(50);

    while !stop_flag.load(Ordering::Relaxed) {
        let mut needs_pipeline_reconfigure = false;
        let mut display_changed = false;

        while let Ok(cmd) = cmd_rx.try_recv() {
            match cmd {
                PipelineCommand::RequestKeyframe => {
                    let now = Instant::now();
                    if idr_limiter.allow_auto_idr(now) {
                        encoder.request_keyframe();
                    }
                }
                PipelineCommand::UpdateBitrate { avg_kbps, max_kbps } => {
                    let (cur_avg, cur_max) = abr.set_target(avg_kbps, max_kbps);
                    if let Err(err) = encoder.update_bitrate(cur_avg, cur_max) {
                        warn!(error = %err, "failed to update encoder bitrate");
                    } else {
                        idr_limiter.record_forced_idr(Instant::now());
                        encoder.request_keyframe();
                        let _ = control_tx.try_send(WireMessage::StreamInfo(build_stream_info(
                            encoder.codec(),
                            geometry,
                            params.fps,
                            cur_avg,
                            cur_max,
                            encoder.codec_string(),
                        )));
                    }
                }
                PipelineCommand::UpdateCapabilities(caps) => {
                    client_supports_opus = caps.opus_audio;
                    let negotiated = caps.negotiate_video_codec();
                    if negotiated != desired_codec || negotiated != encoder.codec() {
                        desired_codec = negotiated;
                        needs_pipeline_reconfigure = true;
                    }
                    if audio_enabled && !client_supports_opus {
                        audio_enabled = false;
                        audio_encoder = None;
                        needs_pipeline_reconfigure = true;
                    }
                }
                PipelineCommand::SetResolutionScale(scale) => {
                    if scale != resolution_scale {
                        resolution_scale = scale;
                        needs_pipeline_reconfigure = true;
                    }
                }
                PipelineCommand::SelectDisplay(display_id) => {
                    if display_id != selected_display_id {
                        selected_display_id = display_id;
                        display_changed = true;
                        needs_pipeline_reconfigure = true;
                    }
                }
                PipelineCommand::SetAudioEnabled(enabled) => {
                    let next_enabled = enabled && client_supports_opus;
                    if next_enabled != audio_enabled {
                        audio_enabled = next_enabled;
                        if audio_enabled {
                            match create_platform_opus_encoder() {
                                Ok(enc) => audio_encoder = Some(enc),
                                Err(err) => {
                                    warn!(error = %err, "failed to initialize Opus encoder");
                                    audio_enabled = false;
                                    audio_encoder = None;
                                }
                            }
                        } else {
                            audio_encoder = None;
                        }
                        needs_pipeline_reconfigure = true;
                    }
                }
            }
        }

        if needs_pipeline_reconfigure {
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
                    warn!(error = %err, "capture reconfigure failed; keeping current stream");
                }
            }

            // Restore preset target bitrates when reconfiguring codec, scale, or display so a
            // previous codec's congestion dip never makes the new stream blurry.
            let (cur_avg, cur_max) = abr.reset_to_target();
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
                Ok(next_encoder) => {
                    let actual_codec = next_encoder.codec();
                    if desired_codec == VideoCodec::Hevc422 && actual_codec != VideoCodec::Hevc422 {
                        // Avoid keeping 10-bit 4:2:2 capture if VideoToolbox fell back to 8-bit 4:2:0.
                        let _ = capture.reconfigure(CaptureReconfigure {
                            display_id: Some(selected_display_id),
                            scale: resolution_scale,
                            high_chroma_10bit: false,
                            capture_audio: audio_enabled,
                        });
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
                    if display_changed {
                        let _ = control_tx.try_send(WireMessage::DisplayList(build_display_list(
                            capture.as_ref(),
                            geometry.display_id,
                        )));
                    }
                    let _ = control_tx.try_send(WireMessage::StreamInfo(build_stream_info(
                        actual_codec,
                        geometry,
                        params.fps,
                        cur_avg,
                        cur_max,
                        announced_codec.clone(),
                    )));
                }
                Err(err) => {
                    warn!(error = %err, "failed to recreate video encoder after reconfigure");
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
                    .map(|t| t.is_drained(next_seq))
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
                warn!(error = %err, "capture source returned error; stopping pipeline");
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
            let _ = control_tx.try_send(WireMessage::StreamInfo(build_stream_info(
                encoder.codec(),
                geometry,
                params.fps,
                cur_avg,
                cur_max,
                current_codec,
            )));
        }

        let now = Instant::now();
        for frame in encoded_frames {
            let queue_full = video_tx.capacity() == 0;
            let (inflight_congested, has_ack, diag) = ack_tracker
                .lock()
                .map(|t| {
                    (
                        t.is_congested(next_seq, params.fps),
                        t.has_ack(),
                        t.diagnostic(next_seq, params.fps),
                    )
                })
                .unwrap_or((false, false, (0, 0, 0, 0)));
            let congested = queue_full || inflight_congested;

            match congestion.evaluate_at(frame.keyframe, congested, now) {
                FrameDecision::Send => {
                    if frame.keyframe {
                        idr_pending = false;
                    }
                    let seq = next_seq;
                    next_seq = next_seq.wrapping_add(1).max(1);
                    let pkt = VideoFramePacket {
                        seq,
                        timestamp_us: frame.timestamp_us,
                        keyframe: frame.keyframe,
                        codec_config: frame.codec_config,
                        payload: frame.data,
                    };
                    match video_tx.try_send(pkt) {
                        Ok(()) => {
                            if let Ok(mut guard) = ack_tracker.lock() {
                                guard.record_sent(seq, now);
                            }
                            if !congested
                                && has_ack
                                && let Some((next_avg, next_max)) = abr.on_healthy_tick(now)
                                && encoder.update_bitrate(next_avg, next_max).is_ok()
                            {
                                info!(next_avg, next_max, "ABR recovered bitrate upward");
                                let _ = control_tx.try_send(WireMessage::StreamInfo(
                                    build_stream_info(
                                        encoder.codec(),
                                        geometry,
                                        params.fps,
                                        next_avg,
                                        next_max,
                                        encoder.codec_string(),
                                    ),
                                ));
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
    diag: (u32, u32, u64, u64),
) {
    if let Some((next_avg, next_max)) = abr.on_congestion(now)
        && encoder.update_bitrate(next_avg, next_max).is_ok()
    {
        let (inflight, max_inflight, baseline_ms, queueing_ms) = diag;
        info!(
            next_avg,
            next_max,
            queue_full,
            inflight,
            max_inflight,
            baseline_ms,
            queueing_ms,
            "ABR reduced bitrate under congestion"
        );
        let _ = control_tx.try_send(WireMessage::StreamInfo(build_stream_info(
            encoder.codec(),
            geometry,
            fps,
            next_avg,
            next_max,
            encoder.codec_string(),
        )));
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
}
