import type { RenderDiagnostics, VideoCodecWire } from "../engine";
import type { StreamStats } from "../store/useMirrorStore";

export type ColorRangeTone = "full" | "limited" | "unknown";

export interface PipelineStatusModel {
  rendererLabel: string;
  rendererFormat: string | null;
  isWebGpu: boolean;
  codecLabel: string;
  sourceDims: string | null;
  outputDims: string | null;
  colorSpaceSummary: string;
  colorRangeLabel: string | null;
  colorRangeTone: ColorRangeTone;
}

export function codecLabel(videoCodec: VideoCodecWire): string {
  switch (videoCodec) {
    case "hevc_422":
      return "HEVC 4:2:2";
    case "hevc_420":
      return "HEVC";
    default:
      return "H.264";
  }
}

export function buildPipelineStatus(
  diagnostics: RenderDiagnostics | null,
  stats: StreamStats,
): PipelineStatusModel {
  const codec = codecLabel(stats.videoCodec);

  if (!diagnostics) {
    const sourceDims =
      stats.width > 0 && stats.height > 0 ? `${stats.width}×${stats.height}` : null;
    return {
      rendererLabel: "Initializing…",
      rendererFormat: null,
      isWebGpu: false,
      codecLabel: codec,
      sourceDims,
      outputDims: null,
      colorSpaceSummary: "Pending",
      colorRangeLabel: null,
      colorRangeTone: "unknown",
    };
  }

  const isWebGpu = diagnostics.backend === "webgpu";
  const rendererLabel = isWebGpu ? "WebGPU" : "Canvas2D";
  const rendererFormat = diagnostics.canvasFormat || null;

  const srcW = diagnostics.sourceSize.width || stats.width;
  const srcH = diagnostics.sourceSize.height || stats.height;
  const outW = diagnostics.outputPhysicalSize.width;
  const outH = diagnostics.outputPhysicalSize.height;

  const sourceDims = srcW > 0 && srcH > 0 ? `${srcW}×${srcH}` : null;
  const outputDims = sourceDims && outW > 0 && outH > 0 ? `${outW}×${outH}` : null;

  const cs = diagnostics.frameColorSpace;
  if (!cs) {
    return {
      rendererLabel,
      rendererFormat,
      isWebGpu,
      codecLabel: codec,
      sourceDims,
      outputDims,
      colorSpaceSummary: "Pending",
      colorRangeLabel: null,
      colorRangeTone: "unknown",
    };
  }

  const primaries = cs.primaries ?? "unknown";
  const transfer = cs.transfer ?? "unknown";
  const colorRangeLabel =
    cs.fullRange === true ? "Full" : cs.fullRange === false ? "Limited" : "Unknown";
  const colorRangeTone: ColorRangeTone =
    cs.fullRange === true ? "full" : cs.fullRange === false ? "limited" : "unknown";

  return {
    rendererLabel,
    rendererFormat,
    isWebGpu,
    codecLabel: codec,
    sourceDims,
    outputDims,
    colorSpaceSummary: `${primaries} / ${transfer}`,
    colorRangeLabel,
    colorRangeTone,
  };
}
