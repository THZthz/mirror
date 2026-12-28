import type { ConnectionProfile, QualityPresetWire, RenderDiagnostics, VideoCodecWire } from "../engine";
import type { StreamStats } from "../store/useMirrorStore";
import videoPresets from "./videoPresets.json";

export const PROFILE_LABELS: Record<ConnectionProfile, string> = {
  tunnel: "Tunnel",
  "wifi-lan": "Wi-Fi LAN",
  "wired-lan": "Wired LAN",
  direct: "Direct",
};

export function presetBitrates(profile: ConnectionProfile, codec: VideoCodecWire, preset: QualityPresetWire) {
  return videoPresets[profile][codec === "h264" || codec === "hevc_422" ? "h264_hevc_422" : codec][preset];
}

export function bitratePair(avg: number, peak: number): string {
  return `${avg / 1000} / ${peak / 1000} Mbps`;
}

export function formatLatency(ms: number): string {
  if (ms <= 0 || !Number.isFinite(ms)) return "—";
  if (ms < 0.01) return "<0.01";
  return ms.toFixed(ms < 10 ? 2 : 1);
}

export function transportLabel({ transportMode, ipFamily }: StreamStats): string | null {
  if (!transportMode) return null;
  if (transportMode === "webrtc") return ipFamily ? `WebRTC ${ipFamily}` : "WebRTC";
  return "WSS";
}

export function stageLatencies(stats: StreamStats) {
  return [
    { label: "Encode", value: formatLatency(stats.encodeMs) },
    { label: "Queue", value: formatLatency(stats.queueMs) },
    { label: "RTT", value: formatLatency(stats.rttMs) },
    { label: "Decode", value: formatLatency(stats.decodeMs) },
    { label: "Render", value: formatLatency(stats.renderMs) },
  ];
}

export type ColorRangeTone = "full" | "limited" | "unknown";

export interface PipelineStatusModel {
  connection: string;
  capturePixelFormat: string;
  activeBitrate: string;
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
    case "hevc_main10":
      return "HEVC Main 10";
    case "hevc_444":
      return "HEVC 4:4:4 (Exp)";
    case "hevc_422":
      return "HEVC 4:2:2";
    case "hevc_420":
      return "HEVC 4:2:0";
    default:
      return "H.264";
  }
}

export function buildPipelineStatus(
  diagnostics: RenderDiagnostics | null,
  stats: StreamStats,
): PipelineStatusModel {
  const srcW = diagnostics?.sourceSize.width || stats.width;
  const srcH = diagnostics?.sourceSize.height || stats.height;
  const outW = diagnostics?.outputPhysicalSize.width ?? 0;
  const outH = diagnostics?.outputPhysicalSize.height ?? 0;
  const sourceDims = srcW > 0 && srcH > 0 ? `${srcW}×${srcH}` : null;
  const isWebGpu = diagnostics?.backend === "webgpu";
  const cs = diagnostics?.frameColorSpace;
  const transport = stats.transportMode === "dual-ws" ? "WSS (dual)" :
    stats.transportMode === "single-ws" ? "WSS (single)" : transportLabel(stats);

  return {
    connection: [PROFILE_LABELS[stats.connectionProfile], `${stats.targetFps} Hz`, transport]
      .filter(Boolean).join(" · "),
    capturePixelFormat: stats.capturePixelFormat,
    activeBitrate: bitratePair(stats.activeBitrateKbps, stats.activeMaxBitrateKbps),
    rendererLabel: !diagnostics ? "Initializing…" :
      diagnostics.mode === "webgpu-direct" ? "WebGPU · Direct" :
      isWebGpu ? "WebGPU · CAS" : "Canvas2D",
    rendererFormat: diagnostics?.canvasFormat || null,
    isWebGpu,
    codecLabel: codecLabel(stats.videoCodec),
    sourceDims,
    outputDims: sourceDims && outW > 0 && outH > 0 ? `${outW}×${outH}` : null,
    colorSpaceSummary: cs ? `${cs.primaries ?? "unknown"} / ${cs.transfer ?? "unknown"}` : "Pending",
    colorRangeLabel: !cs ? null : cs.fullRange === true ? "Full" : cs.fullRange === false ? "Limited" : "Unknown",
    colorRangeTone: cs?.fullRange === true ? "full" : cs?.fullRange === false ? "limited" : "unknown",
  };
}
