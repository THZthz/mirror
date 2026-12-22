export { MirrorClient, type ClientStatsSnapshot, type MirrorClientOptions } from "./client";
export { MirrorVideoDecoder, type DecoderCallbacks } from "./decoder";
export {
  InputCaptureController,
  normalizeClientPoint,
  type InputCaptureOptions,
  type NormalizedPoint,
} from "./input";
export {
  COMMON_HEADER_LEN,
  DECODE_ACK_LEN,
  decodeServerMessage,
  decodeVideoFramePacket,
  encodeDecodeAck,
  encodeHeartbeatPing,
  encodeHeartbeatPong,
  encodeInputEvent,
  encodeKeyFrameRequest,
  encodeSetQualityPreset,
  FLAG_CODEC_CONFIG,
  FLAG_KEYFRAME,
  HEARTBEAT_LEN,
  MessageType,
  PROTOCOL_VERSION,
  STREAM_INFO_HEADER_LEN,
  VIDEO_FRAME_HEADER_LEN,
  type ClientInputEvent,
  type QualityPresetWire,
  type ServerMessage,
  type StreamInfoPacket,
  type VideoFramePacket,
} from "./protocol";
