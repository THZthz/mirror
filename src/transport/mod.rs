use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::ws::{Message, WebSocket};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use thiserror::Error;
use tokio::sync::{mpsc, watch};
use tracing::{debug, info, warn};

use crate::capture::{CaptureSource, DisplayGeometry};
use crate::encode::{EncoderConfig, VideoCodec, VideoEncoder, create_platform_encoder};
use crate::input::{InputEvent, InputInjector};
use crate::protocol::{StreamInfoPacket, VideoFramePacket, WireMessage};

pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(5);
pub const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(15);

/// Bounded video frame queue between the encoder thread and the WSS writer task.
const VIDEO_QUEUE_CAPACITY: usize = 4;

/// Maximum unacknowledged in-flight frames before backpressure triggers drop-until-IDR.
const MAX_INFLIGHT_UNACKED_FRAMES: u32 = 8;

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
    fn send_message<'a>(&'a mut self, msg: WireMessage) -> TransportFuture<'a, Result<(), TransportError>>;

    fn recv_message<'a>(
        &'a mut self,
    ) -> TransportFuture<'a, Option<Result<WireMessage, TransportError>>>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameDecision {
    Send,
    DropAndRequestIdr,
    DropWaitingForIdr,
}

/// Drop-until-IDR state machine for TCP/WSS congestion control.
///
/// Once any P-frame is dropped due to send-queue backpressure, all subsequent P-frames
/// MUST be dropped until a freshly generated IDR keyframe arrives to prevent WebCodecs
/// reference-frame corruption.
#[derive(Debug, Default)]
pub struct DropUntilIdrController {
    waiting_for_idr: bool,
}

impl DropUntilIdrController {
    pub fn new() -> Self {
        Self {
            waiting_for_idr: false,
        }
    }

    pub fn is_waiting_for_idr(&self) -> bool {
        self.waiting_for_idr
    }

    pub fn evaluate(&mut self, is_keyframe: bool, congested: bool) -> FrameDecision {
        if is_keyframe {
            self.waiting_for_idr = false;
            return FrameDecision::Send;
        }

        if self.waiting_for_idr {
            return FrameDecision::DropWaitingForIdr;
        }

        if congested {
            self.waiting_for_idr = true;
            return FrameDecision::DropAndRequestIdr;
        }

        FrameDecision::Send
    }

    pub fn mark_dropped_frame(&mut self) {
        self.waiting_for_idr = true;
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
}

#[derive(Debug, Clone, Copy)]
pub struct SessionParams {
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub max_bitrate_kbps: u32,
    pub allow_software_fallback: bool,
}

/// Runs a complete live streaming session over an upgraded Axum WebSocket.
///
/// Owns capture, encoding, drop-until-IDR backpressure, decode-ACK tracking, heartbeats,
/// input injection, and guaranteed modifier release on exit or preemption.
pub async fn run_wss_session(
    socket: WebSocket,
    capture: Box<dyn CaptureSource>,
    input: Arc<dyn InputInjector>,
    params: SessionParams,
    mut cancel_rx: watch::Receiver<bool>,
) {
    let geometry = capture.geometry();
    let encoder_config = EncoderConfig {
        width: geometry.pixel_width,
        height: geometry.pixel_height,
        fps: params.fps,
        bitrate_kbps: params.bitrate_kbps,
        max_bitrate_kbps: params.max_bitrate_kbps,
        codec: VideoCodec::H264,
        allow_software_fallback: params.allow_software_fallback,
    };

    let encoder = match create_platform_encoder(encoder_config) {
        Ok(enc) => enc,
        Err(err) => {
            warn!(error = %err, "failed to initialize video encoder for session");
            let mut socket = socket;
            let _ = socket.close().await;
            return;
        }
    };

    let initial_info = StreamInfoPacket {
        codec: VideoCodec::H264,
        scale_factor: geometry.scale_factor.min(u8::MAX as u32) as u8,
        width: geometry.pixel_width,
        height: geometry.pixel_height,
        fps: params.fps,
        bitrate_kbps: params.bitrate_kbps,
        max_bitrate_kbps: params.max_bitrate_kbps,
        codec_string: encoder.codec_string(),
    };

    let (video_tx, mut video_rx) = mpsc::channel::<VideoFramePacket>(VIDEO_QUEUE_CAPACITY);
    let (control_tx, mut control_rx) = mpsc::channel::<WireMessage>(32);
    let (cmd_tx, cmd_rx) = std::sync::mpsc::channel::<PipelineCommand>();

    let stop_flag = Arc::new(AtomicBool::new(false));
    let last_acked_seq = Arc::new(AtomicU32::new(0));
    let has_ack = Arc::new(AtomicBool::new(false));

    let _ = control_tx.try_send(WireMessage::StreamInfo(initial_info));

    let pipeline_stop = Arc::clone(&stop_flag);
    let pipeline_acked = Arc::clone(&last_acked_seq);
    let pipeline_has_ack = Arc::clone(&has_ack);
    let pipeline_control_tx = control_tx.clone();
    let pipeline_handle = std::thread::Builder::new()
        .name("mirror-pipeline".to_owned())
        .spawn(move || {
            run_capture_encode_loop(
                capture,
                encoder,
                geometry,
                params,
                video_tx,
                pipeline_control_tx,
                cmd_rx,
                pipeline_stop,
                pipeline_acked,
                pipeline_has_ack,
            );
        })
        .expect("failed to spawn capture/encode thread");

    let (mut ws_sink, mut ws_stream) = socket.split();
    let mut heartbeat = HeartbeatTracker::new(HEARTBEAT_TIMEOUT);
    let mut ping_interval = tokio::time::interval(HEARTBEAT_INTERVAL);
    ping_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Skip immediate initial tick so the first ping fires after HEARTBEAT_INTERVAL.
    ping_interval.tick().await;

    info!(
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

            incoming = ws_stream.next() => {
                match incoming {
                    Some(Ok(Message::Binary(payload))) => {
                        heartbeat.record_activity(Instant::now());
                        handle_client_binary(
                            payload,
                            &input,
                            &cmd_tx,
                            &control_tx,
                            &last_acked_seq,
                            &has_ack,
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
    cmd_tx: &std::sync::mpsc::Sender<PipelineCommand>,
    control_tx: &mpsc::Sender<WireMessage>,
    last_acked_seq: &AtomicU32,
    has_ack: &AtomicBool,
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
            last_acked_seq.store(ack.seq, Ordering::Relaxed);
            has_ack.store(true, Ordering::Relaxed);
        }
        WireMessage::KeyFrameRequest => {
            let _ = cmd_tx.send(PipelineCommand::RequestKeyframe);
        }
        WireMessage::SetQualityPreset(preset) => {
            let (avg_kbps, max_kbps) = preset.bitrates_kbps();
            info!(?preset, avg_kbps, max_kbps, "updating stream quality preset");
            let _ = cmd_tx.send(PipelineCommand::UpdateBitrate { avg_kbps, max_kbps });
        }
        WireMessage::HeartbeatPing { timestamp_ms } => {
            let _ = control_tx.try_send(WireMessage::HeartbeatPong { timestamp_ms });
        }
        WireMessage::HeartbeatPong { .. } => {}
        WireMessage::VideoFrame(_) | WireMessage::StreamInfo(_) => {}
    }
}

#[allow(clippy::too_many_arguments)]
fn run_capture_encode_loop(
    mut capture: Box<dyn CaptureSource>,
    mut encoder: Box<dyn VideoEncoder>,
    geometry: DisplayGeometry,
    mut params: SessionParams,
    video_tx: mpsc::Sender<VideoFramePacket>,
    control_tx: mpsc::Sender<WireMessage>,
    cmd_rx: std::sync::mpsc::Receiver<PipelineCommand>,
    stop_flag: Arc<AtomicBool>,
    last_acked_seq: Arc<AtomicU32>,
    has_ack: Arc<AtomicBool>,
) {
    let mut congestion = DropUntilIdrController::new();
    let mut next_seq: u32 = 1;
    let mut announced_codec = encoder.codec_string();
    let poll_timeout = Duration::from_millis(50);

    while !stop_flag.load(Ordering::Relaxed) {
        while let Ok(cmd) = cmd_rx.try_recv() {
            match cmd {
                PipelineCommand::RequestKeyframe => encoder.request_keyframe(),
                PipelineCommand::UpdateBitrate { avg_kbps, max_kbps } => {
                    if let Err(err) = encoder.update_bitrate(avg_kbps, max_kbps) {
                        warn!(error = %err, "failed to update encoder bitrate");
                    } else {
                        params.bitrate_kbps = avg_kbps;
                        params.max_bitrate_kbps = max_kbps;
                        encoder.request_keyframe();
                        let _ = control_tx.try_send(WireMessage::StreamInfo(StreamInfoPacket {
                            codec: VideoCodec::H264,
                            scale_factor: geometry.scale_factor.min(u8::MAX as u32) as u8,
                            width: geometry.pixel_width,
                            height: geometry.pixel_height,
                            fps: params.fps,
                            bitrate_kbps: avg_kbps,
                            max_bitrate_kbps: max_kbps,
                            codec_string: encoder.codec_string(),
                        }));
                    }
                }
            }
        }

        let captured = match capture.next_frame(poll_timeout) {
            Ok(Some(frame)) => frame,
            Ok(None) => continue,
            Err(err) => {
                warn!(error = %err, "capture source returned error; stopping pipeline");
                break;
            }
        };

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
            let _ = control_tx.try_send(WireMessage::StreamInfo(StreamInfoPacket {
                codec: VideoCodec::H264,
                scale_factor: geometry.scale_factor.min(u8::MAX as u32) as u8,
                width: geometry.pixel_width,
                height: geometry.pixel_height,
                fps: params.fps,
                bitrate_kbps: params.bitrate_kbps,
                max_bitrate_kbps: params.max_bitrate_kbps,
                codec_string: current_codec,
            }));
        }

        for frame in encoded_frames {
            let queue_full = video_tx.capacity() == 0;
            let inflight_lag = if has_ack.load(Ordering::Relaxed) {
                next_seq.saturating_sub(last_acked_seq.load(Ordering::Relaxed))
                    > MAX_INFLIGHT_UNACKED_FRAMES
            } else {
                false
            };
            let congested = queue_full || inflight_lag;

            match congestion.evaluate(frame.keyframe, congested) {
                FrameDecision::Send => {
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
                        Ok(()) => {}
                        Err(mpsc::error::TrySendError::Full(_)) => {
                            congestion.mark_dropped_frame();
                            encoder.request_keyframe();
                        }
                        Err(mpsc::error::TrySendError::Closed(_)) => {
                            return;
                        }
                    }
                }
                FrameDecision::DropAndRequestIdr => {
                    debug!("dropping P-frame under backpressure and requesting IDR");
                    encoder.request_keyframe();
                }
                FrameDecision::DropWaitingForIdr => {
                    debug!("dropping P-frame while awaiting IDR");
                }
            }
        }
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
        let mut ctrl = DropUntilIdrController::new();
        assert_eq!(ctrl.evaluate(true, false), FrameDecision::Send);
        assert_eq!(ctrl.evaluate(false, false), FrameDecision::Send);

        // Congestion triggers first drop and IDR request.
        assert_eq!(ctrl.evaluate(false, true), FrameDecision::DropAndRequestIdr);
        assert!(ctrl.is_waiting_for_idr());

        // Even if congestion clears, subsequent P-frames must still be dropped.
        assert_eq!(
            ctrl.evaluate(false, false),
            FrameDecision::DropWaitingForIdr
        );

        // Next IDR resets the state machine.
        assert_eq!(ctrl.evaluate(true, false), FrameDecision::Send);
        assert!(!ctrl.is_waiting_for_idr());
        assert_eq!(ctrl.evaluate(false, false), FrameDecision::Send);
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
