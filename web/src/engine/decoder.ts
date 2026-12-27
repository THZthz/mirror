import type { VideoRenderer } from "./renderer/types";

export interface DecoderCallbacks {
  onFrameRendered?: (
    width: number, height: number, timestampUs: number, decodedAt: number, renderMs: number,
  ) => void;
  onError?: (err: Error) => void;
}

export type DecodeResult = "decoded" | "waiting_for_keyframe" | "dropped_backpressure";

export interface ProbedVideoCapabilities {
  h264: boolean;
  hevc420: boolean;
  hevc422: boolean;
}

const HD_PIXEL_THRESHOLD = 1920 * 1080;
const H264_PROBE_CODEC = "avc1.640033";
const HEVC_420_PROBE_CODEC_HD = "hvc1.1.6.L120.B0";
const HEVC_420_PROBE_CODEC_UHD = "hvc1.1.6.L153.B0";
const HEVC_422_PROBE_CODEC_HD = "hvc1.4.10.L120.BD.8";
const HEVC_422_PROBE_CODEC_UHD = "hvc1.4.10.L153.BD.8";

export function selectHevcProbeCodecs(width: number, height: number): {
  hevc420: string;
  hevc422: string;
} {
  const isHighRes = width * height > HD_PIXEL_THRESHOLD;
  return {
    hevc420: isHighRes ? HEVC_420_PROBE_CODEC_UHD : HEVC_420_PROBE_CODEC_HD,
    hevc422: isHighRes ? HEVC_422_PROBE_CODEC_UHD : HEVC_422_PROBE_CODEC_HD,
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
  private activeConfig: VideoDecoderConfig | null = null;
  private lastLoggedColorSpaceKey: string | null = null;

  constructor(renderer: VideoRenderer, callbacks: DecoderCallbacks = {}) {
    this.renderer = renderer;
    this.callbacks = callbacks;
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
    const [h264, hevc420, hevc422] = await Promise.all([
      MirrorVideoDecoder.isCodecSupported(H264_PROBE_CODEC, width, height),
      MirrorVideoDecoder.isCodecSupported(hevc.hevc420, width, height),
      MirrorVideoDecoder.isCodecSupported(hevc.hevc422, width, height),
    ]);
    return { h264, hevc420, hevc422 };
  }

  isConfigured(): boolean {
    return this.decoder !== null && this.decoder.state === "configured";
  }

  configure(config: VideoDecoderConfig): void {
    this.close();
    this.activeConfig = config;
    this.waitingForKeyframe = true;
    this.decoder = new VideoDecoder({
      output: (frame) => this.renderFrame(frame),
      error: (err) => {
        console.error("[mirror-engine] VideoDecoder error:", err);
        this.waitingForKeyframe = true;
        this.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
      },
    });
    this.decoder.configure(config);
  }

  /**
   * Decodes a compressed video chunk. Returns `"dropped_backpressure"` only when transitioning
   * into recovery so callers request a single IDR instead of spamming keyframe requests.
   */
  decode(chunk: EncodedVideoChunk): DecodeResult {
    if (!this.decoder || this.decoder.state !== "configured") {
      return "waiting_for_keyframe";
    }
    if (this.waitingForKeyframe) {
      if (chunk.type !== "key") {
        return "waiting_for_keyframe";
      }
      this.waitingForKeyframe = false;
    }
    // Guard against runaway decoder queue buildup on slow client GPUs while allowing
    // normal H.264/HEVC hardware decoder pipeline buffering (typically 2-6 frames).
    if (this.decoder.decodeQueueSize > 12 && chunk.type !== "key") {
      this.waitingForKeyframe = true;
      return "dropped_backpressure";
    }
    this.decoder.decode(chunk);
    return "decoded";
  }

  reconfigure(): void {
    if (this.activeConfig) {
      this.configure(this.activeConfig);
    }
  }

  private renderFrame(frame: VideoFrame): void {
    const decodedAt = performance.now();
    try {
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
      this.renderer.render(frame);
      const renderMs = performance.now() - renderStarted;
      this.callbacks.onFrameRendered?.(
        frame.displayWidth, frame.displayHeight, frame.timestamp, decodedAt, renderMs,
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
