use bytes::{Buf, BufMut, Bytes, BytesMut};
use thiserror::Error;

use crate::config::QualityPreset;
use crate::encode::VideoCodec;
use crate::input::InputEvent;

pub const PROTOCOL_VERSION: u8 = 1;

/// Common binary message header: version (1) + msg_type (1) + flags/arg (1) + reserved (1).
pub const COMMON_HEADER_LEN: usize = 4;

/// Fixed header size for binary video frames:
/// version (1) + msg_type (1) + flags (1) + reserved (1) + seq (4) + timestamp_us (8) = 16 bytes
pub const VIDEO_FRAME_HEADER_LEN: usize = 16;

/// Fixed length for DecodeAck packets: common header (4) + seq (4) + timestamp_us (8) = 16 bytes.
pub const DECODE_ACK_LEN: usize = 16;

/// Fixed length for HeartbeatPing / HeartbeatPong packets: common header (4) + timestamp_ms (8) = 12 bytes.
pub const HEARTBEAT_LEN: usize = 12;

/// Fixed header size for StreamInfo packets before the UTF-8 codec string:
/// common header (4) + width (4) + height (4) + fps (4) + bitrate_kbps (4) + max_bitrate_kbps (4) = 24 bytes.
pub const STREAM_INFO_HEADER_LEN: usize = 24;

pub const FLAG_KEYFRAME: u8 = 0x01;
pub const FLAG_CODEC_CONFIG: u8 = 0x02;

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
    InputEvent = 0x10,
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
            0x10 => Ok(Self::InputEvent),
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
    #[error("invalid codec identifier: {0}")]
    InvalidCodec(u8),
    #[error("invalid UTF-8 payload")]
    InvalidUtf8,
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
        let mut flags = 0u8;
        if self.keyframe {
            flags |= FLAG_KEYFRAME;
        }
        if self.codec_config {
            flags |= FLAG_CODEC_CONFIG;
        }
        buf.put_u8(PROTOCOL_VERSION);
        buf.put_u8(MessageType::VideoFrame as u8);
        buf.put_u8(flags);
        buf.put_u8(0);
        buf.put_u32(self.seq);
        buf.put_u64(self.timestamp_us);
        buf.put_slice(&self.payload);
        buf.freeze()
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

#[derive(Debug, Clone, PartialEq)]
pub enum WireMessage {
    VideoFrame(VideoFramePacket),
    DecodeAck(DecodeAckPacket),
    KeyFrameRequest,
    StreamInfo(StreamInfoPacket),
    SetQualityPreset(QualityPreset),
    InputEvent(InputEvent),
    HeartbeatPing { timestamp_ms: u64 },
    HeartbeatPong { timestamp_ms: u64 },
}

impl WireMessage {
    pub fn encode(&self) -> Bytes {
        match self {
            Self::VideoFrame(pkt) => pkt.encode(),
            Self::DecodeAck(ack) => {
                let mut buf = BytesMut::with_capacity(DECODE_ACK_LEN);
                buf.put_u8(PROTOCOL_VERSION);
                buf.put_u8(MessageType::DecodeAck as u8);
                buf.put_u8(0);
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
                buf.put_u8(match info.codec {
                    VideoCodec::H264 => 0,
                    VideoCodec::Hevc => 1,
                });
                buf.put_u8(info.scale_factor);
                buf.put_u32(info.width);
                buf.put_u32(info.height);
                buf.put_u32(info.fps);
                buf.put_u32(info.bitrate_kbps);
                buf.put_u32(info.max_bitrate_kbps);
                buf.put_slice(codec_bytes);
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
            MessageType::DecodeAck => {
                if data.len() < DECODE_ACK_LEN {
                    return Err(ProtocolError::Truncated {
                        expected: DECODE_ACK_LEN,
                        actual: data.len(),
                    });
                }
                data.advance(COMMON_HEADER_LEN);
                let seq = data.get_u32();
                let timestamp_us = data.get_u64();
                Ok(Self::DecodeAck(DecodeAckPacket { seq, timestamp_us }))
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
                let codec = match codec_id {
                    0 => VideoCodec::H264,
                    1 => VideoCodec::Hevc,
                    other => return Err(ProtocolError::InvalidCodec(other)),
                };
                let scale_factor = data.get_u8();
                let width = data.get_u32();
                let height = data.get_u32();
                let fps = data.get_u32();
                let bitrate_kbps = data.get_u32();
                let max_bitrate_kbps = data.get_u32();
                let codec_string =
                    std::str::from_utf8(&data).map_err(|_| ProtocolError::InvalidUtf8)?;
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
            MessageType::SetQualityPreset => {
                let raw_preset = data[2];
                let preset = QualityPreset::from_wire(raw_preset)
                    .ok_or(ProtocolError::InvalidQualityPreset(raw_preset))?;
                Ok(Self::SetQualityPreset(preset))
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
        fn malformed_packets_never_panic(raw in proptest::collection::vec(any::<u8>(), 0..96)) {
            let bytes = Bytes::from(raw);
            let _ = VideoFramePacket::decode(bytes.clone());
            let _ = WireMessage::decode(bytes);
        }

        #[test]
        fn decode_ack_and_heartbeat_roundtrip(
            seq in any::<u32>(),
            timestamp_us in any::<u64>(),
            timestamp_ms in any::<u64>(),
        ) {
            let ack = WireMessage::DecodeAck(DecodeAckPacket { seq, timestamp_us });
            prop_assert_eq!(WireMessage::decode(ack.encode()).unwrap(), ack);

            let ping = WireMessage::HeartbeatPing { timestamp_ms };
            prop_assert_eq!(WireMessage::decode(ping.encode()).unwrap(), ping);

            let pong = WireMessage::HeartbeatPong { timestamp_ms };
            prop_assert_eq!(WireMessage::decode(pong.encode()).unwrap(), pong);
        }
    }

    #[test]
    fn control_and_input_messages_roundtrip() {
        let messages = vec![
            WireMessage::KeyFrameRequest,
            WireMessage::SetQualityPreset(QualityPreset::Low),
            WireMessage::SetQualityPreset(QualityPreset::Medium),
            WireMessage::SetQualityPreset(QualityPreset::High),
            WireMessage::StreamInfo(StreamInfoPacket {
                codec: VideoCodec::H264,
                scale_factor: 2,
                width: 3024,
                height: 1964,
                fps: 60,
                bitrate_kbps: 9_000,
                max_bitrate_kbps: 17_000,
                codec_string: "avc1.640033".into(),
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
}
