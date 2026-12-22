export const PROTOCOL_VERSION = 1;
export const VIDEO_FRAME_HEADER_LEN = 16;
export const FLAG_KEYFRAME = 0x01;
export const FLAG_CODEC_CONFIG = 0x02;

export const MessageType = {
  VideoFrame: 0x01,
  DecodeAck: 0x02,
  KeyFrameRequest: 0x03,
  InputEvent: 0x10,
  HeartbeatPing: 0x20,
  HeartbeatPong: 0x21,
} as const;

export interface VideoFramePacket {
  seq: number;
  timestampUs: bigint;
  keyframe: boolean;
  codecConfig: boolean;
  payload: Uint8Array;
}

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
