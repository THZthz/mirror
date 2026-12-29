import { create } from "zustand";
import {
  CONNECTION_PROFILES,
  CURSOR_MODES,
  DEFAULT_PIPELINE_STATS,
  DEFAULT_RENDERER_OPTIONS,
  TARGET_FPS_OPTIONS,
  TRANSPORT_PREFERENCES,
  MODIFIERS,
  defaultKeyboard,
  remapKeyboardCode,
  validKeyboard,
  renderDiagnosticsEqual,
  type ClientStatsSnapshot,
  type CodecPreferenceWire,
  type ConnectionProfile,
  type CursorMode,
  type DisplayInfo,
  type Modifier,
  type KeyboardPreferences,
  type KeyboardProfile,
  type ProfileOptions,
  type RenderDiagnostics,
  type ResolutionScaleWire,
  type ScalingMode,
  type TargetFps,
  type TransportPreference,
} from "../engine";

export type ConnectionStatus = "disconnected" | "authenticating" | "connecting" | "connected";
export type QualityPreset = "low" | "medium" | "high";
export type KeyboardLockState = "inactive" | "locked" | "unsupported" | "failed";

export const CONNECTION_PROFILE_STORAGE_KEY = "mirror.connectionProfile.v1";
export const TRANSPORT_PREFERENCE_STORAGE_KEY = "mirror.transportPreference.v1";
export const CURSOR_MODE_STORAGE_KEY = "mirror.cursorMode.v1";
export const TARGET_FPS_STORAGE_KEY = "mirror.targetFps.v1";
export const IMAGE_ENHANCEMENT_STORAGE_KEY = "mirror.imageEnhancement.v1";
export const KEYBOARD_STORAGE_KEY = "mirror.keyboard.v1";
export const CONFIRM_BEFORE_UNLOAD_STORAGE_KEY = "mirror.confirmBeforeUnload.v1";

function readPreference(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function savePreference(key: string, value: string | number | boolean): void {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // Preferences still apply to this session when storage is unavailable.
  }
}

export function loadConnectionProfile(): ConnectionProfile | null {
  const saved = readPreference(CONNECTION_PROFILE_STORAGE_KEY);
  return CONNECTION_PROFILES.find((profile) => profile === saved) ?? null;
}

export function loadTransportPreference(): TransportPreference {
  const saved = readPreference(TRANSPORT_PREFERENCE_STORAGE_KEY);
  return TRANSPORT_PREFERENCES.find((preference) => preference === saved) ?? "auto";
}

export function loadCursorMode(): CursorMode {
  const saved = readPreference(CURSOR_MODE_STORAGE_KEY);
  return CURSOR_MODES.find((mode) => mode === saved) ?? "local";
}

export function loadTargetFps(): TargetFps | null {
  const saved = readPreference(TARGET_FPS_STORAGE_KEY);
  return TARGET_FPS_OPTIONS.find((fps) => String(fps) === saved) ?? null;
}

export function loadKeyboard(): KeyboardPreferences {
  const saved = readPreference(KEYBOARD_STORAGE_KEY);
  if (saved !== null) {
    try {
      const parsed: unknown = JSON.parse(saved);
      if (validKeyboard(parsed)) return parsed;
    } catch { /* Ignore a truncated preference. */ }
    return defaultKeyboard();
  }

  const prefs = defaultKeyboard();
  const preset = readPreference("mirror.modifierMode.v1");
  if (preset === "win_left_ctrl_to_cmd") prefs.active = "everyday";
  if (preset === "passthrough") prefs.active = "mac";
  if (preset === "win_alt_to_cmd" || preset === "win_ctrl_to_cmd") {
    prefs.active = "custom";
    for (const code of MODIFIERS) {
      prefs.profiles.custom.modifiers[code] = remapKeyboardCode(code, preset) as Modifier;
    }
  }
  return prefs;
}

export function loadConfirmBeforeUnload(): boolean {
  return readPreference(CONFIRM_BEFORE_UNLOAD_STORAGE_KEY) !== "false";
}

function keyboardLockStatus(keyboardLockState: KeyboardLockState) {
  return { keyboardLockState, keyboardLocked: keyboardLockState === "locked" };
}

const VALID_SCALING_MODES: ReadonlySet<ScalingMode> = new Set([
  "auto",
  "catmull-rom",
  "lanczos2",
  "bilinear",
]);

export interface ImageEnhancementPreferences {
  scalingMode: ScalingMode;
  casSharpness: number;
}

export function isValidScalingMode(value: unknown): value is ScalingMode {
  return typeof value === "string" && VALID_SCALING_MODES.has(value as ScalingMode);
}

export function normalizeCasSharpness(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_RENDERER_OPTIONS.casSharpness;
  }
  const clamped = Math.min(1, Math.max(0, value));
  return Math.round(clamped * 100) / 100;
}

export function loadImageEnhancementPreferences(): ImageEnhancementPreferences {
  const defaults: ImageEnhancementPreferences = {
    scalingMode: DEFAULT_RENDERER_OPTIONS.scalingMode,
    casSharpness: DEFAULT_RENDERER_OPTIONS.casSharpness,
  };
  try {
    if (typeof localStorage === "undefined") return defaults;
    const raw = localStorage.getItem(IMAGE_ENHANCEMENT_STORAGE_KEY);
    if (!raw) {
      return defaults;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return defaults;
    }
    const record = parsed as Record<string, unknown>;
    return {
      scalingMode: isValidScalingMode(record.scalingMode)
        ? record.scalingMode
        : defaults.scalingMode,
      casSharpness: normalizeCasSharpness(record.casSharpness),
    };
  } catch {
    return defaults;
  }
}

export function saveImageEnhancementPreferences(prefs: ImageEnhancementPreferences): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(
      IMAGE_ENHANCEMENT_STORAGE_KEY,
      JSON.stringify({
        scalingMode: prefs.scalingMode,
        casSharpness: prefs.casSharpness,
      }),
    );
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export const MAX_TRAFFIC_SAMPLES = 120;

export interface TrafficSample {
  timestampMs: number;
  rxKbps: number;
  txKbps: number;
  videoBitrateKbps: number;
  targetBitrateKbps: number;
  rttMs: number;
  fps: number;
}

export type StreamStats = ClientStatsSnapshot;

export type RemoteClipboardItem =
  | { kind: "text"; text: string }
  | { kind: "image"; imageId: string; byteLen: number };

export interface ProbedCapabilities {
  hevc420: boolean;
  hevc422: boolean;
  hevcMain10: boolean;
  hevc444: boolean;
}

interface MirrorState {
  status: ConnectionStatus;
  lastError: string | null;
  webrtcEnabled: boolean;
  transportPreference: TransportPreference;
  connectionProfileOverride: ConnectionProfile | null;
  targetFpsOverride: TargetFps | null;
  qualityPreset: QualityPreset;
  qualityPresetOverridden: boolean;
  resolutionScale: ResolutionScaleWire;
  codecPreference: CodecPreferenceWire;
  cursorMode: CursorMode;
  keyboard: KeyboardPreferences;
  keyboardBypassed: boolean;
  settingsPage: "stream" | "keyboard";
  confirmBeforeUnload: boolean;
  scalingMode: ScalingMode;
  casSharpness: number;
  renderDiagnostics: RenderDiagnostics | null;
  settingsOpen: boolean;
  keyboardMenuOpen: boolean;
  fullscreen: boolean;
  keyboardLockState: KeyboardLockState;
  keyboardLocked: boolean;
  displays: DisplayInfo[];
  activeDisplayIndex: number;
  remoteClipboard: RemoteClipboardItem | null;
  capabilities: ProbedCapabilities;
  stats: StreamStats;
  trafficHistory: TrafficSample[];
  trafficBytesOffset: { rx: number; tx: number };
  setStatus: (status: ConnectionStatus) => void;
  endSession: (lastError?: string | null) => void;
  setLastError: (error: string | null) => void;
  setWebrtcEnabled: (enabled: boolean) => void;
  setTransportPreference: (preference: TransportPreference) => void;
  setConnectionProfile: (profile: ConnectionProfile) => void;
  setTargetFps: (fps: TargetFps) => void;
  setQualityPreset: (preset: QualityPreset) => void;
  setResolutionScale: (scale: ResolutionScaleWire) => void;
  setCodecPreference: (pref: CodecPreferenceWire) => void;
  setCursorMode: (mode: CursorMode) => void;
  setKeyboard: (keyboard: KeyboardPreferences) => void;
  setKeyboardProfile: (active: KeyboardProfile) => void;
  updateProfile: (patch: Partial<ProfileOptions>) => void;
  setKeyboardBypassed: (bypassed: boolean) => void;
  setConfirmBeforeUnload: (enabled: boolean) => void;
  setScalingMode: (mode: ScalingMode) => void;
  setCasSharpness: (sharpness: number) => void;
  setRenderDiagnostics: (diagnostics: RenderDiagnostics | null) => void;
  setSettingsOpen: (open: boolean, page?: "stream" | "keyboard") => void;
  setKeyboardMenuOpen: (open: boolean) => void;
  setFullscreen: (fullscreen: boolean) => void;
  setKeyboardLockState: (state: KeyboardLockState) => void;
  setKeyboardLocked: (locked: boolean) => void;
  setDisplayList: (displays: DisplayInfo[], activeIndex: number) => void;
  setRemoteClipboard: (item: RemoteClipboardItem | null) => void;
  setCapabilities: (caps: ProbedCapabilities) => void;
  updateStats: (stats: Partial<StreamStats>) => void;
  recordStatsSnapshot: (stats: Partial<StreamStats>, timestampMs?: number) => void;
  resetTrafficHistory: () => void;
}

const initialImagePrefs = loadImageEnhancementPreferences();

// Reset host data and controls together when a session ends. Stream preferences survive.
const initialSessionState = {
  status: "disconnected",
  lastError: null,
  renderDiagnostics: null,
  settingsOpen: false,
  settingsPage: "stream",
  keyboardBypassed: false,
  keyboardMenuOpen: false,
  fullscreen: false,
  ...keyboardLockStatus("inactive"),
  displays: [],
  activeDisplayIndex: 0,
  remoteClipboard: null,
  capabilities: {
    hevc420: false,
    hevc422: false,
    hevcMain10: false,
    hevc444: false,
  },
  stats: {
    ...DEFAULT_PIPELINE_STATS,
    fps: 0,
    bitrateKbps: 9000,
    targetBitrateKbps: 9000,
    rxKbps: 0,
    txKbps: 0,
    totalRxBytes: 0,
    totalTxBytes: 0,
    rttMs: 0,
    droppedFrames: 0,
    width: 0,
    height: 0,
    codec: "avc1.640033",
    videoCodec: "h264",
  },
  trafficHistory: [],
  trafficBytesOffset: { rx: 0, tx: 0 },
} satisfies Partial<MirrorState>;

export const useMirrorStore = create<MirrorState>((set, get) => ({
  ...initialSessionState,
  webrtcEnabled: false,
  transportPreference: loadTransportPreference(),
  connectionProfileOverride: loadConnectionProfile(),
  targetFpsOverride: loadTargetFps(),
  qualityPreset: "medium",
  qualityPresetOverridden: false,
  resolutionScale: 100,
  codecPreference: "auto",
  cursorMode: loadCursorMode(),
  keyboard: loadKeyboard(),
  confirmBeforeUnload: loadConfirmBeforeUnload(),
  scalingMode: initialImagePrefs.scalingMode,
  casSharpness: initialImagePrefs.casSharpness,
  setStatus: (status) => set((state) => status === "connected" ? { status } : {
    status,
    keyboardMenuOpen: false,
    stats: { ...state.stats, transportMode: null, ipFamily: null, rtcRttMs: null, rtcFallbackReason: null },
  }),
  endSession: (lastError = null) => set({ ...initialSessionState, lastError }),
  setLastError: (lastError) => set({ lastError }),
  setWebrtcEnabled: (webrtcEnabled) => set({ webrtcEnabled }),
  setTransportPreference: (transportPreference) => {
    if (!TRANSPORT_PREFERENCES.includes(transportPreference)) return;
    savePreference(TRANSPORT_PREFERENCE_STORAGE_KEY, transportPreference);
    set({ transportPreference });
  },
  setConnectionProfile: (profile) => {
    if (!CONNECTION_PROFILES.includes(profile)) return;
    savePreference(CONNECTION_PROFILE_STORAGE_KEY, profile);
    set({ connectionProfileOverride: profile });
  },
  setTargetFps: (fps) => {
    if (!TARGET_FPS_OPTIONS.includes(fps)) return;
    savePreference(TARGET_FPS_STORAGE_KEY, fps);
    set({ targetFpsOverride: fps });
  },
  setQualityPreset: (qualityPreset) => set({ qualityPreset, qualityPresetOverridden: true }),
  setResolutionScale: (resolutionScale) => set({ resolutionScale }),
  setCodecPreference: (codecPreference) => set({ codecPreference }),
  setCursorMode: (cursorMode) => {
    if (!CURSOR_MODES.includes(cursorMode)) return;
    savePreference(CURSOR_MODE_STORAGE_KEY, cursorMode);
    set({ cursorMode });
  },
  setKeyboard: (keyboard) => {
    if (!validKeyboard(keyboard)) return;
    savePreference(KEYBOARD_STORAGE_KEY, JSON.stringify(keyboard));
    set({ keyboard, keyboardBypassed: get().keyboardBypassed && keyboard.active === get().keyboard.active });
  },
  setKeyboardProfile: (active) => {
    const { keyboard, setKeyboard } = get();
    if (keyboard.active !== active) setKeyboard({ ...keyboard, active });
  },
  updateProfile: (patch) => {
    const { keyboard, setKeyboard } = get();
    const { profiles, active } = keyboard;
    setKeyboard({ ...keyboard, profiles: { ...profiles, [active]: { ...profiles[active], ...patch } } });
  },
  setKeyboardBypassed: (keyboardBypassed) => set({ keyboardBypassed }),
  setConfirmBeforeUnload: (confirmBeforeUnload) => {
    if (typeof confirmBeforeUnload !== "boolean") return;
    savePreference(CONFIRM_BEFORE_UNLOAD_STORAGE_KEY, confirmBeforeUnload);
    set({ confirmBeforeUnload });
  },
  setScalingMode: (mode) =>
    set((state) => {
      if (!isValidScalingMode(mode)) {
        return state;
      }
      saveImageEnhancementPreferences({
        scalingMode: mode,
        casSharpness: state.casSharpness,
      });
      return { scalingMode: mode };
    }),
  setCasSharpness: (sharpness) =>
    set((state) => {
      const normalized = normalizeCasSharpness(sharpness);
      saveImageEnhancementPreferences({
        scalingMode: state.scalingMode,
        casSharpness: normalized,
      });
      return { casSharpness: normalized };
    }),
  setRenderDiagnostics: (renderDiagnostics) =>
    set((state) => {
      if (renderDiagnostics === null) {
        return state.renderDiagnostics === null ? state : { renderDiagnostics: null };
      }
      if (renderDiagnosticsEqual(state.renderDiagnostics, renderDiagnostics)) {
        return state;
      }
      return { renderDiagnostics };
    }),
  setSettingsOpen: (settingsOpen, settingsPage = "stream") =>
    set(settingsOpen ? { settingsOpen, settingsPage, keyboardMenuOpen: false } : { settingsOpen }),
  setKeyboardMenuOpen: (keyboardMenuOpen) =>
    set(keyboardMenuOpen ? { keyboardMenuOpen, settingsOpen: false } : { keyboardMenuOpen }),
  setFullscreen: (fullscreen) =>
    set(fullscreen ? { fullscreen } : { fullscreen, ...keyboardLockStatus("inactive") }),
  setKeyboardLockState: (state) => set(keyboardLockStatus(state)),
  setKeyboardLocked: (locked) => set(keyboardLockStatus(locked ? "locked" : "inactive")),
  setDisplayList: (displays, activeDisplayIndex) => set({ displays, activeDisplayIndex }),
  setRemoteClipboard: (remoteClipboard) => set({ remoteClipboard }),
  setCapabilities: (capabilities) => set({ capabilities }),
  updateStats: (partial) => set((state) => ({ stats: { ...state.stats, ...partial } })),
  recordStatsSnapshot: (partial, timestampMs) =>
    set((state) => {
      const nextStats: StreamStats = { ...state.stats, ...partial };
      const sample: TrafficSample = {
        timestampMs: timestampMs ?? Date.now(),
        rxKbps: nextStats.rxKbps,
        txKbps: nextStats.txKbps,
        videoBitrateKbps: nextStats.bitrateKbps,
        targetBitrateKbps: nextStats.targetBitrateKbps,
        rttMs: nextStats.rttMs,
        fps: nextStats.fps,
      };
      const nextHistory =
        state.trafficHistory.length >= MAX_TRAFFIC_SAMPLES
          ? [...state.trafficHistory.slice(state.trafficHistory.length - MAX_TRAFFIC_SAMPLES + 1), sample]
          : [...state.trafficHistory, sample];
      const nextOffsetRx =
        nextStats.totalRxBytes < state.trafficBytesOffset.rx ? 0 : state.trafficBytesOffset.rx;
      const nextOffsetTx =
        nextStats.totalTxBytes < state.trafficBytesOffset.tx ? 0 : state.trafficBytesOffset.tx;
      const offsetChanged =
        nextOffsetRx !== state.trafficBytesOffset.rx ||
        nextOffsetTx !== state.trafficBytesOffset.tx;
      return {
        stats: nextStats,
        trafficHistory: nextHistory,
        ...(offsetChanged ? { trafficBytesOffset: { rx: nextOffsetRx, tx: nextOffsetTx } } : {}),
      };
    }),
  resetTrafficHistory: () =>
    set((state) => ({
      trafficHistory: [],
      trafficBytesOffset: {
        rx: state.stats.totalRxBytes,
        tx: state.stats.totalTxBytes,
      },
    })),
}));

export interface ReconnectSyncPreferences {
  connectionProfile: ConnectionProfile | null;
  targetFps: TargetFps | null;
  qualityPreset: QualityPreset | null;
  resolutionScale: ResolutionScaleWire;
}

/** Preserve the host's configuration until the viewer explicitly chooses an override. */
export function getReconnectSyncPreferences(
  state: Pick<
    MirrorState,
    "qualityPreset" | "qualityPresetOverridden" | "resolutionScale" | "connectionProfileOverride" | "targetFpsOverride"
  >,
): ReconnectSyncPreferences {
  return {
    connectionProfile: state.connectionProfileOverride,
    targetFps: state.targetFpsOverride,
    qualityPreset: state.qualityPresetOverridden ? state.qualityPreset : null,
    resolutionScale: state.resolutionScale,
  };
}
