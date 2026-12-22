import { describe, expect, it } from "vitest";
import {
  decodeServerMessage,
  decodeVideoFramePacket,
  encodeDecodeAck,
  encodeHeartbeatPing,
  encodeHeartbeatPong,
  encodeInputEvent,
  encodeKeyFrameRequest,
  encodeSetQualityPreset,
  FLAG_KEYFRAME,
  MessageType,
  PROTOCOL_VERSION,
  STREAM_INFO_HEADER_LEN,
  VIDEO_FRAME_HEADER_LEN,
} from "./protocol";
import { normalizeClientPoint } from "./input";
import { useMirrorStore } from "../store/useMirrorStore";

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

  it("decodes StreamInfo and Heartbeat messages", () => {
    const codec = new TextEncoder().encode("avc1.640033");
    const buf = new ArrayBuffer(STREAM_INFO_HEADER_LEN + codec.byteLength);
    const view = new DataView(buf);
    view.setUint8(0, PROTOCOL_VERSION);
    view.setUint8(1, MessageType.StreamInfo);
    view.setUint8(2, 0);
    view.setUint8(3, 2);
    view.setUint32(4, 3024, false);
    view.setUint32(8, 1964, false);
    view.setUint32(12, 60, false);
    view.setUint32(16, 9000, false);
    view.setUint32(20, 17000, false);
    new Uint8Array(buf, STREAM_INFO_HEADER_LEN).set(codec);

    const parsed = decodeServerMessage(buf);
    expect(parsed).toEqual({
      type: "stream_info",
      info: {
        codec: "h264",
        scaleFactor: 2,
        width: 3024,
        height: 1964,
        fps: 60,
        bitrateKbps: 9000,
        maxBitrateKbps: 17000,
        codecString: "avc1.640033",
      },
    });

    const ping = decodeServerMessage(encodeHeartbeatPing(999_123n));
    expect(ping).toEqual({ type: "heartbeat_ping", timestampMs: 999_123n });

    const pong = decodeServerMessage(encodeHeartbeatPong(999_123n));
    expect(pong).toEqual({ type: "heartbeat_pong", timestampMs: 999_123n });
  });

  it("encodes control and input packets matching the binary wire layout", () => {
    const ack = new DataView(encodeDecodeAck(77, 888_888n));
    expect(ack.getUint8(0)).toBe(PROTOCOL_VERSION);
    expect(ack.getUint8(1)).toBe(MessageType.DecodeAck);
    expect(ack.getUint32(4, false)).toBe(77);
    expect(ack.getBigUint64(8, false)).toBe(888_888n);

    const kf = new Uint8Array(encodeKeyFrameRequest());
    expect(Array.from(kf)).toEqual([PROTOCOL_VERSION, MessageType.KeyFrameRequest, 0, 0]);

    const high = new Uint8Array(encodeSetQualityPreset("high"));
    expect(Array.from(high)).toEqual([PROTOCOL_VERSION, MessageType.SetQualityPreset, 2, 0]);

    const move = new DataView(encodeInputEvent({ type: "mouse_move", x: 0.25, y: 0.75 }));
    expect(move.getUint8(1)).toBe(MessageType.InputEvent);
    expect(move.getUint8(2)).toBe(0x01);
    expect(move.getFloat32(4, false)).toBeCloseTo(0.25);
    expect(move.getFloat32(8, false)).toBeCloseTo(0.75);

    const key = new Uint8Array(encodeInputEvent({ type: "key", code: "KeyA", pressed: true }));
    expect(key[1]).toBe(MessageType.InputEvent);
    expect(key[2]).toBe(0x04);
    expect(key[3]).toBe(0x01);
    expect(new TextDecoder().decode(key.subarray(4))).toBe("KeyA");

    const release = new Uint8Array(encodeInputEvent({ type: "release_all_modifiers" }));
    expect(Array.from(release)).toEqual([PROTOCOL_VERSION, MessageType.InputEvent, 0x06, 0]);
  });

  it("clamps normalized pointer coordinates to [0, 1]", () => {
    const rect = { left: 100, top: 50, width: 1000, height: 500 };
    expect(normalizeClientPoint(600, 300, rect)).toEqual({ x: 0.5, y: 0.5 });
    expect(normalizeClientPoint(0, 9999, rect)).toEqual({ x: 0, y: 1 });
  });

  it("updates zustand mirror store transitions cleanly", () => {
    const store = useMirrorStore.getState();
    store.setStatus("connecting");
    store.setQualityPreset("high");
    store.updateStats({ fps: 60, rttMs: 12, width: 1920, height: 1080 });

    const next = useMirrorStore.getState();
    expect(next.status).toBe("connecting");
    expect(next.qualityPreset).toBe("high");
    expect(next.stats.fps).toBe(60);
    expect(next.stats.rttMs).toBe(12);
    expect(next.stats.width).toBe(1920);
  });
});
