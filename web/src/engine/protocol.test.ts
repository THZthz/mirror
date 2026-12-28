import { describe, expect, it } from "vitest";
import {
  CAP_FLAG_HEVC_420,
  CAP_FLAG_HEVC_422,
  CSS_CURSORS,
  CURSOR_SHAPE_HEADER_LEN,
  MAX_CURSOR_BYTES,
  decodeAttachVideoChannel,
  decodeServerMessage,
  decodeVideoFramePacket,
  encodeAttachVideoChannel,
  encodeVideoChannelOffer,
  encodeClientCapabilities,
  encodeClipboardImageReady,
  encodeClipboardText,
  encodeCursorShape,
  encodeCursorState,
  encodeDecodeAck,
  encodeHeartbeatPing,
  encodeHeartbeatPong,
  encodeInputEvent,
  encodeKeyFrameRequest,
  encodeSelectDisplay,
  encodeSetConnectionProfile,
  encodeSetCursorMode,
  encodeSetTargetFps,
  encodeSetQualityPreset,
  encodeSetResolutionScale,
  FLAG_KEYFRAME,
  MessageType,
  PROTOCOL_VERSION,
  STREAM_INFO_HEADER_LEN,
  VIDEO_FRAME_HEADER_LEN,
} from "./protocol";
import { normalizeClientPoint } from "./input";
import { detectDefaultModifierMode, isRemoteCommandCode, remapKeyboardCode, resolveModifierMode } from "./keymap";
import { getReconnectSyncPreferences, useMirrorStore } from "../store/useMirrorStore";

describe("video channel handshake", () => {
  const token = Uint8Array.from({ length: 16 }, (_, i) => i);
  it("matches the offer and attachment wire layouts in both directions", () => {
    const offer = encodeVideoChannelOffer(token);
    expect([...new Uint8Array(offer)]).toEqual([1, 0x17, 0, 0, ...token]);
    expect(decodeServerMessage(offer)).toEqual({ type: "video_channel_offer", token });
    const attach = encodeAttachVideoChannel(token);
    expect([...new Uint8Array(attach)]).toEqual([1, 0x18, 0, 0, ...token]);
    expect(decodeAttachVideoChannel(attach)).toEqual(token);
    expect(() => decodeServerMessage(attach)).toThrow();
    expect(() => decodeAttachVideoChannel(offer)).toThrow();
  });

  it("accepts only an exact video attachment confirmation", () => {
    expect(decodeServerMessage(new Uint8Array([1, 0x19, 0, 0]).buffer)).toEqual({ type: "video_channel_attached" });
    for (const data of [[1, 0x19, 1, 0], [1, 0x19, 0, 0, 0]]) {
      expect(() => decodeServerMessage(new Uint8Array(data).buffer)).toThrow();
    }
  });

  it("rejects malformed headers and short or oversized tokens", () => {
    for (const [encode, decode] of [
      [encodeVideoChannelOffer, decodeServerMessage],
      [encodeAttachVideoChannel, decodeAttachVideoChannel],
    ] as const) {
      const packet = encode(token);
      for (const index of [0, 2, 3]) {
        const invalid = new Uint8Array(packet.slice(0));
        invalid[index] ^= 1;
        expect(() => decode(invalid.buffer)).toThrow();
      }
      for (const size of [0, 15, 17]) {
        expect(() => encode(new Uint8Array(size))).toThrow();
        const bytes = new Uint8Array(4 + size);
        bytes.set(new Uint8Array(packet, 0, 4));
        expect(() => decode(bytes.buffer)).toThrow();
      }
    }
  });
});

describe("cursor protocol", () => {
  const shape = {
    shapeId: 0xfedcba9876543210n, width: 3, height: 2, hotspotX: 2, hotspotY: 1,
    pngBytes: Uint8Array.from(atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAE0lEQVR4nGNgYGD4//8/A5wCkgBKyQj40phRjQAAAABJRU5ErkJggg==",
    ), (c) => c.charCodeAt(0)),
  };

  it("encodes only known modes and rejects client controls as server messages", () => {
    expect([...new Uint8Array(encodeSetCursorMode("embedded"))]).toEqual([1, 0x14, 0, 0]);
    expect([...new Uint8Array(encodeSetCursorMode("local"))]).toEqual([1, 0x14, 1, 0]);
    expect(() => encodeSetCursorMode("other" as "local")).toThrow(RangeError);
    expect(() => decodeServerMessage(encodeSetCursorMode("local"))).toThrow();
  });

  it("roundtrips big-endian shape IDs, logical hotspots, visibility and all CSS kinds", () => {
    const encoded = encodeCursorShape(shape);
    expect([...new Uint8Array(encoded, 0, CURSOR_SHAPE_HEADER_LEN)]).toEqual([
      1, 0x15, 0, 0, 254, 220, 186, 152, 118, 84, 50, 16, 0, 3, 0, 2, 0, 2, 0, 1,
    ]);
    expect(decodeServerMessage(encoded)).toEqual({ type: "cursor_shape", ...shape });
    for (const visible of [true, false]) {
      const state = { visible, shapeId: shape.shapeId, cssKind: 0 };
      expect([...new Uint8Array(encodeCursorState(state))]).toEqual([
        1, 0x16, Number(visible), 0, 254, 220, 186, 152, 118, 84, 50, 16,
      ]);
      expect(decodeServerMessage(encodeCursorState(state))).toEqual({ type: "cursor_state", ...state });
      CSS_CURSORS.forEach((_, cssKind) => {
        const keyword = { visible, cssKind, shapeId: 0n };
        expect(decodeServerMessage(encodeCursorState(keyword))).toEqual({ type: "cursor_state", ...keyword });
      });
    }
  });

  it("rejects truncated, malformed and oversized packets", () => {
    const state = encodeCursorState({ visible: true, cssKind: 0, shapeId: 0n });
    const image = encodeCursorShape({ ...shape, shapeId: 1n });
    for (const buffer of [state, image]) {
      for (let len = 0; len < buffer.byteLength; len++) {
        expect(() => decodeServerMessage(buffer.slice(0, len))).toThrow();
      }
      const extra = new Uint8Array([...new Uint8Array(buffer), 0]);
      expect(() => decodeServerMessage(extra.buffer)).toThrow();
    }
    const reject = (buffer: ArrayBuffer, index: number, byte: number) => {
      const copy = buffer.slice(0);
      new Uint8Array(copy)[index] = byte;
      expect(() => decodeServerMessage(copy)).toThrow();
    };
    reject(state, 2, 2);
    reject(state, 3, 12);
    for (const [index, byte] of [
      [2, 1], [3, 1], [11, 0], [13, 0], [15, 0], [13, 129], [15, 129],
      [17, 3], [19, 2], [20, 0], [39, 1], [43, 1],
    ]) reject(image, index, byte);
    const oversized = new Uint8Array(CURSOR_SHAPE_HEADER_LEN + MAX_CURSOR_BYTES + 1);
    oversized.set(new Uint8Array(image));
    expect(() => decodeServerMessage(oversized.buffer)).toThrow(/length/);
  });
});

describe("mirror engine protocol", () => {
  it("encodes profile IDs and big-endian frame rate controls", () => {
    (["tunnel", "wifi-lan", "wired-lan", "direct"] as const).forEach((profile, id) => {
      expect([...new Uint8Array(encodeSetConnectionProfile(profile))]).toEqual([1, 0x11, id, 0]);
    });
    for (const fps of [60, 90, 120, 240]) {
      expect([...new Uint8Array(encodeSetTargetFps(fps))]).toEqual([1, 0x12, 0, fps]);
    }
    for (const invalid of [0, 1.25, NaN, -1, 241]) {
      expect(() => encodeSetTargetFps(invalid)).toThrow(RangeError);
    }
  });

  it("reads the server metrics layout and rejects malformed tags and profiles", () => {
    const bytes = new Uint8Array([
      1, 0x13, 3, 0, 0, 120, 0, 0, 0, 1, 251, 208, 0, 3, 52, 80,
      0, 0, 4, 226, 0, 0, 0, 75, 108, 49, 48, 114,
    ]);
    expect(decodeServerMessage(bytes.buffer)).toEqual({
      type: "pipeline_metrics",
      metrics: {
        profile: "direct", targetFps: 120, avgBitrateKbps: 130000, maxBitrateKbps: 210000,
        encodeUs: 1250, queueUs: 75, capturePixelFormat: "l10r",
      },
    });
    for (let len = 0; len <= 24; ++len) {
      expect(() => decodeServerMessage(bytes.slice(0, len).buffer)).toThrow();
    }
    for (const tag of [[0], [255], Array(17).fill(65)]) {
      const invalid = new Uint8Array([...bytes.slice(0, 24), ...tag]);
      expect(() => decodeServerMessage(invalid.buffer)).toThrow();
    }
    bytes[2] = 4;
    expect(() => decodeServerMessage(bytes.buffer)).toThrow();
  });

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

  it.each([
    ["hevc_main10", 3, 0x10, 4],
    ["hevc_444", 4, 0x20, 5],
    ["hevc_444", 4, 0x08, 5],
  ] as const)("maps %s to its stream ID, capability bit and preference", (codec, id, flag, preference) => {
    const info = new Uint8Array(STREAM_INFO_HEADER_LEN);
    info.set([PROTOCOL_VERSION, MessageType.StreamInfo, id, 1]);
    expect(decodeServerMessage(info.buffer)).toMatchObject({ info: { codec } });
    const caps = encodeClientCapabilities({
      hevc420: false, hevc422: false,
      hevcMain10: codec === "hevc_main10", hevc444TenBit: flag === 0x08,
      hevc444EightBit: flag === 0x20, preferredCodec: codec,
    });
    expect([...new Uint8Array(caps)]).toEqual([PROTOCOL_VERSION, MessageType.ClientCapabilities, flag, preference]);
  });

  it("keeps the reserved v1 capability distinct from Main10", () => {
    const bytes = new Uint8Array(encodeClientCapabilities({
      hevc420: false, hevc422: false, hevcMain10: true,
      hevc444TenBit: false, hevc444EightBit: false, preferredCodec: "auto",
    }));
    expect([...bytes]).toEqual([1, 6, 0x10, 0]);
    expect([...bytes]).not.toEqual([1, 6, 0x04, 0]);
  });

  it("decodes stream info, display lists, clipboard updates, and heartbeats", () => {
    const codec = new TextEncoder().encode("hvc1.4.10.L120.90");
    const buf = new ArrayBuffer(STREAM_INFO_HEADER_LEN + codec.byteLength);
    const view = new DataView(buf);
    view.setUint8(0, PROTOCOL_VERSION);
    view.setUint8(1, MessageType.StreamInfo);
    view.setUint8(2, 2); // hevc_422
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
        codec: "hevc_422",
        scaleFactor: 2,
        width: 3024,
        height: 1964,
        fps: 60,
        bitrateKbps: 9000,
        maxBitrateKbps: 17000,
        codecString: "hvc1.4.10.L120.90",
      },
    });

    // DisplayList
    const displaysJson = new TextEncoder().encode(
      JSON.stringify([
        {
          id: 1,
          name: "Main",
          pixel_width: 3024,
          pixel_height: 1964,
          logical_width: 1512,
          logical_height: 982,
          scale_factor: 2,
          is_main: true,
        },
      ]),
    );
    const dispBuf = new ArrayBuffer(4 + displaysJson.byteLength);
    const dispView = new DataView(dispBuf);
    dispView.setUint8(0, PROTOCOL_VERSION);
    dispView.setUint8(1, MessageType.DisplayList);
    dispView.setUint8(2, 0);
    dispView.setUint8(3, 1);
    new Uint8Array(dispBuf, 4).set(displaysJson);
    const dispMsg = decodeServerMessage(dispBuf);
    expect(dispMsg.type).toBe("display_list");
    if (dispMsg.type === "display_list") {
      expect(dispMsg.list.activeIndex).toBe(0);
      expect(dispMsg.list.displays[0]?.name).toBe("Main");
    }

    // ClipboardText roundtrip
    const clipMsg = decodeServerMessage(encodeClipboardText("hello 你好"));
    expect(clipMsg).toEqual({ type: "clipboard_text", text: "hello 你好" });

    // ClipboardImageReady roundtrip
    const clipImgMsg = decodeServerMessage(encodeClipboardImageReady(7n, 65536));
    expect(clipImgMsg).toEqual({
      type: "clipboard_image_ready",
      imageId: 7n,
      byteLen: 65536,
    });

    const ping = decodeServerMessage(encodeHeartbeatPing(999_123n));
    expect(ping).toEqual({ type: "heartbeat_ping", timestampMs: 999_123n });

    const pong = decodeServerMessage(encodeHeartbeatPong(999_123n));
    expect(pong).toEqual({ type: "heartbeat_pong", timestampMs: 999_123n });
  });

  it("encodes control, capability, scaling, display, and input packets", () => {
    const ack = new DataView(encodeDecodeAck(77, 888_888n));
    expect(ack.getUint8(0)).toBe(PROTOCOL_VERSION);
    expect(ack.getUint8(1)).toBe(MessageType.DecodeAck);
    expect(ack.getUint32(4, false)).toBe(77);
    expect(ack.getBigUint64(8, false)).toBe(888_888n);

    expect(ack.getUint8(2)).toBe(0);
    const pressure = new DataView(encodeDecodeAck(77, 888_888n, true));
    expect(pressure.byteLength).toBe(16);
    expect(pressure.getUint8(2)).toBe(1);
    expect(pressure.getUint8(3)).toBe(0);
    expect(pressure.getUint32(4)).toBe(77);
    expect(pressure.getBigUint64(8)).toBe(888_888n);

    const kf = new Uint8Array(encodeKeyFrameRequest());
    expect(Array.from(kf)).toEqual([PROTOCOL_VERSION, MessageType.KeyFrameRequest, 0, 0]);

    const high = new Uint8Array(encodeSetQualityPreset("high"));
    expect(Array.from(high)).toEqual([PROTOCOL_VERSION, MessageType.SetQualityPreset, 2, 0]);

    const caps = new Uint8Array(
      encodeClientCapabilities({
        hevc420: true,
        hevc422: true,
        hevcMain10: false,
        hevc444TenBit: false,
        hevc444EightBit: false,
        preferredCodec: "hevc_422",
      }),
    );
    expect(Array.from(caps)).toEqual([
      PROTOCOL_VERSION,
      MessageType.ClientCapabilities,
      CAP_FLAG_HEVC_420 | CAP_FLAG_HEVC_422,
      3,
    ]);

    const scale75 = new Uint8Array(encodeSetResolutionScale(75));
    expect(Array.from(scale75)).toEqual([PROTOCOL_VERSION, MessageType.SetResolutionScale, 75, 0]);

    const selDisp = new DataView(encodeSelectDisplay(42));
    expect(selDisp.getUint8(1)).toBe(MessageType.SelectDisplay);
    expect(selDisp.getUint32(4, false)).toBe(42);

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

  it("remaps Windows/Linux modifier keys cleanly and detects OS defaults", () => {
    expect(detectDefaultModifierMode("MacIntel")).toBe("passthrough");
    expect(detectDefaultModifierMode("Win32")).toBe("win_ctrl_to_cmd");
    expect(detectDefaultModifierMode("Linux x86_64")).toBe("win_ctrl_to_cmd");
    expect(resolveModifierMode("auto", "Win32")).toBe("win_ctrl_to_cmd");

    expect(remapKeyboardCode("ControlLeft", "win_ctrl_to_cmd")).toBe("MetaLeft");
    expect(remapKeyboardCode("MetaLeft", "win_ctrl_to_cmd")).toBe("ControlLeft");
    expect(remapKeyboardCode("AltLeft", "win_ctrl_to_cmd")).toBe("AltLeft");

    expect(remapKeyboardCode("AltLeft", "win_alt_to_cmd")).toBe("MetaLeft");
    expect(remapKeyboardCode("MetaLeft", "win_alt_to_cmd")).toBe("AltLeft");
    expect(remapKeyboardCode("ControlLeft", "win_alt_to_cmd")).toBe("ControlLeft");

    expect(remapKeyboardCode("ControlLeft", "passthrough")).toBe("ControlLeft");
    expect(remapKeyboardCode("KeyC", "win_ctrl_to_cmd")).toBe("KeyC");
  });

  it("maps only left Ctrl to Command in the terminal preset", () => {
    const mode = resolveModifierMode("win_left_ctrl_to_cmd", "MacIntel");
    expect(mode).toBe("win_left_ctrl_to_cmd");
    for (const [physical, remote] of Object.entries({
      ControlLeft: "MetaLeft",
      ControlRight: "ControlRight",
      MetaLeft: "ControlLeft",
      MetaRight: "ControlRight",
      AltLeft: "AltLeft",
      AltRight: "AltRight",
      KeyC: "KeyC",
    })) {
      const mapped = remapKeyboardCode(physical, mode);
      expect(mapped).toBe(remote);
      expect(isRemoteCommandCode(mapped)).toBe(physical === "ControlLeft");
    }
  });

  it.each(["Left", "Right"])("normalizes OS%s before remapping and Command detection", (side) => {
    const alias = `OS${side}`;
    expect(isRemoteCommandCode(alias)).toBe(true);
    expect(remapKeyboardCode(alias, "passthrough")).toBe(`Meta${side}`);
    expect(isRemoteCommandCode(remapKeyboardCode(alias, "passthrough"))).toBe(true);
    expect(remapKeyboardCode(alias, "win_ctrl_to_cmd")).toBe(`Control${side}`);
    expect(remapKeyboardCode(alias, "win_left_ctrl_to_cmd")).toBe(`Control${side}`);
    expect(remapKeyboardCode(alias, "win_alt_to_cmd")).toBe(`Alt${side}`);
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
    store.setResolutionScale(75);
    store.setCodecPreference("hevc_420");
    store.setModifierMode("win_alt_to_cmd");
    store.updateStats({ fps: 60, rttMs: 12, width: 1920, height: 1080, videoCodec: "hevc_420" });

    const next = useMirrorStore.getState();
    expect(next.status).toBe("connecting");
    expect(next.qualityPreset).toBe("high");
    expect(next.resolutionScale).toBe(75);
    expect(next.codecPreference).toBe("hevc_420");
    expect(next.modifierMode).toBe("win_alt_to_cmd");
    expect(next.stats.fps).toBe(60);
    expect(next.stats.videoCodec).toBe("hevc_420");
  });

  it("skips syncing qualityPreset on initial connect until explicitly overridden", () => {
    useMirrorStore.setState({
      qualityPreset: "medium",
      qualityPresetOverridden: false,
      resolutionScale: 100,
    });
    expect(getReconnectSyncPreferences(useMirrorStore.getState())).toEqual({
      connectionProfile: null,
      targetFps: null,
      qualityPreset: null,
      resolutionScale: 100,
    });

    useMirrorStore.getState().setQualityPreset("medium");
    useMirrorStore.getState().setResolutionScale(75);
    expect(getReconnectSyncPreferences(useMirrorStore.getState())).toEqual({
      connectionProfile: null,
      targetFps: null,
      qualityPreset: "medium",
      resolutionScale: 75,
    });
  });
});
