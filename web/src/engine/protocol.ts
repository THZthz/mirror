export const PROTOCOL_VERSION = 1;
export const COMMON_HEADER_LEN = 4;
export const VIDEO_FRAME_HEADER_LEN = 16;
export const DECODE_ACK_LEN = 16;
export const HEARTBEAT_LEN = 12;
export const STREAM_INFO_HEADER_LEN = 24;

export const FLAG_KEYFRAME = 0x01;
export const FLAG_CODEC_CONFIG = 0x02;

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
  InputEvent: 0x10,
  HeartbeatPing: 0x20,
  HeartbeatPong: 0x21,
} as const;

export type QualityPresetWire = "low" | "medium" | "high";

export interface VideoFramePacket {
  seq: number;
  timestampUs: bigint;
  keyframe: boolean;
  codecConfig: boolean;
  payload: Uint8Array;
}

export interface StreamInfoPacket {
  codec: "h264" | "hevc";
  scaleFactor: number;
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
  maxBitrateKbps: number;
  codecString: string;
}

export type ServerMessage =
  | { type: "video_frame"; packet: VideoFramePacket }
  | { type: "stream_info"; info: StreamInfoPacket }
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
    case MessageType.VideoFrame:
      return { type: "video_frame", packet: decodeVideoFramePacket(buffer) };

    case MessageType.StreamInfo: {
      if (buffer.byteLength < STREAM_INFO_HEADER_LEN) {
        throw new Error(`Truncated StreamInfo packet: ${buffer.byteLength} bytes`);
      }
      const codecId = view.getUint8(2);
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
          codec: codecId === 1 ? "hevc" : "h264",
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

export function encodeDecodeAck(seq: number, timestampUs: bigint): ArrayBuffer {
  const buf = new ArrayBuffer(DECODE_ACK_LEN);
  const view = new DataView(buf);
  view.setUint8(0, PROTOCOL_VERSION);
  view.setUint8(1, MessageType.DecodeAck);
  view.setUint8(2, 0);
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

export function encodeSetQualityPreset(preset: QualityPresetWire): ArrayBuffer {
  const buf = new ArrayBuffer(COMMON_HEADER_LEN);
  const view = new DataView(buf);
  view.setUint8(0, PROTOCOL_VERSION);
  view.setUint8(1, MessageType.SetQualityPreset);
  view.setUint8(2, preset === "low" ? 0 : preset === "high" ? 2 : 1);
  view.setUint8(3, 0);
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
