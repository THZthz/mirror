import { create } from "zustand";
import {
  DEFAULT_RENDERER_OPTIONS,
  renderDiagnosticsEqual,
  type CodecPreferenceWire,
  type DisplayInfo,
  type ModifierMapSetting,
  type RenderDiagnostics,
  type ResolutionScaleWire,
  type ScalingMode,
  type VideoCodecWire,
} from "../engine";

export type ConnectionStatus = "disconnected" | "authenticating" | "connecting" | "connected";
export type QualityPreset = "low" | "medium" | "high";

export const IMAGE_ENHANCEMENT_STORAGE_KEY = "mirror.imageEnhancement.v1";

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
  if (typeof localStorage === "undefined") {
    return defaults;
  }
  try {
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
  if (typeof localStorage === "undefined") {
    return;
  }
  try {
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
  audioBitrateKbps: number;
  targetBitrateKbps: number;
  rttMs: number;
  fps: number;
}

export interface StreamStats {
  fps: number;
  bitrateKbps: number;
  targetBitrateKbps: number;
  rxKbps: number;
  txKbps: number;
  audioBitrateKbps: number;
  totalRxBytes: number;
  totalTxBytes: number;
  rttMs: number;
  droppedFrames: number;
  width: number;
  height: number;
  codec: string;
  videoCodec: VideoCodecWire;
}

export type RemoteClipboardItem =
  | { kind: "text"; text: string }
  | { kind: "image"; imageId: string; byteLen: number };

export interface ProbedCapabilities {
  hevc420: boolean;
  hevc422: boolean;
  opusAudio: boolean;
}

interface MirrorState {
  status: ConnectionStatus;
  lastError: string | null;
  qualityPreset: QualityPreset;
  qualityPresetOverridden: boolean;
  resolutionScale: ResolutionScaleWire;
  codecPreference: CodecPreferenceWire;
  modifierMode: ModifierMapSetting;
  scalingMode: ScalingMode;
  casSharpness: number;
  renderDiagnostics: RenderDiagnostics | null;
  settingsOpen: boolean;
  fullscreen: boolean;
  keyboardLocked: boolean;
  audioEnabled: boolean;
  displays: DisplayInfo[];
  activeDisplayIndex: number;
  remoteClipboard: RemoteClipboardItem | null;
  capabilities: ProbedCapabilities;
  stats: StreamStats;
  trafficHistory: TrafficSample[];
  trafficBytesOffset: { rx: number; tx: number };
  setStatus: (status: ConnectionStatus) => void;
  setLastError: (error: string | null) => void;
  setQualityPreset: (preset: QualityPreset) => void;
  setResolutionScale: (scale: ResolutionScaleWire) => void;
  setCodecPreference: (pref: CodecPreferenceWire) => void;
  setModifierMode: (mode: ModifierMapSetting) => void;
  setScalingMode: (mode: ScalingMode) => void;
  setCasSharpness: (sharpness: number) => void;
  setRenderDiagnostics: (diagnostics: RenderDiagnostics | null) => void;
  setSettingsOpen: (open: boolean) => void;
  setFullscreen: (fullscreen: boolean) => void;
  setKeyboardLocked: (locked: boolean) => void;
  setAudioEnabled: (enabled: boolean) => void;
  setDisplayList: (displays: DisplayInfo[], activeIndex: number) => void;
  setRemoteClipboard: (item: RemoteClipboardItem | null) => void;
  setCapabilities: (caps: ProbedCapabilities) => void;
  updateStats: (stats: Partial<StreamStats>) => void;
  recordStatsSnapshot: (stats: Partial<StreamStats>, timestampMs?: number) => void;
  resetTrafficHistory: () => void;
  clearTrafficHistory: () => void;
}

const initialImagePrefs = loadImageEnhancementPreferences();

export const useMirrorStore = create<MirrorState>((set) => ({
  status: "disconnected",
  lastError: null,
  qualityPreset: "medium",
  qualityPresetOverridden: false,
  resolutionScale: 100,
  codecPreference: "auto",
  modifierMode: "auto",
  scalingMode: initialImagePrefs.scalingMode,
  casSharpness: initialImagePrefs.casSharpness,
  renderDiagnostics: null,
  settingsOpen: false,
  fullscreen: false,
  keyboardLocked: false,
  audioEnabled: false,
  displays: [],
  activeDisplayIndex: 0,
  remoteClipboard: null,
  capabilities: {
    hevc420: false,
    hevc422: false,
    opusAudio: false,
  },
  stats: {
    fps: 0,
    bitrateKbps: 9000,
    targetBitrateKbps: 9000,
    rxKbps: 0,
    txKbps: 0,
    audioBitrateKbps: 0,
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
  setStatus: (status) => set({ status }),
  setLastError: (lastError) => set({ lastError }),
  setQualityPreset: (qualityPreset) => set({ qualityPreset, qualityPresetOverridden: true }),
  setResolutionScale: (resolutionScale) => set({ resolutionScale }),
  setCodecPreference: (codecPreference) => set({ codecPreference }),
  setModifierMode: (modifierMode) => set({ modifierMode }),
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
  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
  setFullscreen: (fullscreen) => set({ fullscreen }),
  setKeyboardLocked: (keyboardLocked) => set({ keyboardLocked }),
  setAudioEnabled: (audioEnabled) => set({ audioEnabled }),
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
        audioBitrateKbps: nextStats.audioBitrateKbps,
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
  clearTrafficHistory: () =>
    set((state) => ({
      trafficHistory: [],
      trafficBytesOffset: { rx: 0, tx: 0 },
      stats: {
        ...state.stats,
        rxKbps: 0,
        txKbps: 0,
        audioBitrateKbps: 0,
        totalRxBytes: 0,
        totalTxBytes: 0,
      },
    })),
}));

export interface ReconnectSyncPreferences {
  qualityPreset: QualityPreset | null;
  resolutionScale: ResolutionScaleWire;
}

/**
 * Computes preferences to re-sync after WebSocket connect/reconnect.
 * Only sends qualityPreset when the user explicitly overrode it in the UI so initial
 * connects do not clobber server `.env`/CLI bitrate settings.
 */
export function getReconnectSyncPreferences(
  state: Pick<MirrorState, "qualityPreset" | "qualityPresetOverridden" | "resolutionScale">,
): ReconnectSyncPreferences {
  return {
    qualityPreset: state.qualityPresetOverridden ? state.qualityPreset : null,
    resolutionScale: state.resolutionScale,
  };
}
