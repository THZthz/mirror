export interface DecoderCallbacks {
  onFrameRendered?: (width: number, height: number, timestampUs: number) => void;
  onError?: (err: Error) => void;
}

export type DecodeResult = "decoded" | "waiting_for_keyframe" | "dropped_backpressure";

export interface ProbedVideoCapabilities {
  h264: boolean;
  hevc420: boolean;
  hevc422: boolean;
}

const H264_PROBE_CODEC = "avc1.640033";
const HEVC_420_PROBE_CODEC = "hvc1.1.6.L120.90";
const HEVC_422_PROBE_CODEC = "hvc1.4.10.L120.90";

/**
 * Framework-free WebCodecs VideoDecoder wrapper.
 * Guarantees VideoFrame.close() is called immediately after canvas draw to prevent decoder stalls,
 * and drops delta frames until a keyframe arrives after configure() or recovery.
 */
export class MirrorVideoDecoder {
  private decoder: VideoDecoder | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private canvas: HTMLCanvasElement;
  private callbacks: DecoderCallbacks;
  private waitingForKeyframe = true;
  private activeConfig: VideoDecoderConfig | null = null;

  constructor(canvas: HTMLCanvasElement, callbacks: DecoderCallbacks = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false });
    this.callbacks = callbacks;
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
    const [h264, hevc420, hevc422] = await Promise.all([
      MirrorVideoDecoder.isCodecSupported(H264_PROBE_CODEC, width, height),
      MirrorVideoDecoder.isCodecSupported(HEVC_420_PROBE_CODEC, width, height),
      MirrorVideoDecoder.isCodecSupported(HEVC_422_PROBE_CODEC, width, height),
    ]);
    return { h264, hevc420, hevc422 };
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
    try {
      if (
        this.canvas.width !== frame.displayWidth ||
        this.canvas.height !== frame.displayHeight
      ) {
        this.canvas.width = frame.displayWidth;
        this.canvas.height = frame.displayHeight;
      }
      this.ctx?.drawImage(frame, 0, 0);
      this.callbacks.onFrameRendered?.(frame.displayWidth, frame.displayHeight, frame.timestamp);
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
  }
}
