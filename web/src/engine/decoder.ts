import type { ConnectionProfile } from "./protocol";
import type { VideoRenderer } from "./renderer/types";

export interface DecoderCallbacks {
  onFrameRendered?: (
    width: number, height: number, timestampUs: number, decodedAt: number, renderMs: number, pressure: boolean,
  ) => void;
  onQueueReset?: (keyframeTimestamp: number) => void;
  onFrameSkipped?: (timestampUs: number, decodedAt: number) => void;
  onError?: (err: Error) => void;
}

export type DecodeResult = "decoded" | "waiting_for_keyframe" | "dropped_backpressure";

export interface ProbedVideoCapabilities {
  h264: boolean;
  hevc420: boolean;
  hevc422: boolean;
  hevcMain10: boolean;
  hevc444TenBit: boolean;
  hevc444EightBit: boolean;
}

const HD_PIXEL_THRESHOLD = 1920 * 1080;
const H264_PROBE_CODEC = "avc1.640033";
const DECODE_LIMITS: Record<ConnectionProfile, number> = {
  tunnel: 12,
  "wifi-lan": 6,
  "wired-lan": 4,
  direct: 3,
};

export function selectHevcProbeCodecs(width: number, height: number) {
  const level = width * height > HD_PIXEL_THRESHOLD ? "L153" : "L120";
  return {
    hevc420: `hvc1.1.6.${level}.B0`,
    hevcMain10: `hvc1.2.4.${level}.B0`,
    // RExt profile 4. The low bit of BD constrains chroma to 4:2:2.
    hevc422: `hvc1.4.10.${level}.BD.8`,
    hevc444TenBit: `hvc1.4.10.${level}.BC.8`,
    hevc444EightBit: `hvc1.4.10.${level}.BE.8`,
  };
}

/**
 * Framework-free WebCodecs VideoDecoder wrapper.
 * Guarantees VideoFrame.close() is called immediately after synchronous renderer submission
 * to prevent decoder stalls, and drops delta frames until a keyframe arrives after configure() or recovery.
 */
export class MirrorVideoDecoder {
  private decoder: VideoDecoder | null = null;
  private renderer: VideoRenderer;
  private callbacks: DecoderCallbacks;
  private waitingForKeyframe = true;
  private decodeLimit = DECODE_LIMITS.tunnel;
  private activeConfig: VideoDecoderConfig | null = null;
  private lastLoggedColorSpaceKey: string | null = null;

  constructor(renderer: VideoRenderer, callbacks: DecoderCallbacks = {}) {
    this.renderer = renderer;
    this.callbacks = callbacks;
  }

  setConnectionProfile(profile: ConnectionProfile): void {
    this.decodeLimit = DECODE_LIMITS[profile];
  }

  setRenderer(renderer: VideoRenderer): void {
    this.renderer = renderer;
  }

  static async isCodecSupported(
    codec: string,
    width = 1920,
    height = 1080,
  ): Promise<boolean> {
    if (typeof VideoDecoder === "undefined") {
      return false;
    }
    try {
      const support = await VideoDecoder.isConfigSupported({
        codec,
        codedWidth: width,
        codedHeight: height,
        optimizeForLatency: true,
        hardwareAcceleration: "prefer-hardware",
      });
      return Boolean(support.supported);
    } catch {
      return false;
    }
  }

  static async probeVideoCapabilities(
    width = 1920,
    height = 1080,
  ): Promise<ProbedVideoCapabilities> {
    const hevc = selectHevcProbeCodecs(width, height);
    const [h264, hevc420, hevc422, hevcMain10, tenBit444, eightBit444] = await Promise.all([
      MirrorVideoDecoder.isCodecSupported(H264_PROBE_CODEC, width, height),
      MirrorVideoDecoder.isCodecSupported(hevc.hevc420, width, height),
      MirrorVideoDecoder.isCodecSupported(hevc.hevc422, width, height),
      MirrorVideoDecoder.isCodecSupported(hevc.hevcMain10, width, height),
      MirrorVideoDecoder.isCodecSupported(hevc.hevc444TenBit, width, height),
      MirrorVideoDecoder.isCodecSupported(hevc.hevc444EightBit, width, height),
    ]);
    return { h264, hevc420, hevc422, hevcMain10, hevc444TenBit: tenBit444, hevc444EightBit: eightBit444 };
  }

  isConfigured(): boolean {
    return this.decoder !== null && this.decoder.state === "configured";
  }

  configure(config: VideoDecoderConfig): void {
    this.close();
    this.activeConfig = config;
    this.waitingForKeyframe = true;
    const decoder = new VideoDecoder({
      output: (frame) => {
        if (this.decoder === decoder) this.renderFrame(frame);
        else frame.close();
      },
      error: (err) => {
        if (this.decoder !== decoder) return;
        console.error("[mirror-engine] VideoDecoder error:", err);
        this.waitingForKeyframe = true;
        this.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
      },
    });
    this.decoder = decoder;
    decoder.configure(config);
  }

  /**
   * Decodes a compressed video chunk. Returns `"dropped_backpressure"` only when transitioning
   * into recovery so callers request a single IDR instead of spamming keyframe requests.
   */
  decode(chunk: EncodedVideoChunk): DecodeResult {
    if (!this.decoder || this.decoder.state !== "configured") {
      return "waiting_for_keyframe";
    }
    const saturated = this.decoder.decodeQueueSize >= this.decodeLimit;
    if (chunk.type !== "key") {
      if (this.waitingForKeyframe) return "waiting_for_keyframe";
      if (saturated) {
        this.waitingForKeyframe = true;
        return "dropped_backpressure";
      }
    }
    try {
      if (saturated && this.activeConfig) {
        this.decoder.reset();
        this.callbacks.onQueueReset?.(chunk.timestamp);
        this.decoder.configure(this.activeConfig);
      }
      this.waitingForKeyframe = false;
      this.decoder.decode(chunk);
      return "decoded";
    } catch (err) {
      this.waitingForKeyframe = true;
      this.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
      return "waiting_for_keyframe";
    }
  }

  refineCodecString(codec: string): void {
    if (this.activeConfig) this.activeConfig = { ...this.activeConfig, codec };
  }

  reconfigure(): void {
    if (this.activeConfig) {
      this.configure(this.activeConfig);
    }
  }

  private renderFrame(frame: VideoFrame): void {
    const decodedAt = performance.now();
    try {
      // Reference frames still reach WebCodecs. Only presentation is expendable here.
      if (this.renderer.pendingSubmissions >= 2) {
        this.callbacks.onFrameSkipped?.(frame.timestamp, decodedAt);
        return;
      }
      const cs = frame.colorSpace;
      if (cs) {
        const key = `${cs.primaries ?? "null"}/${cs.transfer ?? "null"}/${cs.matrix ?? "null"}/${String(cs.fullRange ?? null)}`;
        if (key !== this.lastLoggedColorSpaceKey) {
          this.lastLoggedColorSpaceKey = key;
          console.info("[mirror-engine] VideoFrame colorSpace", {
            primaries: cs.primaries ?? null,
            transfer: cs.transfer ?? null,
            matrix: cs.matrix ?? null,
            fullRange: cs.fullRange ?? null,
            displayWidth: frame.displayWidth,
            displayHeight: frame.displayHeight,
          });
        }
      }
      const renderStarted = performance.now();
      let presented = false;
      try {
        presented = this.renderer.render(frame);
      } catch {
        // The frame is still decoded and can serve as a reference.
      }
      if (!presented) {
        this.callbacks.onFrameSkipped?.(frame.timestamp, decodedAt);
        return;
      }
      const renderMs = performance.now() - renderStarted;
      this.callbacks.onFrameRendered?.(
        frame.displayWidth, frame.displayHeight, frame.timestamp, decodedAt, renderMs,
        this.waitingForKeyframe || (this.decoder?.decodeQueueSize ?? 0) >= this.decodeLimit,
      );
    } finally {
      frame.close();
    }
  }

  close(): void {
    if (this.decoder && this.decoder.state !== "closed") {
      this.decoder.close();
    }
    this.decoder = null;
    this.waitingForKeyframe = true;
    this.lastLoggedColorSpaceKey = null;
  }
}
