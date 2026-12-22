use bytes::{Buf, BufMut, Bytes, BytesMut};
use thiserror::Error;

pub const PROTOCOL_VERSION: u8 = 1;

/// Fixed header size for binary video frames:
/// version (1) + msg_type (1) + flags (1) + reserved (1) + seq (4) + timestamp_us (8) = 16 bytes
pub const VIDEO_FRAME_HEADER_LEN: usize = 16;

pub const FLAG_KEYFRAME: u8 = 0x01;
pub const FLAG_CODEC_CONFIG: u8 = 0x02;

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MessageType {
    VideoFrame = 0x01,
    DecodeAck = 0x02,
    KeyFrameRequest = 0x03,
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
        fn malformed_packets_never_panic(raw in proptest::collection::vec(any::<u8>(), 0..64)) {
            let _ = VideoFramePacket::decode(Bytes::from(raw));
        }
    }
}
