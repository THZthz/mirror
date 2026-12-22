import { describe, expect, it } from "vitest";
import {
  decodeVideoFramePacket,
  FLAG_KEYFRAME,
  MessageType,
  PROTOCOL_VERSION,
  VIDEO_FRAME_HEADER_LEN,
} from "./protocol";
import { normalizeClientPoint } from "./input";

describe("mirror engine protocol", () => {
  it("decodes a binary video frame header and payload", () => {
    const payload = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65]);
    const buf = new ArrayBuffer(VIDEO_FRAME_HEADER_LEN + payload.length);
    const view = new DataView(buf);
    view.setUint8(0, PROTOCOL_VERSION);
    view.setUint8(1, MessageType.VideoFrame);
    view.setUint8(2, FLAG_KEYFRAME);
    view.setUint8(3, 0);
    view.setUint32(4, 42, false);
    view.setBigUint64(8, 1_234_567n, false);
    new Uint8Array(buf, VIDEO_FRAME_HEADER_LEN).set(payload);

    const decoded = decodeVideoFramePacket(buf);
    expect(decoded.seq).toBe(42);
    expect(decoded.timestampUs).toBe(1_234_567n);
    expect(decoded.keyframe).toBe(true);
    expect(decoded.codecConfig).toBe(false);
    expect(Array.from(decoded.payload)).toEqual([0x00, 0x00, 0x00, 0x01, 0x65]);
  });

  it("clamps normalized pointer coordinates to [0, 1]", () => {
    const rect = { left: 100, top: 50, width: 1000, height: 500 };
    expect(normalizeClientPoint(600, 300, rect)).toEqual({ x: 0.5, y: 0.5 });
    expect(normalizeClientPoint(0, 9999, rect)).toEqual({ x: 0, y: 1 });
  });
});
