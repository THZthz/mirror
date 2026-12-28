//! One binary data channel message per chunk. Integers are big-endian.
//! Both ordered channels have independent, wrapping message counters in each direction.
use bytes::{Buf, BufMut, Bytes, BytesMut};
use thiserror::Error;

const MAGIC: u8 = b'M';
const VERSION: u8 = 1;
const HEADER_LEN: usize = 10;
pub const MAX_CHUNK_PAYLOAD: usize = 16 * 1024 - HEADER_LEN;
/// Covers a full second of video at the highest profile's writer budget.
pub const MAX_MESSAGE_BYTES: usize = 64 * 1024 * 1024;

/// Split one encoded WireMessage. An empty result signals an invalid message length.
pub fn chunk_message(msg_id: u32, payload: &[u8]) -> Vec<Bytes> {
    if payload.is_empty() || payload.len() > MAX_MESSAGE_BYTES {
        return Vec::new();
    }
    let parts = payload.chunks(MAX_CHUNK_PAYLOAD);
    let count = parts.len() as u16;
    parts
        .enumerate()
        .map(|(index, part)| {
            let mut chunk = BytesMut::with_capacity(HEADER_LEN + part.len());
            chunk.put_u8(MAGIC);
            chunk.put_u8(VERSION);
            chunk.put_u32(msg_id);
            chunk.put_u16(index as u16);
            chunk.put_u16(count);
            chunk.put_slice(part);
            chunk.freeze()
        })
        .collect()
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ChunkError {
    #[error("invalid chunk header or payload length")]
    InvalidChunk,
    #[error("chunked message exceeds channel limit")]
    TooLarge,
    #[error("duplicate, skipped or interleaved chunk")]
    OutOfOrder,
}

/// Ordered delivery allows exactly one in-flight message per channel. Allocate only
/// for bytes actually received. A protocol error is fatal to the channel.
pub struct ChunkReassembler {
    limit: usize,
    expected_id: Option<u32>,
    next_index: u16,
    count: u16,
    pending: BytesMut,
}

impl Default for ChunkReassembler {
    fn default() -> Self {
        Self::new(MAX_MESSAGE_BYTES)
    }
}

impl ChunkReassembler {
    pub fn new(limit: usize) -> Self {
        Self {
            limit: limit.min(MAX_MESSAGE_BYTES),
            expected_id: None,
            next_index: 0,
            count: 0,
            pending: BytesMut::new(),
        }
    }

    pub fn push(&mut self, mut chunk: Bytes) -> Result<Option<Bytes>, ChunkError> {
        if chunk.len() <= HEADER_LEN || chunk.get_u8() != MAGIC || chunk.get_u8() != VERSION {
            return Err(ChunkError::InvalidChunk);
        }
        let id = chunk.get_u32();
        let index = chunk.get_u16();
        let count = chunk.get_u16();
        if index >= count
            || chunk.len() > MAX_CHUNK_PAYLOAD
            || (index + 1 < count && chunk.len() != MAX_CHUNK_PAYLOAD)
        {
            return Err(ChunkError::InvalidChunk);
        }
        if usize::from(count) > self.limit.div_ceil(MAX_CHUNK_PAYLOAD)
            || self.pending.len() + chunk.len() > self.limit
        {
            return Err(ChunkError::TooLarge);
        }
        if self.expected_id.is_some_and(|expected| id != expected)
            || index != self.next_index
            || (index > 0 && count != self.count)
        {
            return Err(ChunkError::OutOfOrder);
        }
        if index + 1 < count {
            self.expected_id = Some(id);
            self.next_index += 1;
            self.count = count;
            self.pending.extend_from_slice(&chunk);
            return Ok(None);
        }
        self.expected_id = Some(id.wrapping_add(1));
        self.next_index = 0;
        if index == 0 {
            return Ok(Some(chunk));
        }
        self.pending.extend_from_slice(&chunk);
        Ok(Some(std::mem::take(&mut self.pending).freeze()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{MAX_CLIPBOARD_BYTES, VideoFramePacket, WireMessage};

    #[test]
    fn single_chunk_has_stable_bytes_and_counter_wraps() {
        let chunks = chunk_message(0x01234567, &WireMessage::KeyFrameRequest.encode());
        assert_eq!(
            &chunks[0][..],
            &[0x4d, 1, 0x01, 0x23, 0x45, 0x67, 0, 0, 0, 1, 1, 3, 0, 0]
        );
        let mut rx = ChunkReassembler::default();
        for id in [u32::MAX, 0] {
            let mut chunks = chunk_message(id, b"hi");
            assert_eq!(rx.push(chunks.pop().unwrap()).unwrap().unwrap(), &b"hi"[..]);
        }
        assert_eq!(
            rx.push(chunk_message(0, b"hi").remove(0)),
            Err(ChunkError::OutOfOrder)
        );
    }

    #[test]
    fn round_trips_large_idr_and_full_clipboard() {
        let mut rx = ChunkReassembler::default();
        let idr = WireMessage::VideoFrame(VideoFramePacket {
            seq: 12,
            timestamp_us: 12345,
            keyframe: true,
            codec_config: true,
            payload: (0..300 * 1024).map(|i| i as u8).collect(),
        });
        let clipboard = WireMessage::ClipboardText("x".repeat(MAX_CLIPBOARD_BYTES));
        for (id, msg) in [idr, clipboard].into_iter().enumerate() {
            let wire = msg.encode();
            let mut chunks = chunk_message(id as u32, &wire);
            let last = chunks.pop().unwrap();
            assert!(chunks.len() > 16);
            for chunk in chunks {
                assert_eq!(chunk.len(), 16 * 1024);
                assert_eq!(rx.push(chunk), Ok(None));
            }
            let result = rx.push(last).unwrap().unwrap();
            assert_eq!(result, wire);
            assert_eq!(WireMessage::decode(result).unwrap(), msg);
        }
    }

    #[test]
    fn rejects_bad_headers_and_noncanonical_lengths() {
        let valid = chunk_message(0, b"x").remove(0);
        for len in 0..=HEADER_LEN {
            assert_eq!(
                ChunkReassembler::default().push(valid.slice(..len)),
                Err(ChunkError::InvalidChunk)
            );
        }
        for (offset, value) in [(0, 0), (1, 2), (7, 1), (9, 0), (9, 2)] {
            let mut bad = valid.to_vec();
            bad[offset] = value;
            assert_eq!(
                ChunkReassembler::default().push(bad.into()),
                Err(ChunkError::InvalidChunk)
            );
        }
        let mut bad = valid.to_vec();
        bad.resize(16 * 1024 + 1, 0);
        assert_eq!(
            ChunkReassembler::default().push(bad.into()),
            Err(ChunkError::InvalidChunk)
        );
    }

    #[test]
    fn rejects_interleaving_duplicates_and_count_changes() {
        let data = vec![9; 3 * MAX_CHUNK_PAYLOAD];
        let parts = chunk_message(1, &data);
        let mut rx = ChunkReassembler::default();
        assert_eq!(rx.push(parts[1].clone()), Err(ChunkError::OutOfOrder));
        assert_eq!(rx.push(parts[0].clone()), Ok(None));
        assert_eq!(rx.push(parts[0].clone()), Err(ChunkError::OutOfOrder));
        assert_eq!(rx.push(parts[2].clone()), Err(ChunkError::OutOfOrder));
        assert_eq!(
            rx.push(chunk_message(2, &data).remove(0)),
            Err(ChunkError::OutOfOrder)
        );
        let mut changed = parts[1].to_vec();
        changed[9] = 2;
        assert_eq!(rx.push(changed.into()), Err(ChunkError::OutOfOrder));
    }

    #[test]
    fn bounds_message_size_from_count_and_final_bytes() {
        assert!(chunk_message(1, &[]).is_empty());
        assert!(chunk_message(1, &vec![0; MAX_MESSAGE_BYTES + 1]).is_empty());
        let chunks = chunk_message(1, &vec![1; MAX_CHUNK_PAYLOAD + 2]);
        let mut rx = ChunkReassembler::new(MAX_CHUNK_PAYLOAD);
        assert_eq!(rx.push(chunks[0].clone()), Err(ChunkError::TooLarge));
        let mut rx = ChunkReassembler::new(MAX_CHUNK_PAYLOAD + 1);
        assert_eq!(rx.push(chunks[0].clone()), Ok(None));
        assert_eq!(rx.push(chunks[1].clone()), Err(ChunkError::TooLarge));
    }
}
