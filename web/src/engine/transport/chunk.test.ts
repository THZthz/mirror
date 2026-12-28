import { describe, expect, it } from "vitest";
import { encodeClipboardText, encodeKeyFrameRequest, MessageType, VIDEO_FRAME_HEADER_LEN } from "../protocol";
import { chunkMessage, ChunkReassembler, MAX_CHUNK_PAYLOAD, MAX_MESSAGE_BYTES } from "./chunk";

describe("ordered DataChannel framing", () => {
  it("matches the Rust keyframe request bytes and accepts a view with an offset", () => {
    const request = encodeKeyFrameRequest();
    const [frame] = chunkMessage(0x01234567, request);
    const bytes = [0x4d, 1, 1, 0x23, 0x45, 0x67, 0, 0, 0, 1, 1, 3, 0, 0];
    expect([...new Uint8Array(frame)]).toEqual(bytes);
    const view = new Uint8Array([42, ...bytes, 42]).subarray(1, -1);
    expect(new ChunkReassembler().push(view)).toEqual(request);
  });

  it("starts at any id, wraps to zero and rejects repeated or skipped ids", () => {
    const rx = new ChunkReassembler();
    const payload = encodeKeyFrameRequest();
    for (const id of [0xffffffff, 0]) {
      expect(rx.push(chunkMessage(id, payload)[0])).toEqual(payload);
    }
    for (const id of [0, 2]) {
      expect(() => rx.push(chunkMessage(id, payload)[0])).toThrow(/duplicate/);
    }
  });

  it("encodes both bytes of the chunk index and count", () => {
    const payload = new Uint8Array(MAX_CHUNK_PAYLOAD * 256 + 1);
    payload[payload.length - 1] = 42;
    const frames = chunkMessage(0xffffffff, payload);
    expect([...new Uint8Array(frames[256])]).toEqual([0x4d, 1, 255, 255, 255, 255, 1, 0, 1, 1, 42]);
    const rx = new ChunkReassembler(payload.length);
    for (const frame of frames.slice(0, -1)) expect(rx.push(frame)).toBeNull();
    expect(rx.push(frames[256])).toEqual(payload.buffer);
    const request = encodeKeyFrameRequest();
    expect(rx.push(chunkMessage(0, request)[0])).toEqual(request);
  });

  it("reassembles a large keyframe, 1 MiB of clipboard text and exact chunk multiples", () => {
    const video = new Uint8Array(VIDEO_FRAME_HEADER_LEN + 300 * 1024);
    video.set([1, MessageType.VideoFrame, 3, 0]);
    for (let i = VIDEO_FRAME_HEADER_LEN; i < video.length; i++) video[i] = i;
    const clipboard = encodeClipboardText("x".repeat(1024 * 1024));
    const rx = new ChunkReassembler();
    for (const [id, payload] of [
      video.buffer, clipboard, new ArrayBuffer(MAX_CHUNK_PAYLOAD * 2), new ArrayBuffer(MAX_CHUNK_PAYLOAD),
    ].entries()) {
      const frames = chunkMessage(id, payload);
      expect(frames).toHaveLength(Math.ceil(payload.byteLength / 16374));
      for (const [index, frame] of frames.entries()) {
        const header = new DataView(frame);
        expect(header.getUint32(2)).toBe(id);
        expect(header.getUint16(6)).toBe(index);
        expect(header.getUint16(8)).toBe(frames.length);
        if (index + 1 < frames.length) {
          expect(frame.byteLength).toBe(16384);
          expect(rx.push(frame)).toBeNull();
        } else {
          expect(rx.push(frame)).toEqual(payload);
        }
      }
    }
  });

  it("rejects empty, truncated, noncanonical and oversized chunks", () => {
    const [valid] = chunkMessage(0, new Uint8Array([1]));
    const rejects = (frame: ArrayBuffer) => expect(() => new ChunkReassembler().push(frame)).toThrow(/invalid chunk/);
    for (let len = 0; len <= 10; len++) rejects(valid.slice(0, len));
    for (const [offset, value] of [[0, 0], [1, 2], [7, 1], [9, 0], [9, 2]]) {
      const bad = valid.slice(0);
      new DataView(bad).setUint8(offset, value);
      rejects(bad);
    }
    const oversized = new Uint8Array(16385);
    oversized.set(new Uint8Array(valid));
    rejects(oversized.buffer);
  });

  it("rejects interleaving, duplicates, missing chunks and count changes", () => {
    const payload = new Uint8Array(MAX_CHUNK_PAYLOAD * 3);
    const [first, second, last] = chunkMessage(1, payload);
    const rx = new ChunkReassembler();
    expect(() => rx.push(second)).toThrow(/skipped/);
    expect(rx.push(first)).toBeNull();
    const changed = second.slice(0);
    new DataView(changed).setUint16(8, 2);
    for (const bad of [first, last, chunkMessage(2, payload)[0], changed]) {
      expect(() => rx.push(bad)).toThrow(/interleaved/);
    }
  });

  it("bounds messages by advertised count and actual final size, even with a larger channel limit", () => {
    expect(chunkMessage(0, new ArrayBuffer(0))).toEqual([]);
    expect(chunkMessage(0, new ArrayBuffer(MAX_MESSAGE_BYTES + 1))).toEqual([]);
    const [first, last] = chunkMessage(0, new Uint8Array(MAX_CHUNK_PAYLOAD + 2));
    expect(() => new ChunkReassembler(MAX_CHUNK_PAYLOAD).push(first)).toThrow(/exceeds/);
    const rx = new ChunkReassembler(MAX_CHUNK_PAYLOAD + 1);
    expect(rx.push(first)).toBeNull();
    expect(() => rx.push(last)).toThrow(/exceeds/);
    new DataView(first).setUint16(8, Math.ceil(64 * 1024 * 1024 / 16374) + 1);
    expect(() => new ChunkReassembler(Infinity).push(first)).toThrow(/exceeds/);
  });
});
