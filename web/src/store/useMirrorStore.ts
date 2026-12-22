import { create } from "zustand";

export type ConnectionStatus = "disconnected" | "authenticating" | "connecting" | "connected";
export type QualityPreset = "low" | "medium" | "high";

export interface StreamStats {
  fps: number;
  bitrateKbps: number;
  rttMs: number;
  droppedFrames: number;
  width: number;
  height: number;
  codec: string;
}

interface MirrorState {
  status: ConnectionStatus;
  lastError: string | null;
  qualityPreset: QualityPreset;
  settingsOpen: boolean;
  fullscreen: boolean;
  stats: StreamStats;
  setStatus: (status: ConnectionStatus) => void;
  setLastError: (error: string | null) => void;
  setQualityPreset: (preset: QualityPreset) => void;
  setSettingsOpen: (open: boolean) => void;
  setFullscreen: (fullscreen: boolean) => void;
  updateStats: (stats: Partial<StreamStats>) => void;
}

export const useMirrorStore = create<MirrorState>((set) => ({
  status: "disconnected",
  lastError: null,
  qualityPreset: "medium",
  settingsOpen: false,
  fullscreen: false,
  stats: {
    fps: 0,
    bitrateKbps: 9000,
    rttMs: 0,
    droppedFrames: 0,
    width: 0,
    height: 0,
    codec: "avc1.640033",
  },
  setStatus: (status) => set({ status }),
  setLastError: (lastError) => set({ lastError }),
  setQualityPreset: (qualityPreset) => set({ qualityPreset }),
  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
  setFullscreen: (fullscreen) => set({ fullscreen }),
  updateStats: (partial) =>
    set((state) => ({ stats: { ...state.stats, ...partial } })),
}));
