import casShaderCode from "./shaders/cas.wgsl?raw";
import lanczosHShaderCode from "./shaders/lanczos_h.wgsl?raw";
import lanczosVShaderCode from "./shaders/lanczos_v.wgsl?raw";
import resampleShaderCode from "./shaders/resample.wgsl?raw";
import {
  DEFAULT_RENDERER_OPTIONS,
  extractFrameColorSpace,
  type ActiveFilterMode,
  type FrameColorSpaceInfo,
  type RenderDiagnostics,
  type RendererOptions,
  type ScalingMode,
  type VideoRenderer,
} from "./types";

const INTERMEDIATE_FORMAT: GPUTextureFormat = "rgba16float";
const LANCZOS_AUTO_DOWNSCALE_THRESHOLD = 0.7;
const MAX_RECOVERY_ATTEMPTS = 2;

export interface WebGpuRendererConfig {
  initialOptions?: Partial<RendererOptions>;
  onDeviceRecovered?: () => void;
  onFatalLoss?: (reason: string) => void;
}

export function selectActiveFilter(
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  scalingMode: ScalingMode,
): Exclude<ActiveFilterMode, "canvas2d"> {
  if (scalingMode === "bilinear") return "bilinear";
  if (scalingMode === "catmull-rom") return "catmull-rom";
  if (scalingMode === "lanczos2") return "lanczos2";

  if (srcW === dstW && srcH === dstH) {
    return "passthrough";
  }
  const minScale = Math.min(dstW / Math.max(1, srcW), dstH / Math.max(1, srcH));
  if (minScale < LANCZOS_AUTO_DOWNSCALE_THRESHOLD) {
    return "lanczos2";
  }
  return "catmull-rom";
}

interface GpuPipelines {
  direct: GPURenderPipeline;
  passthrough: GPURenderPipeline;
  catmullRom: GPURenderPipeline;
  bilinear: GPURenderPipeline;
  lanczosH: GPURenderPipeline;
  lanczosV: GPURenderPipeline;
  cas: GPURenderPipeline;
  extOnlyLayout: GPUBindGroupLayout;
  extSamplerLayout: GPUBindGroupLayout;
  extUniformLayout: GPUBindGroupLayout;
  texUniformLayout: GPUBindGroupLayout;
  casLayout: GPUBindGroupLayout;
}

export class WebGpuVideoRenderer implements VideoRenderer {
  readonly backend = "webgpu" as const;

  private readonly canvas: HTMLCanvasElement;
  private readonly onDeviceRecovered?: () => void;
  private readonly onFatalLoss?: (reason: string) => void;

  private options: RendererOptions = { ...DEFAULT_RENDERER_OPTIONS };
  private initPromise: Promise<void> | null = null;
  private device: GPUDevice | null = null;
  private context: GPUCanvasContext | null = null;
  private canvasFormat: GPUTextureFormat = "bgra8unorm";
  private maxTextureDimension2D = 8192;
  private sampler: GPUSampler | null = null;
  private pipelines: GpuPipelines | null = null;

  private lanczosHUniformBuf: GPUBuffer | null = null;
  private lanczosVUniformBuf: GPUBuffer | null = null;
  private casUniformBuf: GPUBuffer | null = null;
  private readonly uniformData = new Float32Array(4);

  // Persistent latest real-frame resampled buffer (read-only during resize transitions).
  private resampledTex: GPUTexture | null = null;
  private resampledTexView: GPUTextureView | null = null;
  private resampledWidth = 0;
  private resampledHeight = 0;
  private casBindGroup: GPUBindGroup | null = null;

  // Separable Lanczos2 horizontal intermediate texture (dstW x srcH), lazily allocated and freed.
  private intermediateTex: GPUTexture | null = null;
  private intermediateTexView: GPUTextureView | null = null;
  private intermediateWidth = 0;
  private intermediateHeight = 0;
  private lanczosVBindGroup: GPUBindGroup | null = null;

  private sourceWidth = 0;
  private sourceHeight = 0;
  private targetWidth = 0;
  private targetHeight = 0;
  private frameColorSpace: FrameColorSpaceInfo | null = null;
  private activeFilter: Exclude<ActiveFilterMode, "canvas2d"> = "passthrough";

  private direct = false;
  private pendingGpuSubmissions = 0;

  get pendingSubmissions(): number {
    return this.pendingGpuSubmissions;
  }

  private ready = false;
  private disposed = false;
  private recoveryAttempts = 0;
  private contextClaimed = false;

  constructor(canvas: HTMLCanvasElement, config: WebGpuRendererConfig = {}) {
    this.canvas = canvas;
    this.onDeviceRecovered = config.onDeviceRecovered;
    this.onFatalLoss = config.onFatalLoss;
    if (config.initialOptions) {
      this.setOptions(config.initialOptions);
    }
  }

  static isSupported(): boolean {
    return typeof navigator !== "undefined" && Boolean(navigator.gpu);
  }

  hasClaimedCanvasContext(): boolean {
    return this.contextClaimed;
  }

  init(): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new Error("WebGpuVideoRenderer is disposed"));
    }
    if (!this.initPromise) {
      this.initPromise = this.initInternal();
    }
    return this.initPromise;
  }

  private async initInternal(): Promise<void> {
    if (!WebGpuVideoRenderer.isSupported()) {
      throw new Error("WebGPU is not supported in this browser");
    }

    const gpu = navigator.gpu;
    const adapter =
      (await gpu.requestAdapter({ powerPreference: "high-performance" })) ??
      (await gpu.requestAdapter());
    if (!adapter) {
      throw new Error("WebGPU adapter unavailable");
    }

    const device = await adapter.requestDevice();
    if (this.disposed) {
      device.destroy();
      return;
    }

    // Only claim the WebGPU canvas context after a working GPUDevice is acquired,
    // so adapters returning null (e.g. --disable-gpu) never lock the canvas against 2D fallback.
    const context = this.canvas.getContext("webgpu");
    if (!context) {
      device.destroy();
      throw new Error("WebGPU canvas context unavailable");
    }
    this.contextClaimed = true;

    const format = await this.configureCanvasContext(device, context, gpu);
    if (this.disposed) {
      device.destroy();
      return;
    }

    this.device = device;
    this.context = context;
    this.canvasFormat = format;
    this.maxTextureDimension2D = Math.max(2048, device.limits.maxTextureDimension2D || 8192);
    this.sampler = device.createSampler({
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });

    this.lanczosHUniformBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.lanczosVUniformBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.casUniformBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    this.pipelines = this.createPipelines(device, format);
    this.ready = true;
    this.recoveryAttempts = 0;

    void device.lost.then((info) => {
      void this.handleDeviceLost(info);
    });
  }

  private async configureCanvasContext(
    device: GPUDevice,
    context: GPUCanvasContext,
    gpu: GPU,
  ): Promise<GPUTextureFormat> {
    const preferredFormat = gpu.getPreferredCanvasFormat();
    const candidates: Array<{ format: GPUTextureFormat; config: GPUCanvasConfiguration }> = [
      {
        format: "rgba16float",
        config: {
          device,
          format: "rgba16float",
          colorSpace: "srgb",
          alphaMode: "opaque",
          // Standard tone mapping prevents unintended HDR remapping on wide-gamut displays.
          toneMapping: { mode: "standard" },
        } as GPUCanvasConfiguration,
      },
      {
        format: preferredFormat,
        config: {
          device,
          format: preferredFormat,
          colorSpace: "srgb",
          alphaMode: "opaque",
        },
      },
      {
        format: preferredFormat,
        config: {
          device,
          format: preferredFormat,
          alphaMode: "opaque",
        },
      },
    ];

    for (const candidate of candidates) {
      device.pushErrorScope("validation");
      let threw = false;
      try {
        context.configure(candidate.config);
      } catch {
        threw = true;
      }
      const validationErr = await device.popErrorScope();
      if (!threw && !validationErr) {
        return candidate.format;
      }
    }

    throw new Error("Failed to configure WebGPU canvas context with any supported format");
  }

  private createPipelines(device: GPUDevice, swapchainFormat: GPUTextureFormat): GpuPipelines {
    const resampleModule = device.createShaderModule({ code: resampleShaderCode });
    const lanczosHModule = device.createShaderModule({ code: lanczosHShaderCode });
    const lanczosVModule = device.createShaderModule({ code: lanczosVShaderCode });
    const casModule = device.createShaderModule({ code: casShaderCode });

    const extOnlyLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          externalTexture: {},
        },
      ],
    });

    const extSamplerLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          externalTexture: {},
        },
        {
          binding: 1,
          visibility: GPUShaderStage.FRAGMENT,
          sampler: { type: "filtering" },
        },
      ],
    });

    const extUniformLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          externalTexture: {},
        },
        {
          binding: 1,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: { type: "uniform" },
        },
      ],
    });

    const texUniformLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: "float" },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: { type: "uniform" },
        },
      ],
    });

    const casLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: "float" },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.FRAGMENT,
          sampler: { type: "filtering" },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: { type: "uniform" },
        },
      ],
    });

    const passthrough = (format: GPUTextureFormat) => device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [extOnlyLayout] }),
      vertex: { module: resampleModule, entryPoint: "vs_main" },
      fragment: {
        module: resampleModule,
        entryPoint: "fs_passthrough",
        targets: [{ format }],
      },
      primitive: { topology: "triangle-list" },
    });

    const catmullRom = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [extSamplerLayout] }),
      vertex: { module: resampleModule, entryPoint: "vs_main" },
      fragment: {
        module: resampleModule,
        entryPoint: "fs_catmull_rom",
        targets: [{ format: INTERMEDIATE_FORMAT }],
      },
      primitive: { topology: "triangle-list" },
    });

    const bilinear = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [extSamplerLayout] }),
      vertex: { module: resampleModule, entryPoint: "vs_main" },
      fragment: {
        module: resampleModule,
        entryPoint: "fs_bilinear",
        targets: [{ format: INTERMEDIATE_FORMAT }],
      },
      primitive: { topology: "triangle-list" },
    });

    const lanczosH = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [extUniformLayout] }),
      vertex: { module: lanczosHModule, entryPoint: "vs_main" },
      fragment: {
        module: lanczosHModule,
        entryPoint: "fs_main",
        targets: [{ format: INTERMEDIATE_FORMAT }],
      },
      primitive: { topology: "triangle-list" },
    });

    const lanczosV = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [texUniformLayout] }),
      vertex: { module: lanczosVModule, entryPoint: "vs_main" },
      fragment: {
        module: lanczosVModule,
        entryPoint: "fs_main",
        targets: [{ format: INTERMEDIATE_FORMAT }],
      },
      primitive: { topology: "triangle-list" },
    });

    const cas = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [casLayout] }),
      vertex: { module: casModule, entryPoint: "vs_main" },
      fragment: {
        module: casModule,
        entryPoint: "fs_main",
        targets: [{ format: swapchainFormat }],
      },
      primitive: { topology: "triangle-list" },
    });

    return {
      direct: passthrough(swapchainFormat),
      passthrough: passthrough(INTERMEDIATE_FORMAT),
      catmullRom,
      bilinear,
      lanczosH,
      lanczosV,
      cas,
      extOnlyLayout,
      extSamplerLayout,
      extUniformLayout,
      texUniformLayout,
      casLayout,
    };
  }

  private async handleDeviceLost(info: GPUDeviceLostInfo): Promise<void> {
    if (this.disposed || info.reason === "destroyed") {
      return;
    }
    console.warn("[mirror-renderer] WebGPU device lost:", info.reason, info.message);
    this.releaseGpuResources(false);

    while (!this.disposed && this.recoveryAttempts < MAX_RECOVERY_ATTEMPTS) {
      this.recoveryAttempts += 1;
      try {
        this.initPromise = this.initInternal();
        await this.initPromise;
        if (!this.disposed) {
          console.info("[mirror-renderer] WebGPU device recovered in place");
          this.onDeviceRecovered?.();
        }
        return;
      } catch (err) {
        console.warn(
          `[mirror-renderer] WebGPU in-place recovery attempt ${this.recoveryAttempts} failed:`,
          err,
        );
      }
    }

    if (!this.disposed) {
      this.onFatalLoss?.(info.message || info.reason || "device lost");
    }
  }

  resize(physicalW: number, physicalH: number): void {
    if (this.disposed) return;
    const width = this.clampDimension(physicalW);
    const height = this.clampDimension(physicalH);
    const sizeChanged = width !== this.targetWidth || height !== this.targetHeight;
    this.targetWidth = width;
    this.targetHeight = height;

    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }

    // Keep resampledTex read-only and immediately stretch-blit to the resized swapchain
    // to prevent black flashes and avoid iterative resampling blur while dragging.
    if (sizeChanged && this.ready && this.resampledTex) {
      this.rerenderLastFrame();
    }
  }

  render(frame: VideoFrame): boolean {
    if (this.disposed) return false;
    const srcW = frame.displayWidth;
    const srcH = frame.displayHeight;
    this.sourceWidth = srcW;
    this.sourceHeight = srcH;
    this.frameColorSpace = extractFrameColorSpace(frame);

    if (!this.ready || !this.device || !this.context || !this.pipelines || !this.sampler) {
      return false;
    }
    if (srcW <= 0 || srcH <= 0) {
      return false;
    }

    try {
      const dstW = this.clampDimension(this.targetWidth > 0 ? this.targetWidth : srcW);
      const dstH = this.clampDimension(this.targetHeight > 0 ? this.targetHeight : srcH);
      if (this.canvas.width !== dstW || this.canvas.height !== dstH) {
        this.canvas.width = dstW;
        this.canvas.height = dstH;
      }

      const filter = selectActiveFilter(srcW, srcH, dstW, dstH, this.options.scalingMode);
      this.activeFilter = filter;
      // Only automatic native-size rendering selects passthrough.
      const direct = filter === "passthrough" && this.options.casSharpness === 0;
      if (direct) {
        this.destroyResampledTexture();
      } else {
        this.ensureResampledTexture(dstW, dstH);
      }

      if (filter === "lanczos2") {
        this.ensureIntermediateTexture(dstW, srcH);
      } else {
        this.destroyIntermediateTexture();
      }

      if (!direct && (!this.resampledTexView || !this.casBindGroup || !this.casUniformBuf)) {
        return false;
      }

      const extTex = this.device.importExternalTexture({
        source: frame,
        colorSpace: "srgb",
      });

      const encoder = this.device.createCommandEncoder();

      const target = direct ? this.context.getCurrentTexture().createView() : this.resampledTexView;
      if (!target) return false;
      if (filter === "lanczos2" && this.intermediateTexView && this.lanczosVBindGroup) {
        this.writeUniform4(this.lanczosHUniformBuf!, dstW, 0, 0, 0);
        this.writeUniform4(this.lanczosVUniformBuf!, dstH, 0, 0, 0);

        const hBindGroup = this.device.createBindGroup({
          layout: this.pipelines.extUniformLayout,
          entries: [
            { binding: 0, resource: extTex },
            { binding: 1, resource: { buffer: this.lanczosHUniformBuf! } },
          ],
        });
        const hPass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: this.intermediateTexView,
              loadOp: "clear",
              storeOp: "store",
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
            },
          ],
        });
        hPass.setPipeline(this.pipelines.lanczosH);
        hPass.setBindGroup(0, hBindGroup);
        hPass.draw(3);
        hPass.end();

        const vPass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: target,
              loadOp: "clear",
              storeOp: "store",
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
            },
          ],
        });
        vPass.setPipeline(this.pipelines.lanczosV);
        vPass.setBindGroup(0, this.lanczosVBindGroup);
        vPass.draw(3);
        vPass.end();
      } else {
        const pass1Pipeline =
          filter === "passthrough"
            ? (direct ? this.pipelines.direct : this.pipelines.passthrough)
            : filter === "bilinear"
              ? this.pipelines.bilinear
              : this.pipelines.catmullRom;

        const pass1BindGroup =
          filter === "passthrough"
            ? this.device.createBindGroup({
                layout: this.pipelines.extOnlyLayout,
                entries: [{ binding: 0, resource: extTex }],
              })
            : this.device.createBindGroup({
                layout: this.pipelines.extSamplerLayout,
                entries: [
                  { binding: 0, resource: extTex },
                  { binding: 1, resource: this.sampler },
                ],
              });

        const pass1 = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: target,
              loadOp: "clear",
              storeOp: "store",
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
            },
          ],
        });
        pass1.setPipeline(pass1Pipeline);
        pass1.setBindGroup(0, pass1BindGroup);
        pass1.draw(3);
        pass1.end();
      }

      if (!direct) this.encodeCasPass(encoder, false);
      this.submit(this.device, encoder);
      this.direct = direct;
      return true;
    } catch (err) {
      console.warn("[mirror-renderer] WebGPU render failed:", err);
      return false;
    }
  }

  private submit(device: GPUDevice, encoder: GPUCommandEncoder): void {
    device.queue.submit([encoder.finish()]);
    const submitted = device.queue.onSubmittedWorkDone();
    this.pendingGpuSubmissions++;
    const complete = () => {
      // Completions from a lost device cannot retire work on a replacement queue.
      if (device === this.device) this.pendingGpuSubmissions--;
    };
    void submitted.then(complete, complete);
  }

  rerenderLastFrame(): boolean {
    if (
      this.disposed ||
      !this.ready ||
      !this.device ||
      !this.context ||
      !this.pipelines ||
      !this.resampledTex ||
      !this.casBindGroup
    ) {
      return false;
    }

    const dstW = this.canvas.width;
    const dstH = this.canvas.height;
    if (dstW <= 0 || dstH <= 0) {
      return false;
    }

    const isResizeStretch = dstW !== this.resampledWidth || dstH !== this.resampledHeight;
    try {
      const encoder = this.device.createCommandEncoder();
      this.encodeCasPass(encoder, isResizeStretch);
      this.submit(this.device, encoder);
      return true;
    } catch (err) {
      console.warn("[mirror-renderer] WebGPU rerenderLastFrame failed:", err);
      return false;
    }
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
      mode: this.direct ? "webgpu-direct" : "webgpu-cas",
      canvasFormat: this.canvasFormat,
      sourceSize: { width: this.sourceWidth, height: this.sourceHeight },
      outputPhysicalSize: { width: outW, height: outH },
      frameColorSpace: this.frameColorSpace,
      activeFilter: this.activeFilter,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.releaseGpuResources(true);
  }

  private encodeCasPass(encoder: GPUCommandEncoder, isResizeStretch: boolean): void {
    if (!this.device || !this.context || !this.pipelines || !this.casBindGroup || !this.casUniformBuf) {
      return;
    }
    this.writeUniform4(
      this.casUniformBuf,
      this.options.casSharpness,
      isResizeStretch ? 1.0 : 0.0,
      0,
      0,
    );
    const swapchainView = this.context.getCurrentTexture().createView();
    const pass2 = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: swapchainView,
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        },
      ],
    });
    pass2.setPipeline(this.pipelines.cas);
    pass2.setBindGroup(0, this.casBindGroup);
    pass2.draw(3);
    pass2.end();
  }

  private ensureResampledTexture(width: number, height: number): void {
    if (
      this.resampledTex &&
      this.resampledWidth === width &&
      this.resampledHeight === height
    ) {
      return;
    }
    if (!this.device || !this.pipelines || !this.sampler || !this.casUniformBuf) {
      return;
    }

    this.resampledTex?.destroy();
    this.resampledTex = this.device.createTexture({
      size: { width, height },
      format: INTERMEDIATE_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.resampledTexView = this.resampledTex.createView();
    this.resampledWidth = width;
    this.resampledHeight = height;

    this.casBindGroup = this.device.createBindGroup({
      layout: this.pipelines.casLayout,
      entries: [
        { binding: 0, resource: this.resampledTexView },
        { binding: 1, resource: this.sampler },
        { binding: 2, resource: { buffer: this.casUniformBuf } },
      ],
    });
  }

  private ensureIntermediateTexture(width: number, height: number): void {
    if (
      this.intermediateTex &&
      this.intermediateWidth === width &&
      this.intermediateHeight === height
    ) {
      return;
    }
    if (!this.device || !this.pipelines || !this.lanczosVUniformBuf) {
      return;
    }

    this.intermediateTex?.destroy();
    this.intermediateTex = this.device.createTexture({
      size: { width, height },
      format: INTERMEDIATE_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.intermediateTexView = this.intermediateTex.createView();
    this.intermediateWidth = width;
    this.intermediateHeight = height;

    this.lanczosVBindGroup = this.device.createBindGroup({
      layout: this.pipelines.texUniformLayout,
      entries: [
        { binding: 0, resource: this.intermediateTexView },
        { binding: 1, resource: { buffer: this.lanczosVUniformBuf } },
      ],
    });
  }

  private destroyResampledTexture(): void {
    if (this.resampledTex) {
      this.resampledTex.destroy();
      this.resampledTex = null;
      this.resampledTexView = null;
      this.resampledWidth = 0;
      this.resampledHeight = 0;
      this.casBindGroup = null;
    }
  }

  private destroyIntermediateTexture(): void {
    if (this.intermediateTex) {
      this.intermediateTex.destroy();
      this.intermediateTex = null;
      this.intermediateTexView = null;
      this.intermediateWidth = 0;
      this.intermediateHeight = 0;
      this.lanczosVBindGroup = null;
    }
  }

  private writeUniform4(buf: GPUBuffer, a: number, b: number, c: number, d: number): void {
    this.uniformData[0] = a;
    this.uniformData[1] = b;
    this.uniformData[2] = c;
    this.uniformData[3] = d;
    this.device?.queue.writeBuffer(buf, 0, this.uniformData);
  }

  private clampDimension(val: number): number {
    if (!Number.isFinite(val) || val <= 0) {
      return 1;
    }
    return Math.min(this.maxTextureDimension2D, Math.max(1, Math.round(val)));
  }

  private releaseGpuResources(destroyDevice: boolean): void {
    this.ready = false;
    this.destroyIntermediateTexture();
    this.destroyResampledTexture();
    this.pendingGpuSubmissions = 0;
    this.direct = false;
    this.lanczosHUniformBuf?.destroy();
    this.lanczosVUniformBuf?.destroy();
    this.casUniformBuf?.destroy();
    this.lanczosHUniformBuf = null;
    this.lanczosVUniformBuf = null;
    this.casUniformBuf = null;
    this.sampler = null;
    this.pipelines = null;
    if (destroyDevice && this.device) {
      this.device.destroy();
    }
    this.device = null;
    this.context = null;
    this.initPromise = null;
  }
}
