import { create } from "zustand";
import type {
  CodecPreferenceWire,
  DisplayInfo,
  ModifierMapSetting,
  ResolutionScaleWire,
  VideoCodecWire,
} from "../engine";

export type ConnectionStatus = "disconnected" | "authenticating" | "connecting" | "connected";
export type QualityPreset = "low" | "medium" | "high";

export interface StreamStats {
  fps: number;
  bitrateKbps: number;
  targetBitrateKbps: number;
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
  settingsOpen: boolean;
  fullscreen: boolean;
  keyboardLocked: boolean;
  audioEnabled: boolean;
  displays: DisplayInfo[];
  activeDisplayIndex: number;
  remoteClipboard: RemoteClipboardItem | null;
  capabilities: ProbedCapabilities;
  stats: StreamStats;
  setStatus: (status: ConnectionStatus) => void;
  setLastError: (error: string | null) => void;
  setQualityPreset: (preset: QualityPreset) => void;
  setResolutionScale: (scale: ResolutionScaleWire) => void;
  setCodecPreference: (pref: CodecPreferenceWire) => void;
  setModifierMode: (mode: ModifierMapSetting) => void;
  setSettingsOpen: (open: boolean) => void;
  setFullscreen: (fullscreen: boolean) => void;
  setKeyboardLocked: (locked: boolean) => void;
  setAudioEnabled: (enabled: boolean) => void;
  setDisplayList: (displays: DisplayInfo[], activeIndex: number) => void;
  setRemoteClipboard: (item: RemoteClipboardItem | null) => void;
  setCapabilities: (caps: ProbedCapabilities) => void;
  updateStats: (stats: Partial<StreamStats>) => void;
}

export const useMirrorStore = create<MirrorState>((set) => ({
  status: "disconnected",
  lastError: null,
  qualityPreset: "medium",
  qualityPresetOverridden: false,
  resolutionScale: 100,
  codecPreference: "auto",
  modifierMode: "auto",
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
    rttMs: 0,
    droppedFrames: 0,
    width: 0,
    height: 0,
    codec: "avc1.640033",
    videoCodec: "h264",
  },
  setStatus: (status) => set({ status }),
  setLastError: (lastError) => set({ lastError }),
  setQualityPreset: (qualityPreset) => set({ qualityPreset, qualityPresetOverridden: true }),
  setResolutionScale: (resolutionScale) => set({ resolutionScale }),
  setCodecPreference: (codecPreference) => set({ codecPreference }),
  setModifierMode: (modifierMode) => set({ modifierMode }),
  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
  setFullscreen: (fullscreen) => set({ fullscreen }),
  setKeyboardLocked: (keyboardLocked) => set({ keyboardLocked }),
  setAudioEnabled: (audioEnabled) => set({ audioEnabled }),
  setDisplayList: (displays, activeDisplayIndex) => set({ displays, activeDisplayIndex }),
  setRemoteClipboard: (remoteClipboard) => set({ remoteClipboard }),
  setCapabilities: (capabilities) => set({ capabilities }),
  updateStats: (partial) => set((state) => ({ stats: { ...state.stats, ...partial } })),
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
