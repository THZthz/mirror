import { afterEach, describe, expect, it, vi } from "vitest";
import { WebGpuVideoRenderer } from "./webgpu";

async function setup() {
  vi.stubGlobal("GPUBufferUsage", { UNIFORM: 1, COPY_DST: 2 });
  vi.stubGlobal("GPUTextureUsage", { RENDER_ATTACHMENT: 1, TEXTURE_BINDING: 2 });
  vi.stubGlobal("GPUShaderStage", { FRAGMENT: 1 });
  const swapchain = {};
  const context = {
    configure: vi.fn(),
    getCurrentTexture: () => ({ createView: () => swapchain }),
  };
  const canvas = { width: 640, height: 360, getContext: () => context };
  const completions: { resolve: () => void; reject: () => void }[] = [];
  const queue = {
    submit: vi.fn(),
    writeBuffer: vi.fn(),
    onSubmittedWorkDone: () => new Promise<void>((resolve, reject) => {
      completions.push({ resolve, reject: () => reject(new Error("lost")) });
    }),
  };
  const views: unknown[] = [];
  const pipelines: GPURenderPipelineDescriptor[] = [];
  const destroy = vi.fn();
  const device = {
    queue,
    createRenderPipeline: (descriptor: GPURenderPipelineDescriptor) => descriptor,
    createCommandEncoder: () => ({
      beginRenderPass: (pass: { colorAttachments: { view: unknown }[] }) => {
        views.push(pass.colorAttachments[0].view);
        return {
          setPipeline: (pipeline: GPURenderPipelineDescriptor) => pipelines.push(pipeline),
          setBindGroup: vi.fn(), draw: vi.fn(), end: vi.fn(),
        };
      },
      finish: vi.fn(),
    }),
    limits: { maxTextureDimension2D: 8192 },
    lost: new Promise(() => {}),
    pushErrorScope: vi.fn(),
    popErrorScope: vi.fn().mockResolvedValueOnce({}).mockResolvedValue(null),
    createTexture: vi.fn(() => ({ createView: () => ({}), destroy })),
    createSampler: vi.fn(() => ({})),
    createBuffer: () => ({ destroy: vi.fn() }),
    createBindGroup: () => ({}),
    createBindGroupLayout: vi.fn(),
    createPipelineLayout: vi.fn(),
    createShaderModule: vi.fn(),
    importExternalTexture: vi.fn(),
    destroy: vi.fn(),
  };
  vi.stubGlobal("navigator", {
    gpu: {
      requestAdapter: async () => ({ requestDevice: async () => device }),
      getPreferredCanvasFormat: () => "bgra8unorm",
    },
  });
  const renderer = new WebGpuVideoRenderer(canvas as unknown as HTMLCanvasElement, {
    initialOptions: { casSharpness: 0 },
  });
  await renderer.init();
  const frame = { displayWidth: 640, displayHeight: 360 } as VideoFrame;
  return { renderer, frame, device, queue, completions, views, swapchain, pipelines, destroy };
}

describe("WebGPU presentation", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reports failed texture import, successful submission and disposal explicitly", async () => {
    const { renderer, frame, device, queue } = await setup();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    device.importExternalTexture.mockImplementationOnce(() => { throw new Error("device busy"); });
    expect(renderer.render(frame)).toBe(false);
    warning.mockRestore();
    expect(queue.submit).not.toHaveBeenCalled();
    expect(renderer.pendingSubmissions).toBe(0);
    expect(renderer.render(frame)).toBe(true);
    expect(queue.submit).toHaveBeenCalledOnce();
    renderer.dispose();
    expect(renderer.render(frame)).toBe(false);
  });

  it("uses the canvas format and one pass without allocating a native-size intermediate", async () => {
    const { renderer, frame, device, views, swapchain, pipelines, queue, completions } = await setup();
    renderer.render(frame);
    expect(device.importExternalTexture).toHaveBeenCalledWith({ source: frame, colorSpace: "srgb" });
    expect(device.createTexture).not.toHaveBeenCalled();
    expect(views).toHaveLength(1);
    expect(views[0]).toBe(swapchain);
    expect(pipelines[0].fragment).toMatchObject({
      entryPoint: "fs_passthrough", targets: [{ format: "bgra8unorm" }],
    });
    expect(renderer.getDiagnostics().mode).toBe("webgpu-direct");
    expect(renderer.rerenderLastFrame()).toBe(false);
    renderer.render(frame);
    expect(queue.submit).toHaveBeenCalledTimes(2);
    expect(renderer.pendingSubmissions).toBe(2);
    completions[1].reject();
    await Promise.resolve();
    expect(renderer.pendingSubmissions).toBe(1);
    renderer.dispose();
    completions[0].resolve();
    await Promise.resolve();
    expect(renderer.pendingSubmissions).toBe(0);
  });

  it.each([
    [{ casSharpness: 0.25 }, 640, 2],
    [{ scalingMode: "bilinear" }, 640, 2],
    [{ scalingMode: "catmull-rom" }, 640, 2],
    [{ scalingMode: "lanczos2" }, 640, 3],
    [{ scalingMode: "auto" }, 600, 2],
  ] as const)("releases resampling textures when switching from %o at width %i", async (options, width, passes) => {
    const { renderer, frame, views, swapchain, destroy, device, completions } = await setup();
    renderer.resize(width, 360);
    renderer.setOptions(options);
    renderer.render(frame);
    expect(views).toHaveLength(passes);
    expect(views.at(-1)).toBe(swapchain);
    expect(renderer.getDiagnostics().mode).toBe("webgpu-cas");
    expect(device.createTexture).toHaveBeenCalledTimes(passes - 1);
    completions[0].resolve();
    await Promise.resolve();
    expect(renderer.pendingSubmissions).toBe(0);
    renderer.resize(640, 360);
    renderer.setOptions({ scalingMode: "auto", casSharpness: 0 });
    renderer.render(frame);
    expect(renderer.getDiagnostics().mode).toBe("webgpu-direct");
    expect(destroy).toHaveBeenCalledTimes(passes - 1);
    expect(renderer.rerenderLastFrame()).toBe(false);
    renderer.dispose();
    expect(destroy).toHaveBeenCalledTimes(passes - 1);
  });
});
