import { describe, expect, it } from "vitest";
import { DEFAULT_PIPELINE_STATS, type RenderDiagnostics } from "../engine";
import type { StreamStats } from "../store/useMirrorStore";
import { bitratePair, buildPipelineStatus, presetBitrates, stageLatencies } from "./pipelineStatus";

const BASE_STATS: StreamStats = {
  ...DEFAULT_PIPELINE_STATS,
  connectionProfile: "wired-lan",
  targetFps: 90,
  capturePixelFormat: "xf44",
  fps: 60,
  bitrateKbps: 9000,
  targetBitrateKbps: 9000,
  rxKbps: 9000,
  txKbps: 120,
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
  it.each([
    ["dual-ws", null, "WSS (dual)"],
    ["single-ws", null, "WSS (single)"],
    ["webrtc", null, "WebRTC"],
    ["webrtc", "IPv6", "WebRTC IPv6"],
    ["webrtc", "IPv4", "WebRTC IPv4"],
  ] as const)("shows the active %s transport with family %s", (transportMode, ipFamily, label) => {
    const model = buildPipelineStatus(null, { ...BASE_STATS, transportMode, ipFamily });
    expect(model.connection).toBe(`Wired LAN · 90 Hz · ${label}`);
  });

  it("uses the active codec and link for average and peak labels", () => {
    for (const codec of ["h264", "hevc_422"] as const) {
      expect(presetBitrates("wifi-lan", codec, "medium")).toEqual([22000, 38000]);
      expect(presetBitrates("direct", codec, "high")).toEqual([130000, 210000]);
    }
    expect(presetBitrates("wired-lan", "hevc_420", "high")).toEqual([60000, 100000]);
    expect(presetBitrates("direct", "hevc_main10", "high")).toEqual([105000, 175000]);
    expect(presetBitrates("wired-lan", "hevc_444", "medium")).toEqual([60000, 100000]);
    const [avg, peak] = presetBitrates("tunnel", "hevc_420", "low");
    expect(bitratePair(avg, peak)).toBe("2.5 / 5 Mbps");
  });

  it("keeps fractional milliseconds visible and separates network RTT", () => {
    expect(stageLatencies({
      ...BASE_STATS, rttMs: 0.537, encodeMs: 1.27, queueMs: 0.004, decodeMs: 3.5, renderMs: 0,
    })).toEqual([
      { label: "Encode", value: "1.27" },
      { label: "Queue", value: "<0.01" },
      { label: "RTT", value: "0.54" },
      { label: "Decode", value: "3.50" },
      { label: "Render", value: "—" },
    ]);
  });

  it("handles initializing state before renderer diagnostics arrive", () => {
    const model = buildPipelineStatus(null, BASE_STATS);
    expect(model).toEqual({
      connection: "Wired LAN · 90 Hz",
      capturePixelFormat: "xf44",
      activeBitrate: "9 / 17 Mbps",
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
      mode: "webgpu-cas",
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
      connection: "Wired LAN · 90 Hz",
      capturePixelFormat: "xf44",
      activeBitrate: "9 / 17 Mbps",
      rendererLabel: "WebGPU · CAS",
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
      mode: "canvas2d",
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
