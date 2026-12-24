import { describe, expect, it } from "vitest";
import type { RenderDiagnostics } from "../engine";
import type { StreamStats } from "../store/useMirrorStore";
import { buildPipelineStatus } from "./pipelineStatus";

const BASE_STATS: StreamStats = {
  fps: 60,
  bitrateKbps: 9000,
  targetBitrateKbps: 9000,
  rxKbps: 9000,
  txKbps: 120,
  audioBitrateKbps: 0,
  totalRxBytes: 0,
  totalTxBytes: 0,
  rttMs: 12,
  droppedFrames: 0,
  width: 3840,
  height: 2160,
  codec: "hvc1.4.10.L153.BD.8",
  videoCodec: "hevc_422",
};

describe("buildPipelineStatus", () => {
  it("handles initializing state before renderer diagnostics arrive", () => {
    const model = buildPipelineStatus(null, BASE_STATS);
    expect(model).toEqual({
      rendererLabel: "Initializing…",
      rendererFormat: null,
      isWebGpu: false,
      codecLabel: "HEVC 4:2:2",
      sourceDims: "3840×2160",
      outputDims: null,
      colorSpaceSummary: "Pending",
      colorRangeLabel: null,
      colorRangeTone: "unknown",
    });
  });

  it("extracts WebGPU renderer, resolution, and limited color range cleanly", () => {
    const diagnostics: RenderDiagnostics = {
      backend: "webgpu",
      canvasFormat: "rgba16float",
      activeFilter: "lanczos2",
      sourceSize: { width: 3840, height: 2160 },
      outputPhysicalSize: { width: 3288, height: 1850 },
      frameColorSpace: {
        primaries: "bt709",
        transfer: "iec61966-2-1",
        matrix: "bt709",
        fullRange: false,
      },
    };
    const model = buildPipelineStatus(diagnostics, BASE_STATS);
    expect(model).toEqual({
      rendererLabel: "WebGPU",
      rendererFormat: "rgba16float",
      isWebGpu: true,
      codecLabel: "HEVC 4:2:2",
      sourceDims: "3840×2160",
      outputDims: "3288×1850",
      colorSpaceSummary: "bt709 / iec61966-2-1",
      colorRangeLabel: "Limited",
      colorRangeTone: "limited",
    });
  });

  it("handles Canvas2D fallback and full-range color space", () => {
    const diagnostics: RenderDiagnostics = {
      backend: "canvas2d",
      canvasFormat: "2d",
      activeFilter: "canvas2d",
      sourceSize: { width: 1280, height: 720 },
      outputPhysicalSize: { width: 0, height: 0 },
      frameColorSpace: {
        primaries: "bt709",
        transfer: "bt709",
        matrix: "bt709",
        fullRange: true,
      },
    };
    const model = buildPipelineStatus(diagnostics, {
      ...BASE_STATS,
      videoCodec: "h264",
      width: 1280,
      height: 720,
    });
    expect(model.rendererLabel).toBe("Canvas2D");
    expect(model.rendererFormat).toBe("2d");
    expect(model.isWebGpu).toBe(false);
    expect(model.codecLabel).toBe("H.264");
    expect(model.sourceDims).toBe("1280×720");
    expect(model.outputDims).toBeNull();
    expect(model.colorRangeLabel).toBe("Full");
    expect(model.colorRangeTone).toBe("full");
  });
});
