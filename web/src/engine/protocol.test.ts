import { describe, expect, it } from "vitest";
import {
  AUDIO_FRAME_HEADER_LEN,
  CAP_FLAG_HEVC_420,
  CAP_FLAG_HEVC_422,
  CAP_FLAG_OPUS_AUDIO,
  decodeAudioFramePacket,
  decodeServerMessage,
  decodeVideoFramePacket,
  encodeClientCapabilities,
  encodeClipboardImageReady,
  encodeClipboardText,
  encodeDecodeAck,
  encodeHeartbeatPing,
  encodeHeartbeatPong,
  encodeInputEvent,
  encodeKeyFrameRequest,
  encodeSelectDisplay,
  encodeSetAudioEnabled,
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

  it("decodes StreamInfo, DisplayList, AudioFrame, ClipboardText, and Heartbeat messages", () => {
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

    // AudioFrame
    const opusPayload = new Uint8Array([0xfc, 0x01, 0x02, 0x03]);
    const audioBuf = new ArrayBuffer(AUDIO_FRAME_HEADER_LEN + opusPayload.length);
    const audioView = new DataView(audioBuf);
    audioView.setUint8(0, PROTOCOL_VERSION);
    audioView.setUint8(1, MessageType.AudioFrame);
    audioView.setUint8(2, 2);
    audioView.setUint8(3, 48);
    audioView.setUint32(4, 9, false);
    audioView.setBigUint64(8, 20_000n, false);
    new Uint8Array(audioBuf, AUDIO_FRAME_HEADER_LEN).set(opusPayload);
    const decodedAudio = decodeAudioFramePacket(audioBuf);
    expect(decodedAudio.channels).toBe(2);
    expect(decodedAudio.sampleRateKhz).toBe(48);
    expect(decodedAudio.seq).toBe(9);
    expect(decodedAudio.timestampUs).toBe(20_000n);
    expect(Array.from(decodedAudio.payload)).toEqual([0xfc, 0x01, 0x02, 0x03]);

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

  it("encodes control, capability, scaling, display, audio, and input packets", () => {
    const ack = new DataView(encodeDecodeAck(77, 888_888n));
    expect(ack.getUint8(0)).toBe(PROTOCOL_VERSION);
    expect(ack.getUint8(1)).toBe(MessageType.DecodeAck);
    expect(ack.getUint32(4, false)).toBe(77);
    expect(ack.getBigUint64(8, false)).toBe(888_888n);

    const kf = new Uint8Array(encodeKeyFrameRequest());
    expect(Array.from(kf)).toEqual([PROTOCOL_VERSION, MessageType.KeyFrameRequest, 0, 0]);

    const high = new Uint8Array(encodeSetQualityPreset("high"));
    expect(Array.from(high)).toEqual([PROTOCOL_VERSION, MessageType.SetQualityPreset, 2, 0]);

    const caps = new Uint8Array(
      encodeClientCapabilities({
        hevc420: true,
        hevc422: true,
        opusAudio: true,
        preferredCodec: "hevc_422",
      }),
    );
    expect(Array.from(caps)).toEqual([
      PROTOCOL_VERSION,
      MessageType.ClientCapabilities,
      CAP_FLAG_HEVC_420 | CAP_FLAG_HEVC_422 | CAP_FLAG_OPUS_AUDIO,
      3,
    ]);

    const scale75 = new Uint8Array(encodeSetResolutionScale(75));
    expect(Array.from(scale75)).toEqual([PROTOCOL_VERSION, MessageType.SetResolutionScale, 75, 0]);

    const selDisp = new DataView(encodeSelectDisplay(42));
    expect(selDisp.getUint8(1)).toBe(MessageType.SelectDisplay);
    expect(selDisp.getUint32(4, false)).toBe(42);

    const audioOn = new Uint8Array(encodeSetAudioEnabled(true));
    expect(Array.from(audioOn)).toEqual([PROTOCOL_VERSION, MessageType.SetAudioEnabled, 1, 0]);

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
      qualityPreset: null,
      resolutionScale: 100,
    });

    useMirrorStore.getState().setQualityPreset("medium");
    useMirrorStore.getState().setResolutionScale(75);
    expect(getReconnectSyncPreferences(useMirrorStore.getState())).toEqual({
      qualityPreset: "medium",
      resolutionScale: 75,
    });
  });
});
