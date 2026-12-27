export const PROTOCOL_VERSION = 1;
export const COMMON_HEADER_LEN = 4;
export const VIDEO_FRAME_HEADER_LEN = 16;
export const DECODE_ACK_LEN = 16;
export const HEARTBEAT_LEN = 12;
export const SELECT_DISPLAY_LEN = 8;
export const STREAM_INFO_HEADER_LEN = 24;
export const PIPELINE_METRICS_HEADER_LEN = 24;
export const CLIPBOARD_IMAGE_READY_LEN = 16;
export const CURSOR_SHAPE_HEADER_LEN = 20;
export const CURSOR_STATE_LEN = 12;
export const VIDEO_TOKEN_LEN = 16;
export const MAX_CURSOR_BYTES = 64 * 1024;
export const MAX_CURSOR_DIMENSION = 128;
export const CURSOR_CACHE_SIZE = 32;
const MIN_PNG_BYTES = 8 + 25 + 12 + 12; // Signature, IHDR, IDAT framing and IEND.

export const FLAG_KEYFRAME = 0x01;
export const FLAG_CODEC_CONFIG = 0x02;

export const CAP_FLAG_HEVC_420 = 0x01;
export const CAP_FLAG_HEVC_422 = 0x02;
// Protocol v1 permanently reserves 0x04. It conveys no video capability.
export const CAP_FLAG_HEVC_444_10 = 0x08;
export const CAP_FLAG_HEVC_MAIN10 = 0x10;
export const CAP_FLAG_HEVC_444_8 = 0x20;
export const ACK_FLAG_CLIENT_PRESSURE = 0x01;

const INPUT_SUBTYPE_MOUSE_MOVE = 0x01;
const INPUT_SUBTYPE_MOUSE_BUTTON = 0x02;
const INPUT_SUBTYPE_MOUSE_WHEEL = 0x03;
const INPUT_SUBTYPE_KEY = 0x04;
const INPUT_SUBTYPE_UNICODE_TEXT = 0x05;
const INPUT_SUBTYPE_RELEASE_ALL_MODIFIERS = 0x06;
const INPUT_FLAG_PRESSED = 0x01;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const MessageType = {
  VideoFrame: 0x01,
  DecodeAck: 0x02,
  KeyFrameRequest: 0x03,
  StreamInfo: 0x04,
  SetQualityPreset: 0x05,
  ClientCapabilities: 0x06,
  SetResolutionScale: 0x07,
  DisplayList: 0x08,
  SelectDisplay: 0x09,
  ClipboardText: 0x0c,
  ClipboardImageReady: 0x0d,
  InputEvent: 0x10,
  SetConnectionProfile: 0x11,
  SetTargetFps: 0x12,
  PipelineMetrics: 0x13,
  SetCursorMode: 0x14,
  CursorShape: 0x15,
  CursorState: 0x16,
  VideoChannelOffer: 0x17,
  AttachVideoChannel: 0x18,
  VideoChannelAttached: 0x19,
  HeartbeatPing: 0x20,
  HeartbeatPong: 0x21,
} as const;

export const CURSOR_MODES = ["embedded", "local"] as const;
export type CursorMode = (typeof CURSOR_MODES)[number];
export const CSS_CURSORS = [
  "default", "text", "pointer", "grab", "grabbing", "crosshair",
  "ew-resize", "ns-resize", "nwse-resize", "nesw-resize", "not-allowed", "none",
] as const;

export interface CursorShape {
  shapeId: bigint;
  width: number;
  height: number;
  hotspotX: number;
  hotspotY: number;
  pngBytes: Uint8Array;
}

export interface CursorState {
  visible: boolean;
  cssKind: number;
  shapeId: bigint;
}

// Indices are the protocol's unsigned profile identifiers.
export const CONNECTION_PROFILES = ["tunnel", "wifi-lan", "wired-lan", "direct"] as const;
export type ConnectionProfile = (typeof CONNECTION_PROFILES)[number];
export const TARGET_FPS_OPTIONS = [60, 90, 120] as const;
export type TargetFps = (typeof TARGET_FPS_OPTIONS)[number];

export type QualityPresetWire = "low" | "medium" | "high";
const VIDEO_CODECS = ["h264", "hevc_420", "hevc_422", "hevc_main10", "hevc_444"] as const;
export type VideoCodecWire = typeof VIDEO_CODECS[number];
export type CodecPreferenceWire = "auto" | VideoCodecWire;
export type ResolutionScaleWire = 100 | 75 | 50;

export interface VideoFramePacket {
  seq: number;
  timestampUs: bigint;
  keyframe: boolean;
  codecConfig: boolean;
  payload: Uint8Array;
}

export interface StreamInfoPacket {
  codec: VideoCodecWire;
  scaleFactor: number;
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
  maxBitrateKbps: number;
  codecString: string;
}

export interface PipelineMetricsPacket {
  profile: ConnectionProfile;
  targetFps: number;
  avgBitrateKbps: number;
  maxBitrateKbps: number;
  encodeUs: number;
  queueUs: number;
  capturePixelFormat: string;
}

export interface DisplayInfo {
  id: number;
  name: string;
  pixel_width: number;
  pixel_height: number;
  logical_width: number;
  logical_height: number;
  scale_factor: number;
  is_main: boolean;
}

export interface DisplayListPacket {
  activeIndex: number;
  displays: DisplayInfo[];
}

export interface ClientCapabilitiesPacket {
  hevc420: boolean;
  hevc422: boolean;
  hevcMain10: boolean;
  hevc444TenBit: boolean;
  hevc444EightBit: boolean;
  preferredCodec: CodecPreferenceWire;
}

export type ServerMessage =
  | { type: "video_channel_offer"; token: Uint8Array }
  | { type: "video_channel_attached" }
  | ({ type: "cursor_shape" } & CursorShape)
  | ({ type: "cursor_state" } & CursorState)
  | { type: "video_frame"; packet: VideoFramePacket }
  | { type: "stream_info"; info: StreamInfoPacket }
  | { type: "pipeline_metrics"; metrics: PipelineMetricsPacket }
  | { type: "display_list"; list: DisplayListPacket }
  | { type: "clipboard_text"; text: string }
  | { type: "clipboard_image_ready"; imageId: bigint; byteLen: number }
  | { type: "heartbeat_ping"; timestampMs: bigint }
  | { type: "heartbeat_pong"; timestampMs: bigint };

export type ClientInputEvent =
  | { type: "mouse_move"; x: number; y: number }
  | { type: "mouse_button"; button: number; pressed: boolean; x: number; y: number }
  | { type: "mouse_wheel"; dx: number; dy: number }
  | { type: "key"; code: string; pressed: boolean }
  | { type: "unicode_text"; text: string }
  | { type: "release_all_modifiers" };

export function decodeVideoFramePacket(buffer: ArrayBuffer): VideoFramePacket {
  if (buffer.byteLength < VIDEO_FRAME_HEADER_LEN) {
    throw new Error(`Truncated video packet: ${buffer.byteLength} bytes`);
  }
  const view = new DataView(buffer);
  const version = view.getUint8(0);
  if (version !== PROTOCOL_VERSION) {
    throw new Error(`Unsupported protocol version: ${version}`);
  }
  const msgType = view.getUint8(1);
  if (msgType !== MessageType.VideoFrame) {
    throw new Error(`Unexpected message type: 0x${msgType.toString(16)}`);
  }
  const flags = view.getUint8(2);
  const seq = view.getUint32(4, false);
  const timestampUs = view.getBigUint64(8, false);
  const payload = new Uint8Array(buffer, VIDEO_FRAME_HEADER_LEN);

  return {
    seq,
    timestampUs,
    keyframe: (flags & FLAG_KEYFRAME) !== 0,
    codecConfig: (flags & FLAG_CODEC_CONFIG) !== 0,
    payload,
  };
}

export function decodeServerMessage(buffer: ArrayBuffer): ServerMessage {
  if (buffer.byteLength < COMMON_HEADER_LEN) {
    throw new Error(`Truncated packet: ${buffer.byteLength} bytes`);
  }
  const view = new DataView(buffer);
  const version = view.getUint8(0);
  if (version !== PROTOCOL_VERSION) {
    throw new Error(`Unsupported protocol version: ${version}`);
  }
  const msgType = view.getUint8(1);

  switch (msgType) {
    case MessageType.VideoChannelAttached:
      if (buffer.byteLength !== COMMON_HEADER_LEN || view.getUint16(2) !== 0) {
        throw new Error("Invalid video attachment confirmation");
      }
      return { type: "video_channel_attached" };

    case MessageType.VideoChannelOffer:
      return { type: "video_channel_offer", token: decodeVideoToken(buffer, msgType) };

    case MessageType.VideoFrame:
      return { type: "video_frame", packet: decodeVideoFramePacket(buffer) };

    case MessageType.StreamInfo: {
      if (buffer.byteLength < STREAM_INFO_HEADER_LEN) {
        throw new Error(`Truncated StreamInfo packet: ${buffer.byteLength} bytes`);
      }
      const codecId = view.getUint8(2);
      const codec = VIDEO_CODECS[codecId];
      if (!codec) throw new Error(`Invalid StreamInfo codec ${codecId}`);
      const scaleFactor = view.getUint8(3);
      const width = view.getUint32(4, false);
      const height = view.getUint32(8, false);
      const fps = view.getUint32(12, false);
      const bitrateKbps = view.getUint32(16, false);
      const maxBitrateKbps = view.getUint32(20, false);
      const codecString = textDecoder.decode(new Uint8Array(buffer, STREAM_INFO_HEADER_LEN));
      return {
        type: "stream_info",
        info: {
          codec,
          scaleFactor,
          width,
          height,
          fps,
          bitrateKbps,
          maxBitrateKbps,
          codecString,
        },
      };
    }

    case MessageType.CursorShape: {
      const length = buffer.byteLength - CURSOR_SHAPE_HEADER_LEN;
      if (length < MIN_PNG_BYTES || length > MAX_CURSOR_BYTES || view.getUint16(2) !== 0) {
        throw new Error("Invalid CursorShape header or payload length");
      }
      const shapeId = view.getBigUint64(4);
      const width = view.getUint16(12);
      const height = view.getUint16(14);
      const hotspotX = view.getUint16(16);
      const hotspotY = view.getUint16(18);
      const pngBytes = new Uint8Array(buffer, CURSOR_SHAPE_HEADER_LEN);
      const png = new DataView(buffer, CURSOR_SHAPE_HEADER_LEN);
      // Check the PNG signature, IHDR dimensions and IEND before creating a data URL.
      if (shapeId === 0n || width > MAX_CURSOR_DIMENSION || height > MAX_CURSOR_DIMENSION ||
          hotspotX >= width || hotspotY >= height ||
          png.getBigUint64(0) !== 0x89504e470d0a1a0an ||
          png.getUint32(8) !== 13 || png.getUint32(12) !== 0x49484452 ||
          png.getUint32(16) !== width || png.getUint32(20) !== height ||
          png.getUint32(length - 12) !== 0 || png.getBigUint64(length - 8) !== 0x49454e44ae426082n) {
        throw new Error("Invalid CursorShape image or hotspot");
      }
      return { type: "cursor_shape", shapeId, width, height, hotspotX, hotspotY, pngBytes };
    }

    case MessageType.CursorState: {
      if (buffer.byteLength !== CURSOR_STATE_LEN ||
          view.getUint8(2) > 1 || view.getUint8(3) >= CSS_CURSORS.length) {
        throw new Error("Invalid CursorState");
      }
      return {
        type: "cursor_state",
        visible: view.getUint8(2) === 1,
        cssKind: view.getUint8(3),
        shapeId: view.getBigUint64(4),
      };
    }

    case MessageType.PipelineMetrics: {
      const tagLength = buffer.byteLength - PIPELINE_METRICS_HEADER_LEN;
      if (tagLength < 1 || tagLength > 16) {
        throw new Error("Invalid PipelineMetrics length");
      }
      const profile = CONNECTION_PROFILES[view.getUint8(2)];
      const tag = new Uint8Array(buffer, PIPELINE_METRICS_HEADER_LEN);
      if (!profile || tag.some((byte) => byte < 0x21 || byte > 0x7e)) {
        throw new Error("Invalid PipelineMetrics profile or pixel format");
      }
      return {
        type: "pipeline_metrics",
        metrics: {
          profile,
          targetFps: view.getUint16(4, false),
          avgBitrateKbps: view.getUint32(8, false),
          maxBitrateKbps: view.getUint32(12, false),
          encodeUs: view.getUint32(16, false),
          queueUs: view.getUint32(20, false),
          capturePixelFormat: textDecoder.decode(tag),
        },
      };
    }

    case MessageType.DisplayList: {
      const activeIndex = view.getUint8(2);
      const jsonText = textDecoder.decode(new Uint8Array(buffer, COMMON_HEADER_LEN));
      const displays = JSON.parse(jsonText) as DisplayInfo[];
      return {
        type: "display_list",
        list: { activeIndex, displays },
      };
    }

    case MessageType.ClipboardText: {
      const text = textDecoder.decode(new Uint8Array(buffer, COMMON_HEADER_LEN));
      return { type: "clipboard_text", text };
    }

    case MessageType.ClipboardImageReady: {
      if (buffer.byteLength < CLIPBOARD_IMAGE_READY_LEN) {
        throw new Error(`Truncated ClipboardImageReady: ${buffer.byteLength} bytes`);
      }
      return {
        type: "clipboard_image_ready",
        imageId: view.getBigUint64(4, false),
        byteLen: view.getUint32(12, false),
      };
    }

    case MessageType.HeartbeatPing: {
      if (buffer.byteLength < HEARTBEAT_LEN) {
        throw new Error(`Truncated HeartbeatPing: ${buffer.byteLength} bytes`);
      }
      return { type: "heartbeat_ping", timestampMs: view.getBigUint64(4, false) };
    }

    case MessageType.HeartbeatPong: {
      if (buffer.byteLength < HEARTBEAT_LEN) {
        throw new Error(`Truncated HeartbeatPong: ${buffer.byteLength} bytes`);
      }
      return { type: "heartbeat_pong", timestampMs: view.getBigUint64(4, false) };
    }

    default:
      throw new Error(`Unexpected server message type: 0x${msgType.toString(16)}`);
  }
}

type VideoHandshake = typeof MessageType.VideoChannelOffer | typeof MessageType.AttachVideoChannel;

function decodeVideoToken(buffer: ArrayBuffer, kind: VideoHandshake): Uint8Array {
  const bytes = new Uint8Array(buffer);
  if (bytes.length !== COMMON_HEADER_LEN + VIDEO_TOKEN_LEN ||
      bytes[0] !== PROTOCOL_VERSION || bytes[1] !== kind || bytes[2] !== 0 || bytes[3] !== 0) {
    throw new Error("Invalid video channel handshake");
  }
  return bytes.subarray(COMMON_HEADER_LEN);
}

function encodeVideoToken(kind: VideoHandshake, token: Uint8Array): ArrayBuffer {
  if (token.length !== VIDEO_TOKEN_LEN) throw new RangeError("Invalid video token length");
  const bytes = new Uint8Array(COMMON_HEADER_LEN + VIDEO_TOKEN_LEN);
  bytes.set([PROTOCOL_VERSION, kind]);
  bytes.set(token, COMMON_HEADER_LEN);
  return bytes.buffer;
}

export function encodeVideoChannelOffer(token: Uint8Array): ArrayBuffer {
  return encodeVideoToken(MessageType.VideoChannelOffer, token);
}

export function encodeAttachVideoChannel(token: Uint8Array): ArrayBuffer {
  return encodeVideoToken(MessageType.AttachVideoChannel, token);
}

export function decodeAttachVideoChannel(buffer: ArrayBuffer): Uint8Array {
  return decodeVideoToken(buffer, MessageType.AttachVideoChannel);
}

export function encodeDecodeAck(seq: number, timestampUs: bigint, clientPressure = false): ArrayBuffer {
  const buf = new ArrayBuffer(DECODE_ACK_LEN);
  const view = new DataView(buf);
  view.setUint8(0, PROTOCOL_VERSION);
  view.setUint8(1, MessageType.DecodeAck);
  view.setUint8(2, clientPressure ? ACK_FLAG_CLIENT_PRESSURE : 0);
  view.setUint8(3, 0);
  view.setUint32(4, seq >>> 0, false);
  view.setBigUint64(8, timestampUs, false);
  return buf;
}

export function encodeKeyFrameRequest(): ArrayBuffer {
  const buf = new ArrayBuffer(COMMON_HEADER_LEN);
  const view = new DataView(buf);
  view.setUint8(0, PROTOCOL_VERSION);
  view.setUint8(1, MessageType.KeyFrameRequest);
  view.setUint8(2, 0);
  view.setUint8(3, 0);
  return buf;
}

export function encodeSetConnectionProfile(profile: ConnectionProfile): ArrayBuffer {
  const id = CONNECTION_PROFILES.indexOf(profile);
  if (id < 0) throw new RangeError("Unknown connection profile");
  return new Uint8Array([PROTOCOL_VERSION, MessageType.SetConnectionProfile, id, 0]).buffer;
}

export function encodeSetCursorMode(mode: CursorMode): ArrayBuffer {
  const id = CURSOR_MODES.indexOf(mode);
  if (id < 0) throw new RangeError("Invalid cursor mode");
  return new Uint8Array([PROTOCOL_VERSION, MessageType.SetCursorMode, id, 0]).buffer;
}

export function encodeCursorShape(shape: CursorShape): ArrayBuffer {
  const buf = new ArrayBuffer(CURSOR_SHAPE_HEADER_LEN + shape.pngBytes.byteLength);
  const view = new DataView(buf);
  view.setUint8(0, PROTOCOL_VERSION);
  view.setUint8(1, MessageType.CursorShape);
  view.setBigUint64(4, shape.shapeId);
  view.setUint16(12, shape.width);
  view.setUint16(14, shape.height);
  view.setUint16(16, shape.hotspotX);
  view.setUint16(18, shape.hotspotY);
  new Uint8Array(buf, CURSOR_SHAPE_HEADER_LEN).set(shape.pngBytes);
  return buf;
}

export function encodeCursorState(state: CursorState): ArrayBuffer {
  const buf = new ArrayBuffer(CURSOR_STATE_LEN);
  const view = new DataView(buf);
  view.setUint8(0, PROTOCOL_VERSION);
  view.setUint8(1, MessageType.CursorState);
  view.setUint8(2, Number(state.visible));
  view.setUint8(3, state.cssKind);
  view.setBigUint64(4, state.shapeId);
  return buf;
}

export function encodeSetTargetFps(fps: number): ArrayBuffer {
  if (!Number.isInteger(fps) || fps < 1 || fps > 240) throw new RangeError("Invalid target FPS");
  const buf = new ArrayBuffer(COMMON_HEADER_LEN);
  const view = new DataView(buf);
  view.setUint8(0, PROTOCOL_VERSION);
  view.setUint8(1, MessageType.SetTargetFps);
  view.setUint16(2, fps, false);
  return buf;
}

export function encodeSetQualityPreset(preset: QualityPresetWire): ArrayBuffer {
  const buf = new ArrayBuffer(COMMON_HEADER_LEN);
  const view = new DataView(buf);
  view.setUint8(0, PROTOCOL_VERSION);
  view.setUint8(1, MessageType.SetQualityPreset);
  view.setUint8(2, preset === "low" ? 0 : preset === "high" ? 2 : 1);
  view.setUint8(3, 0);
  return buf;
}

export function encodeClientCapabilities(caps: ClientCapabilitiesPacket): ArrayBuffer {
  const buf = new ArrayBuffer(COMMON_HEADER_LEN);
  const view = new DataView(buf);
  let flags = 0;
  if (caps.hevc420) flags |= CAP_FLAG_HEVC_420;
  if (caps.hevc422) flags |= CAP_FLAG_HEVC_422;
  if (caps.hevcMain10) flags |= CAP_FLAG_HEVC_MAIN10;
  if (caps.hevc444TenBit) flags |= CAP_FLAG_HEVC_444_10;
  if (caps.hevc444EightBit) flags |= CAP_FLAG_HEVC_444_8;
  const prefWire = caps.preferredCodec === "auto" ? 0 : VIDEO_CODECS.indexOf(caps.preferredCodec) + 1;
  view.setUint8(0, PROTOCOL_VERSION);
  view.setUint8(1, MessageType.ClientCapabilities);
  view.setUint8(2, flags);
  view.setUint8(3, prefWire);
  return buf;
}

export function encodeSetResolutionScale(scale: ResolutionScaleWire): ArrayBuffer {
  const buf = new ArrayBuffer(COMMON_HEADER_LEN);
  const view = new DataView(buf);
  view.setUint8(0, PROTOCOL_VERSION);
  view.setUint8(1, MessageType.SetResolutionScale);
  view.setUint8(2, scale);
  view.setUint8(3, 0);
  return buf;
}

export function encodeSelectDisplay(displayId: number): ArrayBuffer {
  const buf = new ArrayBuffer(SELECT_DISPLAY_LEN);
  const view = new DataView(buf);
  view.setUint8(0, PROTOCOL_VERSION);
  view.setUint8(1, MessageType.SelectDisplay);
  view.setUint8(2, 0);
  view.setUint8(3, 0);
  view.setUint32(4, displayId >>> 0, false);
  return buf;
}

export function encodeClipboardText(text: string): ArrayBuffer {
  const encoded = textEncoder.encode(text);
  const buf = new ArrayBuffer(COMMON_HEADER_LEN + encoded.byteLength);
  const view = new DataView(buf);
  view.setUint8(0, PROTOCOL_VERSION);
  view.setUint8(1, MessageType.ClipboardText);
  view.setUint8(2, 0);
  view.setUint8(3, 0);
  new Uint8Array(buf, COMMON_HEADER_LEN).set(encoded);
  return buf;
}

export function encodeClipboardImageReady(imageId: bigint, byteLen: number): ArrayBuffer {
  const buf = new ArrayBuffer(CLIPBOARD_IMAGE_READY_LEN);
  const view = new DataView(buf);
  view.setUint8(0, PROTOCOL_VERSION);
  view.setUint8(1, MessageType.ClipboardImageReady);
  view.setUint8(2, 0);
  view.setUint8(3, 0);
  view.setBigUint64(4, imageId, false);
  view.setUint32(12, byteLen >>> 0, false);
  return buf;
}

export function encodeHeartbeatPing(timestampMs: bigint): ArrayBuffer {
  return encodeHeartbeat(MessageType.HeartbeatPing, timestampMs);
}

export function encodeHeartbeatPong(timestampMs: bigint): ArrayBuffer {
  return encodeHeartbeat(MessageType.HeartbeatPong, timestampMs);
}

function encodeHeartbeat(type: number, timestampMs: bigint): ArrayBuffer {
  const buf = new ArrayBuffer(HEARTBEAT_LEN);
  const view = new DataView(buf);
  view.setUint8(0, PROTOCOL_VERSION);
  view.setUint8(1, type);
  view.setUint8(2, 0);
  view.setUint8(3, 0);
  view.setBigUint64(4, timestampMs, false);
  return buf;
}

export function encodeInputEvent(event: ClientInputEvent): ArrayBuffer {
  switch (event.type) {
    case "mouse_move": {
      const buf = new ArrayBuffer(COMMON_HEADER_LEN + 8);
      const view = new DataView(buf);
      view.setUint8(0, PROTOCOL_VERSION);
      view.setUint8(1, MessageType.InputEvent);
      view.setUint8(2, INPUT_SUBTYPE_MOUSE_MOVE);
      view.setUint8(3, 0);
      view.setFloat32(4, event.x, false);
      view.setFloat32(8, event.y, false);
      return buf;
    }
    case "mouse_button": {
      const buf = new ArrayBuffer(COMMON_HEADER_LEN + 9);
      const view = new DataView(buf);
      view.setUint8(0, PROTOCOL_VERSION);
      view.setUint8(1, MessageType.InputEvent);
      view.setUint8(2, INPUT_SUBTYPE_MOUSE_BUTTON);
      view.setUint8(3, event.pressed ? INPUT_FLAG_PRESSED : 0);
      view.setUint8(4, event.button & 0xff);
      view.setFloat32(5, event.x, false);
      view.setFloat32(9, event.y, false);
      return buf;
    }
    case "mouse_wheel": {
      const buf = new ArrayBuffer(COMMON_HEADER_LEN + 8);
      const view = new DataView(buf);
      view.setUint8(0, PROTOCOL_VERSION);
      view.setUint8(1, MessageType.InputEvent);
      view.setUint8(2, INPUT_SUBTYPE_MOUSE_WHEEL);
      view.setUint8(3, 0);
      view.setFloat32(4, event.dx, false);
      view.setFloat32(8, event.dy, false);
      return buf;
    }
    case "key": {
      const encoded = textEncoder.encode(event.code);
      const buf = new ArrayBuffer(COMMON_HEADER_LEN + encoded.byteLength);
      const view = new DataView(buf);
      view.setUint8(0, PROTOCOL_VERSION);
      view.setUint8(1, MessageType.InputEvent);
      view.setUint8(2, INPUT_SUBTYPE_KEY);
      view.setUint8(3, event.pressed ? INPUT_FLAG_PRESSED : 0);
      new Uint8Array(buf, COMMON_HEADER_LEN).set(encoded);
      return buf;
    }
    case "unicode_text": {
      const encoded = textEncoder.encode(event.text);
      const buf = new ArrayBuffer(COMMON_HEADER_LEN + encoded.byteLength);
      const view = new DataView(buf);
      view.setUint8(0, PROTOCOL_VERSION);
      view.setUint8(1, MessageType.InputEvent);
      view.setUint8(2, INPUT_SUBTYPE_UNICODE_TEXT);
      view.setUint8(3, 0);
      new Uint8Array(buf, COMMON_HEADER_LEN).set(encoded);
      return buf;
    }
    case "release_all_modifiers": {
      const buf = new ArrayBuffer(COMMON_HEADER_LEN);
      const view = new DataView(buf);
      view.setUint8(0, PROTOCOL_VERSION);
      view.setUint8(1, MessageType.InputEvent);
      view.setUint8(2, INPUT_SUBTYPE_RELEASE_ALL_MODIFIERS);
      view.setUint8(3, 0);
      return buf;
    }
  }
}
