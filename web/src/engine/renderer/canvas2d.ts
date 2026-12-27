import {
  DEFAULT_RENDERER_OPTIONS,
  extractFrameColorSpace,
  type FrameColorSpaceInfo,
  type RenderDiagnostics,
  type RendererOptions,
  type VideoRenderer,
} from "./types";

export class Canvas2DVideoRenderer implements VideoRenderer {
  readonly backend = "canvas2d" as const;
  readonly pendingSubmissions = 0;

  private readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null = null;
  private options: RendererOptions = { ...DEFAULT_RENDERER_OPTIONS };
  private sourceWidth = 0;
  private sourceHeight = 0;
  private targetWidth = 0;
  private targetHeight = 0;
  private frameColorSpace: FrameColorSpaceInfo | null = null;
  private disposed = false;

  constructor(canvas: HTMLCanvasElement, initialOptions?: Partial<RendererOptions>) {
    this.canvas = canvas;
    if (initialOptions) {
      this.setOptions(initialOptions);
    }
    this.ctx = canvas.getContext("2d", { alpha: false });
  }

  async init(): Promise<void> {
    if (this.disposed) return;
    if (!this.ctx) {
      this.ctx = this.canvas.getContext("2d", { alpha: false });
    }
  }

  resize(physicalW: number, physicalH: number): void {
    if (this.disposed) return;
    const width = Math.max(1, Math.round(physicalW));
    const height = Math.max(1, Math.round(physicalH));
    this.targetWidth = width;
    this.targetHeight = height;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
  }

  render(frame: VideoFrame): boolean {
    if (this.disposed) return false;
    const srcW = frame.displayWidth;
    const srcH = frame.displayHeight;
    this.sourceWidth = srcW;
    this.sourceHeight = srcH;
    this.frameColorSpace = extractFrameColorSpace(frame);

    const drawW = this.targetWidth > 0 ? this.targetWidth : srcW;
    const drawH = this.targetHeight > 0 ? this.targetHeight : srcH;
    if (srcW <= 0 || srcH <= 0 || drawW <= 0 || drawH <= 0) {
      return false;
    }

    if (this.canvas.width !== drawW || this.canvas.height !== drawH) {
      this.canvas.width = drawW;
      this.canvas.height = drawH;
    }
    try {
      this.ctx ??= this.canvas.getContext("2d", { alpha: false });
      if (!this.ctx || this.ctx.isContextLost?.()) return false;
      this.ctx.drawImage(frame, 0, 0, drawW, drawH);
      return true;
    } catch {
      return false;
    }
  }

  rerenderLastFrame(): boolean {
    return false;
  }

  setOptions(opts: Partial<RendererOptions>): void {
    if (opts.scalingMode !== undefined) {
      this.options.scalingMode = opts.scalingMode;
    }
    if (opts.casSharpness !== undefined && Number.isFinite(opts.casSharpness)) {
      this.options.casSharpness = Math.min(1, Math.max(0, opts.casSharpness));
    }
  }

  getDiagnostics(): RenderDiagnostics {
    const outW = this.targetWidth > 0 ? this.targetWidth : (this.canvas.width || this.sourceWidth);
    const outH = this.targetHeight > 0 ? this.targetHeight : (this.canvas.height || this.sourceHeight);
    return {
      backend: this.backend,
      mode: "canvas2d",
      canvasFormat: "2d",
      sourceSize: { width: this.sourceWidth, height: this.sourceHeight },
      outputPhysicalSize: { width: outW, height: outH },
      frameColorSpace: this.frameColorSpace,
      activeFilter: "canvas2d",
    };
  }

  dispose(): void {
    this.disposed = true;
    this.ctx = null;
  }
}
