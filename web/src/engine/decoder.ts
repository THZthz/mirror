export interface DecoderCallbacks {
  onFrameRendered?: (width: number, height: number) => void;
  onError?: (err: Error) => void;
}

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

  static async probeH264Support(
    width: number,
    height: number,
    codec = "avc1.640033",
  ): Promise<boolean> {
    if (typeof VideoDecoder === "undefined") {
      return false;
    }
    const support = await VideoDecoder.isConfigSupported({
      codec,
      codedWidth: width,
      codedHeight: height,
      optimizeForLatency: true,
    });
    return Boolean(support.supported);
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
   * Decodes a compressed video chunk. Returns false if the chunk was skipped while waiting for an IDR.
   */
  decode(chunk: EncodedVideoChunk): boolean {
    if (!this.decoder || this.decoder.state !== "configured") {
      return false;
    }
    if (this.waitingForKeyframe) {
      if (chunk.type !== "key") {
        return false;
      }
      this.waitingForKeyframe = false;
    }
    // Guard against decoder queue buildup on slow client GPUs.
    if (this.decoder.decodeQueueSize > 4 && chunk.type !== "key") {
      this.waitingForKeyframe = true;
      return false;
    }
    this.decoder.decode(chunk);
    return true;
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
      this.callbacks.onFrameRendered?.(frame.displayWidth, frame.displayHeight);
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
