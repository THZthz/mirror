import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultKeyboard, mac, mapModifier, type RenderDiagnostics } from "../engine";
import {
  CONFIRM_BEFORE_UNLOAD_STORAGE_KEY,
  CONNECTION_PROFILE_STORAGE_KEY,
  CURSOR_MODE_STORAGE_KEY,
  TARGET_FPS_STORAGE_KEY,
  TRANSPORT_PREFERENCE_STORAGE_KEY,
  getReconnectSyncPreferences,
  loadConnectionProfile,
  loadCursorMode,
  loadTargetFps,
  loadTransportPreference,
  IMAGE_ENHANCEMENT_STORAGE_KEY,
  MAX_TRAFFIC_SAMPLES,
  KEYBOARD_STORAGE_KEY,
  loadConfirmBeforeUnload,
  loadImageEnhancementPreferences,
  loadKeyboard,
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

describe("stream overrides", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    useMirrorStore.setState(useMirrorStore.getInitialState());
  });

  it("keeps server telemetry separate from saved viewer choices", () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    const store = useMirrorStore.getState();
    store.updateStats({ connectionProfile: "wired-lan", targetFps: 30 });
    expect(getReconnectSyncPreferences(useMirrorStore.getState())).toMatchObject({
      connectionProfile: null, targetFps: null,
    });
    expect(storage.length).toBe(0);
    store.setConnectionProfile("direct");
    store.setTargetFps(120);
    store.endSession();
    expect(loadConnectionProfile()).toBe("direct");
    expect(loadTargetFps()).toBe(120);
    expect(getReconnectSyncPreferences(useMirrorStore.getState())).toMatchObject({
      connectionProfile: "direct", targetFps: 120,
    });
    expect(useMirrorStore.getState().stats).toMatchObject({ connectionProfile: "tunnel", targetFps: 60 });
  });

  it("ignores unknown and out-of-range saved options", () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    storage.setItem(CONNECTION_PROFILE_STORAGE_KEY, "unknown");
    storage.setItem(TARGET_FPS_STORAGE_KEY, "360");
    expect(loadConnectionProfile()).toBeNull();
    expect(loadTargetFps()).toBeNull();
  });

  it("persists valid transport preferences separately from host availability and the active link", () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    const store = useMirrorStore.getState();
    expect(loadTransportPreference()).toBe("auto");
    storage.setItem(TRANSPORT_PREFERENCE_STORAGE_KEY, "dual-ws");
    expect(loadTransportPreference()).toBe("auto");
    store.setWebrtcEnabled(true);
    store.updateStats({ transportMode: "webrtc", ipFamily: "IPv6", rtcRttMs: 2 });
    store.setStatus("connecting");
    expect(useMirrorStore.getState().stats).toMatchObject({ transportMode: null, ipFamily: null, rtcRttMs: null });
    for (const preference of ["webrtc", "wss", "auto"] as const) {
      store.setTransportPreference(preference);
      store.setTransportPreference("invalid" as "webrtc");
      store.endSession();
      expect(loadTransportPreference()).toBe(preference);
      expect(useMirrorStore.getState()).toMatchObject({ transportPreference: preference, webrtcEnabled: true });
    }
    expect(storage.length).toBe(1);
  });

  it("defaults to local and remembers valid cursor preferences across sessions", () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    expect(useMirrorStore.getInitialState().cursorMode).toBe("local");
    storage.setItem(CURSOR_MODE_STORAGE_KEY, "unknown");
    expect(loadCursorMode()).toBe("local");
    const store = useMirrorStore.getState();
    store.setCursorMode("embedded");
    store.setCursorMode("invalid" as "local");
    store.endSession();
    expect(loadCursorMode()).toBe("embedded");
    expect(useMirrorStore.getState().cursorMode).toBe("embedded");
    store.setCursorMode("local");
    expect(storage.getItem(CURSOR_MODE_STORAGE_KEY)).toBe("local");
    vi.stubGlobal("localStorage", {
      getItem() { throw new Error("SecurityError"); },
      setItem() { throw new Error("QuotaExceededError"); },
    });
    expect(loadCursorMode()).toBe("local");
    store.setCursorMode("embedded");
    expect(useMirrorStore.getState().cursorMode).toBe("embedded");
  });
});

describe("useMirrorStore keyboard preferences", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    useMirrorStore.setState(useMirrorStore.getInitialState());
  });

  it("uses platform defaults when storage is missing or malformed", () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    for (const invalid of ["", "unknown", "null", "0", "{", '"false"', '{}']) {
      storage.setItem(KEYBOARD_STORAGE_KEY, invalid);
      storage.setItem(CONFIRM_BEFORE_UNLOAD_STORAGE_KEY, invalid);
      expect(loadKeyboard()).toEqual(defaultKeyboard());
      expect(loadConfirmBeforeUnload()).toBe(true);
    }
  });

  it("keeps existing explicit modifier choices until a keyboard profile is saved", () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    storage.setItem("mirror.modifierMode.v1", "win_alt_to_cmd");
    expect(mapModifier(loadKeyboard(), "AltLeft")).toBe("MetaLeft");
    storage.setItem("mirror.modifierMode.v1", "win_left_ctrl_to_cmd");
    expect(loadKeyboard().active).toBe("everyday");
    useMirrorStore.getState().setKeyboardProfile("terminal");
    expect(loadKeyboard().active).toBe("terminal");
  });

  it("persists per-profile rules, modifiers, favorites and close guard across sessions", () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    const store = useMirrorStore.getState();
    store.setConfirmBeforeUnload(false);
    store.setKeyboard({ ...defaultKeyboard(), favorites: ["Escape"] });
    store.setKeyboardProfile("terminal");
    const rule = { source: { key: "F8", modifiers: [] }, target: mac("KeyC", "MetaLeft"), enabled: true };
    store.updateProfile({ rules: [rule], modifiers: { AltRight: "MetaRight" } });
    store.updateProfile({ rules: [rule, rule] });
    store.setKeyboardProfile("mac");
    store.setKeyboardBypassed(true);
    store.setKeyboardMenuOpen(true);
    store.setFullscreen(true);
    store.setKeyboardLockState("locked");
    store.endSession();
    const saved = loadKeyboard();
    expect(saved.active).toBe("mac");
    expect(saved.favorites).toEqual(["Escape"]);
    expect(saved.profiles.mac.rules).toEqual([]);
    expect(saved.profiles.terminal).toEqual({ rules: [rule], modifiers: { AltRight: "MetaRight" } });
    expect(useMirrorStore.getState()).toMatchObject({
      keyboard: saved, keyboardBypassed: false, confirmBeforeUnload: false, keyboardMenuOpen: false,
      fullscreen: false, keyboardLockState: "inactive", keyboardLocked: false,
    });
    expect(loadConfirmBeforeUnload()).toBe(false);
    expect(storage.length).toBe(2);
  });

  it("applies changes in memory when storage denies reads and writes", () => {
    vi.stubGlobal("localStorage", {
      getItem() { throw new Error("SecurityError"); },
      setItem() { throw new Error("QuotaExceededError"); },
    });
    expect(loadKeyboard()).toEqual(defaultKeyboard());
    expect(loadConfirmBeforeUnload()).toBe(true);
    const store = useMirrorStore.getState();
    store.setKeyboardProfile("terminal");
    store.setConfirmBeforeUnload(false);
    expect(useMirrorStore.getState()).toMatchObject({
      keyboard: { active: "terminal" }, confirmBeforeUnload: false,
    });
  });

  it("initializes and updates preferences when accessing localStorage itself throws", async () => {
    vi.stubGlobal("localStorage", undefined);
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() { throw new DOMException("Storage denied", "SecurityError"); },
    });
    vi.resetModules();
    const { useMirrorStore: isolated } = await import("./useMirrorStore");
    expect(isolated.getState()).toMatchObject({
      scalingMode: "auto", casSharpness: 0.25, keyboard: defaultKeyboard(), confirmBeforeUnload: true,
    });
    const store = isolated.getState();
    store.setScalingMode("lanczos2");
    store.setCasSharpness(0.5);
    store.setKeyboardProfile("terminal");
    store.setConfirmBeforeUnload(false);
    expect(isolated.getState()).toMatchObject({
      scalingMode: "lanczos2", casSharpness: 0.5, keyboard: { active: "terminal" }, confirmBeforeUnload: false,
    });
  });
});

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
      mode: "webgpu-cas",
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
      mode: "webgpu-cas",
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

  it("switches between Settings and the keyboard menu in a single update in either direction", () => {
    const store = useMirrorStore.getState();
    const transitions: boolean[][] = [];
    const unsubscribe = useMirrorStore.subscribe(({ settingsOpen, keyboardMenuOpen }) => {
      transitions.push([settingsOpen, keyboardMenuOpen]);
    });
    store.setSettingsOpen(true);
    store.setKeyboardMenuOpen(true);
    store.setSettingsOpen(true);
    unsubscribe();
    expect(transitions).toEqual([[true, false], [false, true], [true, false]]);
  });

  it("keeps keyboard lock state and its compatibility flag in sync", () => {
    const store = useMirrorStore.getState();
    store.setFullscreen(true);
    for (const state of ["locked", "failed", "unsupported", "inactive"] as const) {
      store.setKeyboardLockState(state);
      expect(useMirrorStore.getState()).toMatchObject({
        keyboardLockState: state, keyboardLocked: state === "locked",
      });
    }
    store.setKeyboardLocked(true);
    expect(useMirrorStore.getState().keyboardLockState).toBe("locked");
    store.setKeyboardLocked(false);
    expect(useMirrorStore.getState().keyboardLockState).toBe("inactive");
    store.setKeyboardLocked(true);
    store.setFullscreen(false);
    expect(useMirrorStore.getState()).toMatchObject({ keyboardLockState: "inactive", keyboardLocked: false });
  });

  it("clears session data on takeover and preserves the viewer's stream preferences", () => {
    const store = useMirrorStore.getState();
    store.setStatus("connected");
    store.setResolutionScale(75);
    store.setQualityPreset("high");
    store.setSettingsOpen(true);
    store.setCapabilities({ hevc420: true, hevc422: true, hevcMain10: true, hevc444: true });
    store.setRemoteClipboard({ kind: "text", text: "private text" });
    store.recordStatsSnapshot({ width: 1920, height: 1080, fps: 60, totalRxBytes: 2048 });

    store.endSession("Another connection took over");
    expect(useMirrorStore.getState()).toMatchObject({
      status: "disconnected",
      lastError: "Another connection took over",
      settingsOpen: false,
      capabilities: { hevc420: false, hevc422: false, hevcMain10: false, hevc444: false },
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
