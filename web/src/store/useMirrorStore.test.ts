import { afterEach, describe, expect, it, vi } from "vitest";
import type { RenderDiagnostics } from "../engine";
import {
  IMAGE_ENHANCEMENT_STORAGE_KEY,
  MAX_TRAFFIC_SAMPLES,
  loadImageEnhancementPreferences,
  normalizeCasSharpness,
  saveImageEnhancementPreferences,
  useMirrorStore,
} from "./useMirrorStore";

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    key(index: number) {
      return Array.from(data.keys())[index] ?? null;
    },
    removeItem(key: string) {
      data.delete(key);
    },
    setItem(key: string, value: string) {
      data.set(key, String(value));
    },
  };
}

describe("useMirrorStore image enhancement persistence & diagnostics", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    useMirrorStore.setState({
      status: "disconnected",
      lastError: null,
      remoteClipboard: null,
      scalingMode: "auto",
      casSharpness: 0.25,
      renderDiagnostics: null,
    });
  });

  it("initializes safely in node environment without localStorage", () => {
    expect(typeof localStorage).toBe("undefined");
    expect(loadImageEnhancementPreferences()).toEqual({
      scalingMode: "auto",
      casSharpness: 0.25,
    });
    expect(() =>
      saveImageEnhancementPreferences({ scalingMode: "lanczos2", casSharpness: 0.5 }),
    ).not.toThrow();
    expect(useMirrorStore.getState().scalingMode).toBe("auto");
    expect(useMirrorStore.getState().casSharpness).toBe(0.25);
    expect(useMirrorStore.getState().renderDiagnostics).toBeNull();
  });

  it("persists only scalingMode and casSharpness, never runtime state", () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);

    const sampleDiag: RenderDiagnostics = {
      backend: "webgpu",
      canvasFormat: "rgba16float",
      sourceSize: { width: 3840, height: 2160 },
      outputPhysicalSize: { width: 2560, height: 1440 },
      frameColorSpace: {
        primaries: "bt709",
        transfer: "iec61966-2-1",
        matrix: "bt709",
        fullRange: true,
      },
      activeFilter: "lanczos2",
    };

    const store = useMirrorStore.getState();
    store.setStatus("connected");
    store.setLastError("transient error");
    store.setRemoteClipboard({ kind: "text", text: "secret clipboard" });
    store.setRenderDiagnostics(sampleDiag);
    store.setScalingMode("catmull-rom");
    store.setCasSharpness(0.5);

    expect(storage.length).toBe(1);
    const raw = storage.getItem(IMAGE_ENHANCEMENT_STORAGE_KEY);
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw!);
    expect(Object.keys(parsed).sort()).toEqual(["casSharpness", "scalingMode"]);
    expect(parsed).toEqual({ scalingMode: "catmull-rom", casSharpness: 0.5 });

    expect(loadImageEnhancementPreferences()).toEqual({
      scalingMode: "catmull-rom",
      casSharpness: 0.5,
    });
  });

  it("sanitizes corrupted or out-of-range values loaded from localStorage", () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);

    storage.setItem(IMAGE_ENHANCEMENT_STORAGE_KEY, "{not valid json");
    expect(loadImageEnhancementPreferences()).toEqual({
      scalingMode: "auto",
      casSharpness: 0.25,
    });

    storage.setItem(
      IMAGE_ENHANCEMENT_STORAGE_KEY,
      JSON.stringify({ scalingMode: "invalid-mode", casSharpness: 4.2 }),
    );
    expect(loadImageEnhancementPreferences()).toEqual({
      scalingMode: "auto",
      casSharpness: 1,
    });

    storage.setItem(
      IMAGE_ENHANCEMENT_STORAGE_KEY,
      JSON.stringify({ scalingMode: "bilinear", casSharpness: -0.5 }),
    );
    expect(loadImageEnhancementPreferences()).toEqual({
      scalingMode: "bilinear",
      casSharpness: 0,
    });

    expect(normalizeCasSharpness(Number.NaN)).toBe(0.25);
    expect(normalizeCasSharpness("0.5")).toBe(0.25);
  });

  it("survives throwing localStorage (private mode / quota exceeded)", () => {
    const throwingStorage = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    vi.stubGlobal("localStorage", throwingStorage);

    expect(loadImageEnhancementPreferences()).toEqual({
      scalingMode: "auto",
      casSharpness: 0.25,
    });
    expect(() => useMirrorStore.getState().setScalingMode("lanczos2")).not.toThrow();
    expect(() => useMirrorStore.getState().setCasSharpness(0.75)).not.toThrow();
    expect(useMirrorStore.getState().scalingMode).toBe("lanczos2");
    expect(useMirrorStore.getState().casSharpness).toBe(0.75);
  });

  it("deduplicates identical renderDiagnostics updates and supports resetting to null", () => {
    const diag: RenderDiagnostics = {
      backend: "webgpu",
      canvasFormat: "rgba16float",
      sourceSize: { width: 1280, height: 720 },
      outputPhysicalSize: { width: 1280, height: 720 },
      frameColorSpace: {
        primaries: "bt709",
        transfer: "iec61966-2-1",
        matrix: "bt709",
        fullRange: true,
      },
      activeFilter: "passthrough",
    };

    const listener = vi.fn();
    const unsub = useMirrorStore.subscribe(listener);
    try {
      useMirrorStore.getState().setRenderDiagnostics(diag);
      expect(listener).toHaveBeenCalledTimes(1);

      // Identical values should not trigger another store notification.
      useMirrorStore.getState().setRenderDiagnostics({
        ...diag,
        sourceSize: { ...diag.sourceSize },
        outputPhysicalSize: { ...diag.outputPhysicalSize },
        frameColorSpace: { ...diag.frameColorSpace! },
      });
      expect(listener).toHaveBeenCalledTimes(1);

      // Changed field updates subscribers.
      useMirrorStore.getState().setRenderDiagnostics({
        ...diag,
        activeFilter: "catmull-rom",
      });
      expect(listener).toHaveBeenCalledTimes(2);

      // Resetting to null notifies once, then deduplicates.
      useMirrorStore.getState().setRenderDiagnostics(null);
      useMirrorStore.getState().setRenderDiagnostics(null);
      expect(listener).toHaveBeenCalledTimes(3);
      expect(useMirrorStore.getState().renderDiagnostics).toBeNull();
    } finally {
      unsub();
    }
  });
});

describe("useMirrorStore session lifecycle", () => {
  afterEach(() => {
    useMirrorStore.setState(useMirrorStore.getInitialState());
  });

  it("clears session data on takeover and preserves the viewer's stream preferences", () => {
    const store = useMirrorStore.getState();
    store.setStatus("connected");
    store.setResolutionScale(75);
    store.setQualityPreset("high");
    store.setSettingsOpen(true);
    store.setAudioEnabled(true);
    store.setRemoteClipboard({ kind: "text", text: "private text" });
    store.recordStatsSnapshot({ width: 1920, height: 1080, fps: 60, totalRxBytes: 2048 });

    store.endSession("Another connection took over");
    expect(useMirrorStore.getState()).toMatchObject({
      status: "disconnected",
      lastError: "Another connection took over",
      settingsOpen: false,
      audioEnabled: false,
      remoteClipboard: null,
      stats: useMirrorStore.getInitialState().stats,
      trafficHistory: [],
      resolutionScale: 75,
      qualityPreset: "high",
      qualityPresetOverridden: true,
    });
  });

  it("records traffic samples and caps rolling window at MAX_TRAFFIC_SAMPLES", () => {
    const store = useMirrorStore.getState();
    for (let i = 0; i < MAX_TRAFFIC_SAMPLES + 15; i += 1) {
      store.recordStatsSnapshot(
        {
          rxKbps: 1000 + i * 10,
          txKbps: 15 + i,
          bitrateKbps: 950 + i * 10,
          audioBitrateKbps: 64,
          targetBitrateKbps: 9000,
          totalRxBytes: (i + 1) * 100_000,
          totalTxBytes: (i + 1) * 1_000,
          rttMs: 12,
          fps: 60,
        },
        10_000 + i * 500,
      );
    }

    const state = useMirrorStore.getState();
    expect(state.trafficHistory).toHaveLength(MAX_TRAFFIC_SAMPLES);
    expect(state.trafficHistory[0].rxKbps).toBe(1000 + 15 * 10);
    expect(state.trafficHistory[state.trafficHistory.length - 1].rxKbps).toBe(
      1000 + (MAX_TRAFFIC_SAMPLES + 14) * 10,
    );
  });

  it("resets history with byte offset mid-session and clears fully on disconnect", () => {
    const store = useMirrorStore.getState();
    store.recordStatsSnapshot(
      {
        rxKbps: 4200,
        txKbps: 32,
        totalRxBytes: 5_000_000,
        totalTxBytes: 42_000,
      },
      20_000,
    );

    store.resetTrafficHistory();
    let state = useMirrorStore.getState();
    expect(state.trafficHistory).toEqual([]);
    expect(state.trafficBytesOffset).toEqual({ rx: 5_000_000, tx: 42_000 });

    store.endSession();
    state = useMirrorStore.getState();
    expect(state.trafficHistory).toEqual([]);
    expect(state.trafficBytesOffset).toEqual({ rx: 0, tx: 0 });
    expect(state.stats.totalRxBytes).toBe(0);
    expect(state.stats.totalTxBytes).toBe(0);
  });

  it("clamps trafficBytesOffset back to zero if session byte totals drop below offset", () => {
    const store = useMirrorStore.getState();
    store.recordStatsSnapshot(
      { rxKbps: 3000, txKbps: 20, totalRxBytes: 2_000_000, totalTxBytes: 15_000 },
      30_000,
    );
    store.resetTrafficHistory();
    expect(useMirrorStore.getState().trafficBytesOffset).toEqual({ rx: 2_000_000, tx: 15_000 });

    // Simulate a recreated client whose cumulative counters restart from a smaller value.
    store.recordStatsSnapshot(
      { rxKbps: 1500, txKbps: 10, totalRxBytes: 50_000, totalTxBytes: 500 },
      31_000,
    );
    expect(useMirrorStore.getState().trafficBytesOffset).toEqual({ rx: 0, tx: 0 });
  });
});
