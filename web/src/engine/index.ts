export { MirrorVideoDecoder } from "./decoder";
export { normalizeClientPoint, type NormalizedPoint } from "./input";
export {
  decodeVideoFramePacket,
  FLAG_CODEC_CONFIG,
  FLAG_KEYFRAME,
  MessageType,
  PROTOCOL_VERSION,
  VIDEO_FRAME_HEADER_LEN,
  type VideoFramePacket,
} from "./protocol";
