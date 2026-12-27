use bytes::{Buf, BufMut, Bytes, BytesMut};
use thiserror::Error;

use crate::capture::DisplayInfo;
use crate::config::{ConnectionProfile, QualityPreset, ResolutionScale};
use crate::cursor::{CursorKind, MAX_CURSOR_BYTES, valid_cursor_png};
use crate::encode::{CodecPreference, EncodedFrame, VideoCodec};
use crate::input::InputEvent;

pub const PROTOCOL_VERSION: u8 = 1;

/// Common binary message header: version (1) + msg_type (1) + flags/arg (1) + reserved (1).
pub const COMMON_HEADER_LEN: usize = 4;

/// Fixed header size for binary video frames:
/// version (1) + msg_type (1) + flags (1) + reserved (1) + seq (4) + timestamp_us (8) = 16 bytes
pub const VIDEO_FRAME_HEADER_LEN: usize = 16;

/// Fixed length for DecodeAck packets: common header (4) + seq (4) + timestamp_us (8) = 16 bytes.
pub const DECODE_ACK_LEN: usize = 16;

/// Heartbeats carry the common header and an opaque 64-bit timestamp echoed by the peer.
pub const HEARTBEAT_LEN: usize = 12;

/// Fixed length for SelectDisplay packets: common header (4) + display_id (4) = 8 bytes.
pub const SELECT_DISPLAY_LEN: usize = 8;

/// Fixed header size for StreamInfo packets before the UTF-8 codec string:
/// common header (4) + width (4) + height (4) + fps (4) + bitrate_kbps (4) + max_bitrate_kbps (4) = 24 bytes.
pub const STREAM_INFO_HEADER_LEN: usize = 24;

/// Profile and FPS followed by four big-endian u32 values and a short ASCII pixel format.
pub const PIPELINE_METRICS_HEADER_LEN: usize = 24;
const MAX_PIXEL_FORMAT_LEN: usize = 16;

/// Upper bound on clipboard text payload size (1 MiB) to guard session memory.
pub const MAX_CLIPBOARD_BYTES: usize = 1024 * 1024;

/// Fixed packet length for ClipboardImageReady notifications: common header (4) + image_id (8) + byte_len (4) = 16 bytes.
pub const CLIPBOARD_IMAGE_READY_LEN: usize = 16;

pub const CURSOR_SHAPE_HEADER_LEN: usize = COMMON_HEADER_LEN + 8 + 4 * 2;
pub const CURSOR_STATE_LEN: usize = COMMON_HEADER_LEN + 8;
pub const VIDEO_TOKEN_LEN: usize = 16;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum CursorMode {
    #[default]
    Embedded = 0,
    Local = 1,
}

pub const FLAG_KEYFRAME: u8 = 0x01;
pub const FLAG_CODEC_CONFIG: u8 = 0x02;

pub const CAP_FLAG_HEVC_420: u8 = 0x01;
pub const CAP_FLAG_HEVC_422: u8 = 0x02;
// Protocol v1 permanently reserves 0x04. It conveys no video capability.
pub const CAP_FLAG_HEVC_444_10: u8 = 0x08;
pub const CAP_FLAG_HEVC_MAIN10: u8 = 0x10;
pub const CAP_FLAG_HEVC_444_8: u8 = 0x20;
pub const ACK_FLAG_CLIENT_PRESSURE: u8 = 0x01;

const INPUT_SUBTYPE_MOUSE_MOVE: u8 = 0x01;
const INPUT_SUBTYPE_MOUSE_BUTTON: u8 = 0x02;
const INPUT_SUBTYPE_MOUSE_WHEEL: u8 = 0x03;
const INPUT_SUBTYPE_KEY: u8 = 0x04;
const INPUT_SUBTYPE_UNICODE_TEXT: u8 = 0x05;
const INPUT_SUBTYPE_RELEASE_ALL_MODIFIERS: u8 = 0x06;

const INPUT_FLAG_PRESSED: u8 = 0x01;

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MessageType {
    VideoFrame = 0x01,
    DecodeAck = 0x02,
    KeyFrameRequest = 0x03,
    StreamInfo = 0x04,
    SetQualityPreset = 0x05,
    ClientCapabilities = 0x06,
    SetResolutionScale = 0x07,
    DisplayList = 0x08,
    SelectDisplay = 0x09,
    ClipboardText = 0x0C,
    ClipboardImageReady = 0x0D,
    InputEvent = 0x10,
    SetConnectionProfile = 0x11,
    SetTargetFps = 0x12,
    PipelineMetrics = 0x13,
    SetCursorMode = 0x14,
    CursorShape = 0x15,
    CursorState = 0x16,
    VideoChannelOffer = 0x17,
    AttachVideoChannel = 0x18,
    VideoChannelAttached = 0x19,
    HeartbeatPing = 0x20,
    HeartbeatPong = 0x21,
}

impl TryFrom<u8> for MessageType {
    type Error = ProtocolError;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            0x01 => Ok(Self::VideoFrame),
            0x02 => Ok(Self::DecodeAck),
            0x03 => Ok(Self::KeyFrameRequest),
            0x04 => Ok(Self::StreamInfo),
            0x05 => Ok(Self::SetQualityPreset),
            0x06 => Ok(Self::ClientCapabilities),
            0x07 => Ok(Self::SetResolutionScale),
            0x08 => Ok(Self::DisplayList),
            0x09 => Ok(Self::SelectDisplay),
            0x0C => Ok(Self::ClipboardText),
            0x0D => Ok(Self::ClipboardImageReady),
            0x10 => Ok(Self::InputEvent),
            0x11 => Ok(Self::SetConnectionProfile),
            0x12 => Ok(Self::SetTargetFps),
            0x13 => Ok(Self::PipelineMetrics),
            0x14 => Ok(Self::SetCursorMode),
            0x15 => Ok(Self::CursorShape),
            0x16 => Ok(Self::CursorState),
            0x17 => Ok(Self::VideoChannelOffer),
            0x18 => Ok(Self::AttachVideoChannel),
            0x19 => Ok(Self::VideoChannelAttached),
            0x20 => Ok(Self::HeartbeatPing),
            0x21 => Ok(Self::HeartbeatPong),
            other => Err(ProtocolError::UnknownMessageType(other)),
        }
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ProtocolError {
    #[error("packet too short: expected at least {expected} bytes, got {actual}")]
    Truncated { expected: usize, actual: usize },
    #[error("unsupported protocol version: {0}")]
    UnsupportedVersion(u8),
    #[error("unknown message type: 0x{0:02x}")]
    UnknownMessageType(u8),
    #[error("unknown input subtype: 0x{0:02x}")]
    UnknownInputSubtype(u8),
    #[error("invalid quality preset: {0}")]
    InvalidQualityPreset(u8),
    #[error("invalid connection profile: {0}")]
    InvalidConnectionProfile(u8),
    #[error("expected a short ASCII capture pixel format")]
    InvalidPixelFormat,
    #[error("invalid cursor mode, state or shape")]
    InvalidCursor,
    #[error("invalid video channel handshake")]
    InvalidVideoChannel,
    #[error("invalid resolution scale: {0}")]
    InvalidResolutionScale(u8),
    #[error("invalid codec identifier: {0}")]
    InvalidCodec(u8),
    #[error("invalid codec preference: {0}")]
    InvalidCodecPreference(u8),
    #[error("invalid UTF-8 payload")]
    InvalidUtf8,
    #[error("invalid JSON payload")]
    InvalidJson,
    #[error("payload exceeds maximum size: {actual} > {max}")]
    PayloadTooLarge { max: usize, actual: usize },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoFramePacket {
    pub seq: u32,
    pub timestamp_us: u64,
    pub keyframe: bool,
    pub codec_config: bool,
    pub payload: Bytes,
}

impl VideoFramePacket {
    pub fn encode(&self) -> Bytes {
        let mut buf = BytesMut::with_capacity(VIDEO_FRAME_HEADER_LEN + self.payload.len());
        Self::write_header(
            &mut buf,
            self.seq,
            self.timestamp_us,
            self.keyframe,
            self.codec_config,
        );
        buf.put_slice(&self.payload);
        buf.freeze()
    }

    /// Consume the encoder's allocation, filling its reserved header in place.
    pub fn encode_frame(seq: u32, frame: EncodedFrame) -> Bytes {
        let mut buf = frame.data.into_buffer();
        Self::write_header(
            &mut &mut buf[..VIDEO_FRAME_HEADER_LEN],
            seq,
            frame.timestamp_us,
            frame.keyframe,
            frame.codec_config,
        );
        buf.freeze()
    }

    fn write_header(
        buf: &mut impl BufMut,
        seq: u32,
        timestamp_us: u64,
        keyframe: bool,
        codec_config: bool,
    ) {
        let flags =
            (u8::from(keyframe) * FLAG_KEYFRAME) | (u8::from(codec_config) * FLAG_CODEC_CONFIG);
        buf.put_u8(PROTOCOL_VERSION);
        buf.put_u8(MessageType::VideoFrame as u8);
        buf.put_u8(flags);
        buf.put_u8(0);
        buf.put_u32(seq);
        buf.put_u64(timestamp_us);
    }

    pub fn decode(mut data: Bytes) -> Result<Self, ProtocolError> {
        if data.len() < VIDEO_FRAME_HEADER_LEN {
            return Err(ProtocolError::Truncated {
                expected: VIDEO_FRAME_HEADER_LEN,
                actual: data.len(),
            });
        }
        let version = data.get_u8();
        if version != PROTOCOL_VERSION {
            return Err(ProtocolError::UnsupportedVersion(version));
        }
        let msg_type = MessageType::try_from(data.get_u8())?;
        if msg_type != MessageType::VideoFrame {
            return Err(ProtocolError::UnknownMessageType(msg_type as u8));
        }
        let flags = data.get_u8();
        let _reserved = data.get_u8();
        let seq = data.get_u32();
        let timestamp_us = data.get_u64();

        Ok(Self {
            seq,
            timestamp_us,
            keyframe: (flags & FLAG_KEYFRAME) != 0,
            codec_config: (flags & FLAG_CODEC_CONFIG) != 0,
            payload: data,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodeAckPacket {
    pub client_pressure: bool,
    pub seq: u32,
    pub timestamp_us: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamInfoPacket {
    pub codec: VideoCodec,
    pub scale_factor: u8,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub max_bitrate_kbps: u32,
    pub codec_string: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PipelineMetricsPacket {
    pub profile: ConnectionProfile,
    pub target_fps: u16,
    pub avg_bitrate_kbps: u32,
    pub max_bitrate_kbps: u32,
    pub encode_us: u32,
    pub queue_us: u32,
    pub capture_pixel_format: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ClientCapabilitiesPacket {
    pub hevc_420: bool,
    pub hevc_422: bool,
    pub hevc_main10: bool,
    pub hevc_444_10: bool,
    pub hevc_444_8: bool,
    pub preferred_codec: CodecPreference,
}

impl ClientCapabilitiesPacket {
    /// Browser-supported profiles in preference order. Experimental 4:4:4 requires opt-in.
    pub fn video_codecs(self) -> impl Iterator<Item = VideoCodec> {
        use VideoCodec::*;
        let candidates: &[VideoCodec] = match self.preferred_codec {
            CodecPreference::Auto => &[Hevc422, HevcMain10, Hevc420, H264],
            CodecPreference::H264 => &[H264],
            CodecPreference::Hevc420 => &[Hevc420, H264],
            CodecPreference::Hevc422 => &[Hevc422, Hevc420, H264],
            CodecPreference::HevcMain10 => &[HevcMain10, Hevc420, H264],
            CodecPreference::Hevc444 => &[Hevc444, Hevc444EightBit, Hevc422, Hevc420, H264],
        };
        candidates.iter().copied().filter(move |codec| match codec {
            H264 => true,
            Hevc420 => self.hevc_420,
            Hevc422 => self.hevc_422,
            HevcMain10 => self.hevc_main10,
            Hevc444 => self.hevc_444_10,
            Hevc444EightBit => self.hevc_444_8,
        })
    }

    pub fn negotiate_video_codec(&self) -> VideoCodec {
        self.video_codecs().next().unwrap_or(VideoCodec::H264)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DisplayListPacket {
    pub active_index: u8,
    pub displays: Vec<DisplayInfo>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum WireMessage {
    VideoFrame(VideoFramePacket),
    DecodeAck(DecodeAckPacket),
    KeyFrameRequest,
    StreamInfo(StreamInfoPacket),
    VideoChannelOffer {
        token: [u8; VIDEO_TOKEN_LEN],
    },
    VideoChannelAttached,
    AttachVideoChannel {
        token: [u8; VIDEO_TOKEN_LEN],
    },
    SetQualityPreset(QualityPreset),
    SetConnectionProfile {
        profile: ConnectionProfile,
    },
    SetTargetFps {
        fps: u16,
    },
    PipelineMetrics(PipelineMetricsPacket),
    SetCursorMode {
        mode: CursorMode,
    },
    CursorShape {
        shape_id: u64,
        width: u16,
        height: u16,
        hotspot_x: u16,
        hotspot_y: u16,
        png_bytes: Bytes,
    },
    CursorState {
        visible: bool,
        css_kind: u8,
        shape_id: u64,
    },
    ClientCapabilities(ClientCapabilitiesPacket),
    SetResolutionScale(ResolutionScale),
    DisplayList(DisplayListPacket),
    SelectDisplay {
        display_id: u32,
    },
    ClipboardText(String),
    ClipboardImageReady {
        image_id: u64,
        byte_len: u32,
    },
    InputEvent(InputEvent),
    HeartbeatPing {
        timestamp_ms: u64,
    },
    HeartbeatPong {
        timestamp_ms: u64,
    },
}

/// Truncates `text` to at most `max_bytes` without splitting a multi-byte UTF-8 character.
pub fn truncate_utf8_at_char_boundary(text: &str, max_bytes: usize) -> &str {
    let mut end = max_bytes.min(text.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

impl WireMessage {
    pub fn encode(&self) -> Bytes {
        match self {
            Self::VideoFrame(pkt) => pkt.encode(),
            Self::VideoChannelAttached => Bytes::from_static(&[
                PROTOCOL_VERSION,
                MessageType::VideoChannelAttached as u8,
                0,
                0,
            ]),
            Self::VideoChannelOffer { token } | Self::AttachVideoChannel { token } => {
                let kind = if matches!(self, Self::VideoChannelOffer { .. }) {
                    MessageType::VideoChannelOffer
                } else {
                    MessageType::AttachVideoChannel
                };
                let mut buf = BytesMut::with_capacity(COMMON_HEADER_LEN + VIDEO_TOKEN_LEN);
                buf.extend_from_slice(&[PROTOCOL_VERSION, kind as u8, 0, 0]);
                buf.extend_from_slice(token);
                buf.freeze()
            }
            Self::DecodeAck(ack) => {
                let mut buf = BytesMut::with_capacity(DECODE_ACK_LEN);
                buf.put_u8(PROTOCOL_VERSION);
                buf.put_u8(MessageType::DecodeAck as u8);
                buf.put_u8(if ack.client_pressure {
                    ACK_FLAG_CLIENT_PRESSURE
                } else {
                    0
                });
                buf.put_u8(0);
                buf.put_u32(ack.seq);
                buf.put_u64(ack.timestamp_us);
                buf.freeze()
            }
            Self::KeyFrameRequest => {
                let mut buf = BytesMut::with_capacity(COMMON_HEADER_LEN);
                buf.put_u8(PROTOCOL_VERSION);
                buf.put_u8(MessageType::KeyFrameRequest as u8);
                buf.put_u8(0);
                buf.put_u8(0);
                buf.freeze()
            }
            Self::StreamInfo(info) => {
                let codec_bytes = info.codec_string.as_bytes();
                let mut buf = BytesMut::with_capacity(STREAM_INFO_HEADER_LEN + codec_bytes.len());
                buf.put_u8(PROTOCOL_VERSION);
                buf.put_u8(MessageType::StreamInfo as u8);
                buf.put_u8(info.codec.to_wire());
                buf.put_u8(info.scale_factor);
                buf.put_u32(info.width);
                buf.put_u32(info.height);
                buf.put_u32(info.fps);
                buf.put_u32(info.bitrate_kbps);
                buf.put_u32(info.max_bitrate_kbps);
                buf.put_slice(codec_bytes);
                buf.freeze()
            }
            Self::SetConnectionProfile { profile } => Bytes::copy_from_slice(&[
                PROTOCOL_VERSION,
                MessageType::SetConnectionProfile as u8,
                profile.to_wire(),
                0,
            ]),
            Self::SetTargetFps { fps } => {
                let [hi, lo] = fps.to_be_bytes();
                Bytes::copy_from_slice(&[PROTOCOL_VERSION, MessageType::SetTargetFps as u8, hi, lo])
            }
            Self::SetCursorMode { mode } => Bytes::copy_from_slice(&[
                PROTOCOL_VERSION,
                MessageType::SetCursorMode as u8,
                *mode as u8,
                0,
            ]),
            Self::CursorShape {
                shape_id,
                width,
                height,
                hotspot_x,
                hotspot_y,
                png_bytes,
            } => {
                let mut buf = BytesMut::with_capacity(CURSOR_SHAPE_HEADER_LEN + png_bytes.len());
                buf.put_slice(&[PROTOCOL_VERSION, MessageType::CursorShape as u8, 0, 0]);
                buf.put_u64(*shape_id);
                buf.put_u16(*width);
                buf.put_u16(*height);
                buf.put_u16(*hotspot_x);
                buf.put_u16(*hotspot_y);
                buf.put_slice(png_bytes);
                buf.freeze()
            }
            Self::CursorState {
                visible,
                css_kind,
                shape_id,
            } => {
                let mut buf = BytesMut::with_capacity(CURSOR_STATE_LEN);
                buf.put_slice(&[
                    PROTOCOL_VERSION,
                    MessageType::CursorState as u8,
                    u8::from(*visible),
                    *css_kind,
                ]);
                buf.put_u64(*shape_id);
                buf.freeze()
            }
            Self::PipelineMetrics(metrics) => {
                let format = metrics.capture_pixel_format.as_bytes();
                let mut buf = BytesMut::with_capacity(PIPELINE_METRICS_HEADER_LEN + format.len());
                buf.put_u8(PROTOCOL_VERSION);
                buf.put_u8(MessageType::PipelineMetrics as u8);
                buf.put_u8(metrics.profile.to_wire());
                buf.put_u8(0);
                buf.put_u16(metrics.target_fps);
                buf.put_u16(0);
                buf.put_u32(metrics.avg_bitrate_kbps);
                buf.put_u32(metrics.max_bitrate_kbps);
                buf.put_u32(metrics.encode_us);
                buf.put_u32(metrics.queue_us);
                buf.put_slice(format);
                buf.freeze()
            }
            Self::SetQualityPreset(preset) => {
                let mut buf = BytesMut::with_capacity(COMMON_HEADER_LEN);
                buf.put_u8(PROTOCOL_VERSION);
                buf.put_u8(MessageType::SetQualityPreset as u8);
                buf.put_u8(preset.to_wire());
                buf.put_u8(0);
                buf.freeze()
            }
            Self::ClientCapabilities(caps) => {
                let mut flags = 0u8;
                if caps.hevc_420 {
                    flags |= CAP_FLAG_HEVC_420;
                }
                if caps.hevc_422 {
                    flags |= CAP_FLAG_HEVC_422;
                }
                if caps.hevc_main10 {
                    flags |= CAP_FLAG_HEVC_MAIN10;
                }
                if caps.hevc_444_10 {
                    flags |= CAP_FLAG_HEVC_444_10;
                }
                if caps.hevc_444_8 {
                    flags |= CAP_FLAG_HEVC_444_8;
                }
                let mut buf = BytesMut::with_capacity(COMMON_HEADER_LEN);
                buf.put_u8(PROTOCOL_VERSION);
                buf.put_u8(MessageType::ClientCapabilities as u8);
                buf.put_u8(flags);
                buf.put_u8(caps.preferred_codec.to_wire());
                buf.freeze()
            }
            Self::SetResolutionScale(scale) => {
                let mut buf = BytesMut::with_capacity(COMMON_HEADER_LEN);
                buf.put_u8(PROTOCOL_VERSION);
                buf.put_u8(MessageType::SetResolutionScale as u8);
                buf.put_u8(scale.percent());
                buf.put_u8(0);
                buf.freeze()
            }
            Self::DisplayList(list) => {
                let json = serde_json::to_vec(&list.displays).unwrap_or_default();
                let mut buf = BytesMut::with_capacity(COMMON_HEADER_LEN + json.len());
                buf.put_u8(PROTOCOL_VERSION);
                buf.put_u8(MessageType::DisplayList as u8);
                buf.put_u8(list.active_index);
                buf.put_u8(list.displays.len().min(u8::MAX as usize) as u8);
                buf.put_slice(&json);
                buf.freeze()
            }
            Self::SelectDisplay { display_id } => {
                let mut buf = BytesMut::with_capacity(SELECT_DISPLAY_LEN);
                buf.put_u8(PROTOCOL_VERSION);
                buf.put_u8(MessageType::SelectDisplay as u8);
                buf.put_u8(0);
                buf.put_u8(0);
                buf.put_u32(*display_id);
                buf.freeze()
            }
            Self::ClipboardText(text) => {
                let capped_str = truncate_utf8_at_char_boundary(text, MAX_CLIPBOARD_BYTES);
                if capped_str.len() < text.len() {
                    tracing::warn!(
                        original_bytes = text.len(),
                        truncated_bytes = capped_str.len(),
                        max_bytes = MAX_CLIPBOARD_BYTES,
                        "truncated oversized clipboard text at UTF-8 character boundary"
                    );
                }
                let capped = capped_str.as_bytes();
                let mut buf = BytesMut::with_capacity(COMMON_HEADER_LEN + capped.len());
                buf.put_u8(PROTOCOL_VERSION);
                buf.put_u8(MessageType::ClipboardText as u8);
                buf.put_u8(0);
                buf.put_u8(0);
                buf.put_slice(capped);
                buf.freeze()
            }
            Self::ClipboardImageReady { image_id, byte_len } => {
                let mut buf = BytesMut::with_capacity(CLIPBOARD_IMAGE_READY_LEN);
                buf.put_u8(PROTOCOL_VERSION);
                buf.put_u8(MessageType::ClipboardImageReady as u8);
                buf.put_u8(0);
                buf.put_u8(0);
                buf.put_u64(*image_id);
                buf.put_u32(*byte_len);
                buf.freeze()
            }
            Self::InputEvent(event) => encode_input_event(event),
            Self::HeartbeatPing { timestamp_ms } => {
                encode_heartbeat(MessageType::HeartbeatPing, *timestamp_ms)
            }
            Self::HeartbeatPong { timestamp_ms } => {
                encode_heartbeat(MessageType::HeartbeatPong, *timestamp_ms)
            }
        }
    }

    pub fn decode(mut data: Bytes) -> Result<Self, ProtocolError> {
        if data.len() < COMMON_HEADER_LEN {
            return Err(ProtocolError::Truncated {
                expected: COMMON_HEADER_LEN,
                actual: data.len(),
            });
        }
        let version = data[0];
        if version != PROTOCOL_VERSION {
            return Err(ProtocolError::UnsupportedVersion(version));
        }
        let msg_type = MessageType::try_from(data[1])?;

        match msg_type {
            MessageType::VideoFrame => Ok(Self::VideoFrame(VideoFramePacket::decode(data)?)),
            MessageType::VideoChannelAttached => {
                if data[2..] != [0, 0] {
                    return Err(ProtocolError::InvalidVideoChannel);
                }
                Ok(Self::VideoChannelAttached)
            }
            MessageType::VideoChannelOffer | MessageType::AttachVideoChannel => {
                if data[2..COMMON_HEADER_LEN] != [0, 0] {
                    return Err(ProtocolError::InvalidVideoChannel);
                }
                let token = data[COMMON_HEADER_LEN..]
                    .try_into()
                    .map_err(|_| ProtocolError::InvalidVideoChannel)?;
                Ok(if msg_type == MessageType::VideoChannelOffer {
                    Self::VideoChannelOffer { token }
                } else {
                    Self::AttachVideoChannel { token }
                })
            }
            MessageType::DecodeAck => {
                if data.len() < DECODE_ACK_LEN {
                    return Err(ProtocolError::Truncated {
                        expected: DECODE_ACK_LEN,
                        actual: data.len(),
                    });
                }
                let client_pressure = data[2] & ACK_FLAG_CLIENT_PRESSURE != 0;
                data.advance(COMMON_HEADER_LEN);
                let seq = data.get_u32();
                let timestamp_us = data.get_u64();
                Ok(Self::DecodeAck(DecodeAckPacket {
                    seq,
                    timestamp_us,
                    client_pressure,
                }))
            }
            MessageType::KeyFrameRequest => Ok(Self::KeyFrameRequest),
            MessageType::StreamInfo => {
                if data.len() < STREAM_INFO_HEADER_LEN {
                    return Err(ProtocolError::Truncated {
                        expected: STREAM_INFO_HEADER_LEN,
                        actual: data.len(),
                    });
                }
                data.advance(2);
                let codec_id = data.get_u8();
                let codec = VideoCodec::from_wire(codec_id)
                    .ok_or(ProtocolError::InvalidCodec(codec_id))?;
                let scale_factor = data.get_u8();
                let width = data.get_u32();
                let height = data.get_u32();
                let fps = data.get_u32();
                let bitrate_kbps = data.get_u32();
                let max_bitrate_kbps = data.get_u32();
                let codec_string =
                    std::str::from_utf8(&data).map_err(|_| ProtocolError::InvalidUtf8)?;
                let codec = if codec == VideoCodec::Hevc444
                    && VideoCodec::hevc_rext_profile(codec_string)
                        == Some(VideoCodec::Hevc444EightBit)
                {
                    VideoCodec::Hevc444EightBit
                } else {
                    codec
                };
                Ok(Self::StreamInfo(StreamInfoPacket {
                    codec,
                    scale_factor,
                    width,
                    height,
                    fps,
                    bitrate_kbps,
                    max_bitrate_kbps,
                    codec_string: codec_string.to_owned(),
                }))
            }
            MessageType::SetConnectionProfile => Ok(Self::SetConnectionProfile {
                profile: ConnectionProfile::from_wire(data[2])
                    .ok_or(ProtocolError::InvalidConnectionProfile(data[2]))?,
            }),
            MessageType::SetTargetFps => Ok(Self::SetTargetFps {
                fps: u16::from_be_bytes([data[2], data[3]]),
            }),
            MessageType::SetCursorMode => {
                let mode = match &data[..] {
                    [_, _, 0, 0] => CursorMode::Embedded,
                    [_, _, 1, 0] => CursorMode::Local,
                    _ => return Err(ProtocolError::InvalidCursor),
                };
                Ok(Self::SetCursorMode { mode })
            }
            MessageType::CursorShape => {
                if data.len() < CURSOR_SHAPE_HEADER_LEN {
                    return Err(ProtocolError::Truncated {
                        expected: CURSOR_SHAPE_HEADER_LEN,
                        actual: data.len(),
                    });
                }
                if data.len() > CURSOR_SHAPE_HEADER_LEN + MAX_CURSOR_BYTES {
                    return Err(ProtocolError::PayloadTooLarge {
                        max: MAX_CURSOR_BYTES,
                        actual: data.len() - CURSOR_SHAPE_HEADER_LEN,
                    });
                }
                if data[2..4] != [0, 0] {
                    return Err(ProtocolError::InvalidCursor);
                }
                data.advance(COMMON_HEADER_LEN);
                let shape_id = data.get_u64();
                let width = data.get_u16();
                let height = data.get_u16();
                let hotspot_x = data.get_u16();
                let hotspot_y = data.get_u16();
                if shape_id == 0 || !valid_cursor_png(width, height, hotspot_x, hotspot_y, &data) {
                    return Err(ProtocolError::InvalidCursor);
                }
                Ok(Self::CursorShape {
                    shape_id,
                    width,
                    height,
                    hotspot_x,
                    hotspot_y,
                    png_bytes: data,
                })
            }
            MessageType::CursorState => {
                if data.len() != CURSOR_STATE_LEN
                    || data[2] > 1
                    || data[3] > CursorKind::LAST_CSS_KIND
                {
                    return Err(ProtocolError::InvalidCursor);
                }
                let visible = data[2] != 0;
                let css_kind = data[3];
                data.advance(COMMON_HEADER_LEN);
                Ok(Self::CursorState {
                    visible,
                    css_kind,
                    shape_id: data.get_u64(),
                })
            }
            MessageType::PipelineMetrics => {
                if data.len() < PIPELINE_METRICS_HEADER_LEN {
                    return Err(ProtocolError::Truncated {
                        expected: PIPELINE_METRICS_HEADER_LEN,
                        actual: data.len(),
                    });
                }
                let profile = ConnectionProfile::from_wire(data[2])
                    .ok_or(ProtocolError::InvalidConnectionProfile(data[2]))?;
                data.advance(COMMON_HEADER_LEN);
                let target_fps = data.get_u16();
                data.advance(2);
                let avg_bitrate_kbps = data.get_u32();
                let max_bitrate_kbps = data.get_u32();
                let encode_us = data.get_u32();
                let queue_us = data.get_u32();
                if !(1..=MAX_PIXEL_FORMAT_LEN).contains(&data.len())
                    || !data.iter().all(u8::is_ascii_graphic)
                {
                    return Err(ProtocolError::InvalidPixelFormat);
                }
                Ok(Self::PipelineMetrics(PipelineMetricsPacket {
                    profile,
                    target_fps,
                    avg_bitrate_kbps,
                    max_bitrate_kbps,
                    encode_us,
                    queue_us,
                    capture_pixel_format: String::from_utf8_lossy(&data).into_owned(),
                }))
            }
            MessageType::SetQualityPreset => {
                let raw_preset = data[2];
                let preset = QualityPreset::from_wire(raw_preset)
                    .ok_or(ProtocolError::InvalidQualityPreset(raw_preset))?;
                Ok(Self::SetQualityPreset(preset))
            }
            MessageType::ClientCapabilities => {
                let flags = data[2];
                let raw_pref = data[3];
                let preferred_codec = CodecPreference::from_wire(raw_pref)
                    .ok_or(ProtocolError::InvalidCodecPreference(raw_pref))?;
                Ok(Self::ClientCapabilities(ClientCapabilitiesPacket {
                    hevc_420: (flags & CAP_FLAG_HEVC_420) != 0,
                    hevc_422: (flags & CAP_FLAG_HEVC_422) != 0,
                    hevc_main10: (flags & CAP_FLAG_HEVC_MAIN10) != 0,
                    hevc_444_10: (flags & CAP_FLAG_HEVC_444_10) != 0,
                    hevc_444_8: (flags & CAP_FLAG_HEVC_444_8) != 0,
                    preferred_codec,
                }))
            }
            MessageType::SetResolutionScale => {
                let raw_scale = data[2];
                let scale = ResolutionScale::from_wire(raw_scale)
                    .ok_or(ProtocolError::InvalidResolutionScale(raw_scale))?;
                Ok(Self::SetResolutionScale(scale))
            }
            MessageType::DisplayList => {
                let active_index = data[2];
                data.advance(COMMON_HEADER_LEN);
                let displays: Vec<DisplayInfo> =
                    serde_json::from_slice(&data).map_err(|_| ProtocolError::InvalidJson)?;
                Ok(Self::DisplayList(DisplayListPacket {
                    active_index,
                    displays,
                }))
            }
            MessageType::SelectDisplay => {
                if data.len() < SELECT_DISPLAY_LEN {
                    return Err(ProtocolError::Truncated {
                        expected: SELECT_DISPLAY_LEN,
                        actual: data.len(),
                    });
                }
                data.advance(COMMON_HEADER_LEN);
                let display_id = data.get_u32();
                Ok(Self::SelectDisplay { display_id })
            }
            MessageType::ClipboardText => {
                data.advance(COMMON_HEADER_LEN);
                if data.len() > MAX_CLIPBOARD_BYTES {
                    return Err(ProtocolError::PayloadTooLarge {
                        max: MAX_CLIPBOARD_BYTES,
                        actual: data.len(),
                    });
                }
                let text = std::str::from_utf8(&data)
                    .map_err(|_| ProtocolError::InvalidUtf8)?
                    .to_owned();
                Ok(Self::ClipboardText(text))
            }
            MessageType::ClipboardImageReady => {
                if data.len() < CLIPBOARD_IMAGE_READY_LEN {
                    return Err(ProtocolError::Truncated {
                        expected: CLIPBOARD_IMAGE_READY_LEN,
                        actual: data.len(),
                    });
                }
                data.advance(COMMON_HEADER_LEN);
                let image_id = data.get_u64();
                let byte_len = data.get_u32();
                Ok(Self::ClipboardImageReady { image_id, byte_len })
            }
            MessageType::InputEvent => decode_input_event(data).map(Self::InputEvent),
            MessageType::HeartbeatPing => {
                let timestamp_ms = decode_heartbeat(data)?;
                Ok(Self::HeartbeatPing { timestamp_ms })
            }
            MessageType::HeartbeatPong => {
                let timestamp_ms = decode_heartbeat(data)?;
                Ok(Self::HeartbeatPong { timestamp_ms })
            }
        }
    }
}

fn encode_heartbeat(msg_type: MessageType, timestamp_ms: u64) -> Bytes {
    let mut buf = BytesMut::with_capacity(HEARTBEAT_LEN);
    buf.put_u8(PROTOCOL_VERSION);
    buf.put_u8(msg_type as u8);
    buf.put_u8(0);
    buf.put_u8(0);
    buf.put_u64(timestamp_ms);
    buf.freeze()
}

fn decode_heartbeat(mut data: Bytes) -> Result<u64, ProtocolError> {
    if data.len() < HEARTBEAT_LEN {
        return Err(ProtocolError::Truncated {
            expected: HEARTBEAT_LEN,
            actual: data.len(),
        });
    }
    data.advance(COMMON_HEADER_LEN);
    Ok(data.get_u64())
}

fn encode_input_event(event: &InputEvent) -> Bytes {
    match event {
        InputEvent::MouseMove { x, y } => {
            let mut buf = BytesMut::with_capacity(COMMON_HEADER_LEN + 8);
            buf.put_u8(PROTOCOL_VERSION);
            buf.put_u8(MessageType::InputEvent as u8);
            buf.put_u8(INPUT_SUBTYPE_MOUSE_MOVE);
            buf.put_u8(0);
            buf.put_f32(*x as f32);
            buf.put_f32(*y as f32);
            buf.freeze()
        }
        InputEvent::MouseButton {
            button,
            pressed,
            x,
            y,
        } => {
            let mut buf = BytesMut::with_capacity(COMMON_HEADER_LEN + 9);
            buf.put_u8(PROTOCOL_VERSION);
            buf.put_u8(MessageType::InputEvent as u8);
            buf.put_u8(INPUT_SUBTYPE_MOUSE_BUTTON);
            buf.put_u8(if *pressed { INPUT_FLAG_PRESSED } else { 0 });
            buf.put_u8(*button);
            buf.put_f32(*x as f32);
            buf.put_f32(*y as f32);
            buf.freeze()
        }
        InputEvent::MouseWheel { dx, dy } => {
            let mut buf = BytesMut::with_capacity(COMMON_HEADER_LEN + 8);
            buf.put_u8(PROTOCOL_VERSION);
            buf.put_u8(MessageType::InputEvent as u8);
            buf.put_u8(INPUT_SUBTYPE_MOUSE_WHEEL);
            buf.put_u8(0);
            buf.put_f32(*dx as f32);
            buf.put_f32(*dy as f32);
            buf.freeze()
        }
        InputEvent::Key { code, pressed } => {
            let bytes = code.as_bytes();
            let mut buf = BytesMut::with_capacity(COMMON_HEADER_LEN + bytes.len());
            buf.put_u8(PROTOCOL_VERSION);
            buf.put_u8(MessageType::InputEvent as u8);
            buf.put_u8(INPUT_SUBTYPE_KEY);
            buf.put_u8(if *pressed { INPUT_FLAG_PRESSED } else { 0 });
            buf.put_slice(bytes);
            buf.freeze()
        }
        InputEvent::UnicodeText { text } => {
            let bytes = text.as_bytes();
            let mut buf = BytesMut::with_capacity(COMMON_HEADER_LEN + bytes.len());
            buf.put_u8(PROTOCOL_VERSION);
            buf.put_u8(MessageType::InputEvent as u8);
            buf.put_u8(INPUT_SUBTYPE_UNICODE_TEXT);
            buf.put_u8(0);
            buf.put_slice(bytes);
            buf.freeze()
        }
        InputEvent::ReleaseAllModifiers => {
            let mut buf = BytesMut::with_capacity(COMMON_HEADER_LEN);
            buf.put_u8(PROTOCOL_VERSION);
            buf.put_u8(MessageType::InputEvent as u8);
            buf.put_u8(INPUT_SUBTYPE_RELEASE_ALL_MODIFIERS);
            buf.put_u8(0);
            buf.freeze()
        }
    }
}

fn decode_input_event(mut data: Bytes) -> Result<InputEvent, ProtocolError> {
    data.advance(2);
    let subtype = data.get_u8();
    let flags = data.get_u8();

    match subtype {
        INPUT_SUBTYPE_MOUSE_MOVE => {
            if data.len() < 8 {
                return Err(ProtocolError::Truncated {
                    expected: COMMON_HEADER_LEN + 8,
                    actual: COMMON_HEADER_LEN + data.len(),
                });
            }
            let x = f64::from(data.get_f32());
            let y = f64::from(data.get_f32());
            Ok(InputEvent::MouseMove { x, y })
        }
        INPUT_SUBTYPE_MOUSE_BUTTON => {
            if data.len() < 9 {
                return Err(ProtocolError::Truncated {
                    expected: COMMON_HEADER_LEN + 9,
                    actual: COMMON_HEADER_LEN + data.len(),
                });
            }
            let button = data.get_u8();
            let x = f64::from(data.get_f32());
            let y = f64::from(data.get_f32());
            Ok(InputEvent::MouseButton {
                button,
                pressed: (flags & INPUT_FLAG_PRESSED) != 0,
                x,
                y,
            })
        }
        INPUT_SUBTYPE_MOUSE_WHEEL => {
            if data.len() < 8 {
                return Err(ProtocolError::Truncated {
                    expected: COMMON_HEADER_LEN + 8,
                    actual: COMMON_HEADER_LEN + data.len(),
                });
            }
            let dx = f64::from(data.get_f32());
            let dy = f64::from(data.get_f32());
            Ok(InputEvent::MouseWheel { dx, dy })
        }
        INPUT_SUBTYPE_KEY => {
            let code = std::str::from_utf8(&data)
                .map_err(|_| ProtocolError::InvalidUtf8)?
                .to_owned();
            Ok(InputEvent::Key {
                code,
                pressed: (flags & INPUT_FLAG_PRESSED) != 0,
            })
        }
        INPUT_SUBTYPE_UNICODE_TEXT => {
            let text = std::str::from_utf8(&data)
                .map_err(|_| ProtocolError::InvalidUtf8)?
                .to_owned();
            Ok(InputEvent::UnicodeText { text })
        }
        INPUT_SUBTYPE_RELEASE_ALL_MODIFIERS => Ok(InputEvent::ReleaseAllModifiers),
        other => Err(ProtocolError::UnknownInputSubtype(other)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    proptest! {
        #[test]
        fn video_frame_roundtrip(
            seq in any::<u32>(),
            timestamp_us in any::<u64>(),
            keyframe in any::<bool>(),
            codec_config in any::<bool>(),
            payload in proptest::collection::vec(any::<u8>(), 0..256),
        ) {
            let pkt = VideoFramePacket {
                seq,
                timestamp_us,
                keyframe,
                codec_config,
                payload: Bytes::from(payload),
            };
            let encoded = pkt.encode();
            let decoded = VideoFramePacket::decode(encoded).expect("valid decode");
            prop_assert_eq!(pkt, decoded);
        }

        #[test]
        fn malformed_packets_never_panic(raw in proptest::collection::vec(any::<u8>(), 0..128)) {
            let bytes = Bytes::from(raw);
            let _ = VideoFramePacket::decode(bytes.clone());
            let _ = WireMessage::decode(bytes);
        }

        #[test]
        fn decode_ack_and_heartbeat_roundtrip(
            seq in any::<u32>(),
            timestamp_us in any::<u64>(),
            timestamp_ms in any::<u64>(),
            client_pressure in any::<bool>(),
        ) {
            let ack = WireMessage::DecodeAck(DecodeAckPacket { seq, timestamp_us, client_pressure });
            let bytes = ack.encode();
            prop_assert_eq!(bytes.len(), 16);
            prop_assert_eq!(&bytes[2..4], &[u8::from(client_pressure), 0]);
            prop_assert_eq!(WireMessage::decode(ack.encode()).unwrap(), ack);

            let ping = WireMessage::HeartbeatPing { timestamp_ms };
            prop_assert_eq!(WireMessage::decode(ping.encode()).unwrap(), ping);

            let pong = WireMessage::HeartbeatPong { timestamp_ms };
            prop_assert_eq!(WireMessage::decode(pong.encode()).unwrap(), pong);
        }
    }

    #[test]
    fn video_channel_packets_require_exact_length_and_zero_reserved_bytes() {
        let attached = WireMessage::VideoChannelAttached;
        assert_eq!(attached.encode()[..], [1, 0x19, 0, 0]);
        assert_eq!(WireMessage::decode(attached.encode()).unwrap(), attached);
        assert!(WireMessage::decode(Bytes::from_static(&[1, 0x19, 0, 1])).is_err());
        assert!(WireMessage::decode(Bytes::from_static(&[1, 0x19, 0, 0, 0])).is_err());
        let token = std::array::from_fn(|i| i as u8);
        for (kind, message) in [
            (0x17, WireMessage::VideoChannelOffer { token }),
            (0x18, WireMessage::AttachVideoChannel { token }),
        ] {
            let bytes = message.encode();
            assert_eq!(&bytes[..4], &[1, kind, 0, 0]);
            assert_eq!(&bytes[4..], &token);
            assert_eq!(WireMessage::decode(bytes.clone()).unwrap(), message);
            for len in 0..bytes.len() {
                assert!(WireMessage::decode(bytes.slice(..len)).is_err());
            }
            let mut extra = bytes.to_vec();
            extra.push(0);
            assert!(WireMessage::decode(extra.into()).is_err());
            for index in [0, 2, 3] {
                let mut invalid = bytes.to_vec();
                invalid[index] ^= 1;
                assert!(WireMessage::decode(invalid.into()).is_err());
            }
        }
    }

    #[test]
    fn cursor_packets_match_browser_layout() {
        for mode in [CursorMode::Embedded, CursorMode::Local] {
            let message = WireMessage::SetCursorMode { mode };
            assert_eq!(message.encode()[..], [1, 0x14, mode as u8, 0]);
            assert_eq!(WireMessage::decode(message.encode()).unwrap(), message);
        }
        let shape_id = 0xfedc_ba98_7654_3210;
        let shape = WireMessage::CursorShape {
            shape_id,
            width: 3,
            height: 2,
            hotspot_x: 2,
            hotspot_y: 1,
            png_bytes: crate::cursor::test_png(),
        };
        let encoded = shape.encode();
        assert_eq!(
            encoded[..CURSOR_SHAPE_HEADER_LEN],
            [
                1, 0x15, 0, 0, 254, 220, 186, 152, 118, 84, 50, 16, 0, 3, 0, 2, 0, 2, 0, 1,
            ]
        );
        assert_eq!(WireMessage::decode(encoded).unwrap(), shape);
        for visible in [true, false] {
            for css_kind in 0..=CursorKind::LAST_CSS_KIND {
                let state = WireMessage::CursorState {
                    visible,
                    css_kind,
                    shape_id: 0,
                };
                assert_eq!(WireMessage::decode(state.encode()).unwrap(), state);
            }
            let state = WireMessage::CursorState {
                visible,
                css_kind: 0,
                shape_id,
            };
            assert_eq!(
                state.encode()[..],
                [
                    1,
                    0x16,
                    u8::from(visible),
                    0,
                    254,
                    220,
                    186,
                    152,
                    118,
                    84,
                    50,
                    16,
                ]
            );
            assert_eq!(WireMessage::decode(state.encode()).unwrap(), state);
        }
    }

    #[test]
    fn rejects_malformed_cursor_packets() {
        let mode = WireMessage::SetCursorMode {
            mode: CursorMode::Local,
        }
        .encode();
        let state = WireMessage::CursorState {
            visible: true,
            css_kind: 0,
            shape_id: 0,
        }
        .encode();
        let shape = WireMessage::CursorShape {
            shape_id: 1,
            width: 3,
            height: 2,
            hotspot_x: 2,
            hotspot_y: 1,
            png_bytes: crate::cursor::test_png(),
        }
        .encode();
        for packet in [&mode, &state, &shape] {
            for len in 0..packet.len() {
                assert!(WireMessage::decode(packet.slice(..len)).is_err());
            }
            let mut trailing = packet.to_vec();
            trailing.push(0);
            assert!(WireMessage::decode(trailing.into()).is_err());
        }
        let reject = |packet: &Bytes, offset: usize, value: u8| {
            let mut invalid = packet.to_vec();
            invalid[offset] = value;
            assert_eq!(
                WireMessage::decode(invalid.into()),
                Err(ProtocolError::InvalidCursor)
            );
        };
        reject(&mode, 2, 2);
        reject(&mode, 3, 1);
        reject(&state, 2, 2);
        reject(&state, 3, 12);
        for (offset, value) in [
            (2, 1),
            (3, 1),
            (11, 0),
            (13, 0),
            (15, 0),
            (13, 129),
            (15, 129),
            (17, 3),
            (19, 2),
            (20, 0),
            (39, 1),
            (43, 1),
        ] {
            reject(&shape, offset, value);
        }
        let mut oversized = shape.to_vec();
        oversized.resize(CURSOR_SHAPE_HEADER_LEN + MAX_CURSOR_BYTES + 1, 0);
        assert_eq!(
            WireMessage::decode(oversized.into()),
            Err(ProtocolError::PayloadTooLarge {
                max: MAX_CURSOR_BYTES,
                actual: MAX_CURSOR_BYTES + 1,
            })
        );
    }

    #[test]
    fn pipeline_messages_match_browser_layout() {
        for id in 0..=3 {
            let profile = ConnectionProfile::from_wire(id).unwrap();
            let msg = WireMessage::SetConnectionProfile { profile };
            assert_eq!(&msg.encode()[..], &[1, 0x11, id, 0]);
            assert_eq!(WireMessage::decode(msg.encode()).unwrap(), msg);
        }
        for fps in [0, 60, 90, 120, 240, 0x1234, u16::MAX] {
            let msg = WireMessage::SetTargetFps { fps };
            let [hi, lo] = fps.to_be_bytes();
            assert_eq!(&msg.encode()[..], &[1, 0x12, hi, lo]);
            assert_eq!(WireMessage::decode(msg.encode()).unwrap(), msg);
        }
        let msg = WireMessage::PipelineMetrics(PipelineMetricsPacket {
            profile: ConnectionProfile::Direct,
            target_fps: 120,
            avg_bitrate_kbps: 130_000,
            max_bitrate_kbps: 210_000,
            encode_us: 1250,
            queue_us: 75,
            capture_pixel_format: "l10r".into(),
        });
        let bytes = msg.encode();
        assert_eq!(
            &bytes[..],
            &[
                1, 0x13, 3, 0, 0, 120, 0, 0, 0, 1, 251, 208, 0, 3, 52, 80, 0, 0, 4, 226, 0, 0, 0,
                75, 108, 49, 48, 114
            ]
        );
        assert_eq!(WireMessage::decode(bytes.clone()).unwrap(), msg);
        for len in 0..=PIPELINE_METRICS_HEADER_LEN {
            assert!(WireMessage::decode(bytes.slice(..len)).is_err());
        }
        for tag in [&[255][..], b"line\n", &[65; 17]] {
            let mut malformed = bytes[..PIPELINE_METRICS_HEADER_LEN].to_vec();
            malformed.extend_from_slice(tag);
            assert_eq!(
                WireMessage::decode(malformed.into()),
                Err(ProtocolError::InvalidPixelFormat)
            );
        }
        assert_eq!(
            WireMessage::decode(Bytes::from_static(&[1, 0x11, 4, 0])),
            Err(ProtocolError::InvalidConnectionProfile(4))
        );
    }

    #[test]
    fn encoder_framing_reuses_payload_storage() {
        let frame = EncodedFrame {
            timestamp_us: 123,
            keyframe: true,
            codec_config: true,
            data: Bytes::from_static(b"payload").into(),
        };
        let ptr = frame.data.as_ptr();
        let bytes = VideoFramePacket::encode_frame(42, frame);
        assert_eq!(ptr, bytes[VIDEO_FRAME_HEADER_LEN..].as_ptr());
        let packet = VideoFramePacket::decode(bytes.clone()).unwrap();
        assert_eq!(packet.encode(), bytes);
        assert_eq!(packet.seq, 42);
        assert_eq!(packet.timestamp_us, 123);
        assert!(packet.keyframe && packet.codec_config);
        assert_eq!(&packet.payload[..], b"payload");
    }

    #[test]
    fn control_and_input_messages_roundtrip() {
        let messages = vec![
            WireMessage::KeyFrameRequest,
            WireMessage::SetQualityPreset(QualityPreset::Low),
            WireMessage::SetQualityPreset(QualityPreset::Medium),
            WireMessage::SetQualityPreset(QualityPreset::High),
            WireMessage::ClientCapabilities(ClientCapabilitiesPacket {
                hevc_420: true,
                hevc_422: true,
                preferred_codec: CodecPreference::Auto,
                ..Default::default()
            }),
            WireMessage::SetResolutionScale(ResolutionScale::Scale75),
            WireMessage::DisplayList(DisplayListPacket {
                active_index: 1,
                displays: vec![
                    DisplayInfo {
                        id: 1,
                        name: "Built-in Retina Display".into(),
                        pixel_width: 3024,
                        pixel_height: 1964,
                        logical_width: 1512,
                        logical_height: 982,
                        scale_factor: 2,
                        is_main: true,
                    },
                    DisplayInfo {
                        id: 2,
                        name: "Studio Display".into(),
                        pixel_width: 5120,
                        pixel_height: 2880,
                        logical_width: 2560,
                        logical_height: 1440,
                        scale_factor: 2,
                        is_main: false,
                    },
                ],
            }),
            WireMessage::SelectDisplay { display_id: 2 },
            WireMessage::ClipboardText("fn main() { println!(\"你好\"); }".into()),
            WireMessage::ClipboardImageReady {
                image_id: 42,
                byte_len: 123_456,
            },
            WireMessage::StreamInfo(StreamInfoPacket {
                codec: VideoCodec::Hevc422,
                scale_factor: 2,
                width: 3024,
                height: 1964,
                fps: 60,
                bitrate_kbps: 9_000,
                max_bitrate_kbps: 17_000,
                codec_string: "hvc1.4.10.L120.90".into(),
            }),
            WireMessage::InputEvent(InputEvent::MouseMove { x: 0.25, y: 0.75 }),
            WireMessage::InputEvent(InputEvent::MouseButton {
                button: 2,
                pressed: true,
                x: 0.5,
                y: 0.5,
            }),
            WireMessage::InputEvent(InputEvent::MouseWheel { dx: -1.5, dy: 3.0 }),
            WireMessage::InputEvent(InputEvent::Key {
                code: "KeyA".into(),
                pressed: true,
            }),
            WireMessage::InputEvent(InputEvent::UnicodeText {
                text: "你好Mirror".into(),
            }),
            WireMessage::InputEvent(InputEvent::ReleaseAllModifiers),
        ];

        for msg in messages {
            let decoded = WireMessage::decode(msg.encode()).expect("roundtrip decode");
            assert_eq!(decoded, msg);
        }
    }

    #[test]
    fn codec_ids_and_capability_bits_are_independent_of_preference_ids() {
        for (codec, preference, id, flag) in [
            (VideoCodec::H264, CodecPreference::H264, 0, 0),
            (VideoCodec::Hevc420, CodecPreference::Hevc420, 1, 1),
            (VideoCodec::Hevc422, CodecPreference::Hevc422, 2, 2),
            (VideoCodec::HevcMain10, CodecPreference::HevcMain10, 3, 0x10),
            (VideoCodec::Hevc444, CodecPreference::Hevc444, 4, 8),
        ] {
            assert_eq!(codec.to_wire(), id);
            assert_eq!(VideoCodec::from_wire(id), Some(codec));
            assert_eq!(preference.to_wire(), id + 1);
            let bytes =
                Bytes::copy_from_slice(&[1, MessageType::ClientCapabilities as u8, flag, id + 1]);
            let message = WireMessage::decode(bytes.clone()).unwrap();
            assert_eq!(message.encode(), bytes);
            let WireMessage::ClientCapabilities(caps) = message else {
                unreachable!()
            };
            assert_eq!(caps.preferred_codec, preference);
            assert_eq!(caps.negotiate_video_codec(), codec);
        }
    }

    #[test]
    fn reserved_capability_does_not_select_a_video_profile() {
        for preference in [0, 4, 5] {
            let bytes = Bytes::from(vec![1, 6, 0x04, preference]);
            let WireMessage::ClientCapabilities(caps) = WireMessage::decode(bytes).unwrap() else {
                panic!("expected capabilities")
            };
            assert_eq!(caps.video_codecs().collect::<Vec<_>>(), [VideoCodec::H264]);
            assert_eq!(WireMessage::ClientCapabilities(caps).encode()[2], 0);
        }
    }

    #[test]
    fn stream_info_distinguishes_depths_with_the_same_codec_id() {
        for (codec, codec_string) in [
            (VideoCodec::Hevc444, "hvc1.4.10.L120.BC.8"),
            (VideoCodec::Hevc444EightBit, "hvc1.4.10.L120.BE.8"),
        ] {
            let message = WireMessage::StreamInfo(StreamInfoPacket {
                codec,
                codec_string: codec_string.into(),
                width: 1920,
                height: 1080,
                fps: 60,
                scale_factor: 1,
                bitrate_kbps: 9000,
                max_bitrate_kbps: 17000,
            });
            assert_eq!(message.encode()[2], 4);
            assert_eq!(WireMessage::decode(message.encode()).unwrap(), message);
        }
    }

    #[test]
    fn advertised_chroma_depths_bound_encoder_selection_and_fallback() {
        use VideoCodec::*;
        for (flags, expected) in [
            (0x08, vec![Hevc444, H264]),
            (0x20, vec![Hevc444EightBit, H264]),
            (0x28, vec![Hevc444, Hevc444EightBit, H264]),
            (0x25, vec![Hevc444EightBit, Hevc420, H264]),
        ] {
            let bytes = Bytes::from(vec![1, 6, flags, 5]);
            let WireMessage::ClientCapabilities(caps) = WireMessage::decode(bytes).unwrap() else {
                panic!("expected capabilities")
            };
            assert_eq!(caps.video_codecs().collect::<Vec<_>>(), expected);
            assert_eq!(
                WireMessage::ClientCapabilities(caps).encode()[..],
                [1, 6, flags & !4, 5]
            );
        }
    }

    #[test]
    fn auto_skips_experimental_chroma_and_filters_unsupported_host_fallbacks() {
        use VideoCodec::*;
        let mut caps = ClientCapabilitiesPacket {
            hevc_420: true,
            hevc_422: true,
            hevc_main10: true,
            hevc_444_10: true,
            hevc_444_8: false,
            preferred_codec: CodecPreference::Auto,
        };
        assert_eq!(
            caps.video_codecs().collect::<Vec<_>>(),
            [Hevc422, HevcMain10, Hevc420, H264]
        );
        caps.hevc_422 = false;
        assert_eq!(caps.negotiate_video_codec(), HevcMain10);
        caps.hevc_420 = false;
        caps.hevc_main10 = false;
        assert_eq!(caps.negotiate_video_codec(), H264);
        caps.preferred_codec = CodecPreference::Hevc444;
        assert_eq!(caps.video_codecs().collect::<Vec<_>>(), [Hevc444, H264]);
        caps.hevc_420 = true;
        caps.hevc_422 = true;
        caps.hevc_main10 = true;
        assert_eq!(
            caps.video_codecs().collect::<Vec<_>>(),
            [Hevc444, Hevc422, Hevc420, H264]
        );
        caps.hevc_444_10 = false;
        assert_eq!(caps.negotiate_video_codec(), Hevc422);
        caps.hevc_422 = false;
        assert_eq!(caps.negotiate_video_codec(), Hevc420);
    }

    #[test]
    fn negotiates_best_supported_codec() {
        let full = ClientCapabilitiesPacket {
            hevc_420: true,
            hevc_422: true,
            preferred_codec: CodecPreference::Auto,
            ..Default::default()
        };
        assert_eq!(full.negotiate_video_codec(), VideoCodec::Hevc422);

        let auto_420_only = ClientCapabilitiesPacket {
            hevc_420: true,
            hevc_422: false,
            preferred_codec: CodecPreference::Auto,
            ..Default::default()
        };
        assert_eq!(auto_420_only.negotiate_video_codec(), VideoCodec::Hevc420);

        let explicit_420 = ClientCapabilitiesPacket {
            hevc_420: true,
            hevc_422: true,
            preferred_codec: CodecPreference::Hevc420,
            ..Default::default()
        };
        assert_eq!(explicit_420.negotiate_video_codec(), VideoCodec::Hevc420);

        let opt_in_422 = ClientCapabilitiesPacket {
            hevc_420: true,
            hevc_422: true,
            preferred_codec: CodecPreference::Hevc422,
            ..Default::default()
        };
        assert_eq!(opt_in_422.negotiate_video_codec(), VideoCodec::Hevc422);

        let hevc_only = ClientCapabilitiesPacket {
            hevc_420: true,
            hevc_422: false,
            preferred_codec: CodecPreference::Hevc422,
            ..Default::default()
        };
        assert_eq!(hevc_only.negotiate_video_codec(), VideoCodec::Hevc420);

        let h264_only = ClientCapabilitiesPacket {
            hevc_420: false,
            hevc_422: false,
            preferred_codec: CodecPreference::Auto,
            ..Default::default()
        };
        assert_eq!(h264_only.negotiate_video_codec(), VideoCodec::H264);
    }

    #[test]
    fn truncates_clipboard_text_at_utf8_char_boundary() {
        let text = "a你好😀b";
        assert_eq!(truncate_utf8_at_char_boundary(text, 0), "");
        assert_eq!(truncate_utf8_at_char_boundary(text, 1), "a");
        assert_eq!(truncate_utf8_at_char_boundary(text, 2), "a");
        assert_eq!(truncate_utf8_at_char_boundary(text, 4), "a你");
        assert_eq!(truncate_utf8_at_char_boundary(text, 9), "a你好");
        assert_eq!(truncate_utf8_at_char_boundary(text, 11), "a你好😀");
        assert_eq!(truncate_utf8_at_char_boundary(text, 100), text);
    }
}
