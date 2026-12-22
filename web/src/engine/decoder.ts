/**
 * Framework-free WebCodecs VideoDecoder wrapper.
 * Guarantees VideoFrame.close() is called immediately after canvas draw to prevent decoder stalls.
 */
export class MirrorVideoDecoder {
  private decoder: VideoDecoder | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private canvas: HTMLCanvasElement;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false });
  }

  static async probeH264Support(width: number, height: number): Promise<boolean> {
    if (typeof VideoDecoder === "undefined") {
      return false;
    }
    const support = await VideoDecoder.isConfigSupported({
      codec: "avc1.640033",
      codedWidth: width,
      codedHeight: height,
      optimizeForLatency: true,
    });
    return Boolean(support.supported);
  }

  configure(config: VideoDecoderConfig): void {
    this.close();
    this.decoder = new VideoDecoder({
      output: (frame) => this.renderFrame(frame),
      error: (err) => {
        console.error("[mirror-engine] VideoDecoder error:", err);
      },
    });
    this.decoder.configure(config);
  }

  decode(chunk: EncodedVideoChunk): void {
    this.decoder?.decode(chunk);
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
    } finally {
      frame.close();
    }
  }

  close(): void {
    if (this.decoder && this.decoder.state !== "closed") {
      this.decoder.close();
    }
    this.decoder = null;
  }
}
