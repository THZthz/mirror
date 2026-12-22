import { create } from "zustand";

export type ConnectionStatus = "disconnected" | "authenticating" | "connecting" | "connected";
export type QualityPreset = "low" | "medium" | "high";

export interface StreamStats {
  fps: number;
  bitrateKbps: number;
  rttMs: number;
  droppedFrames: number;
}

interface MirrorState {
  status: ConnectionStatus;
  qualityPreset: QualityPreset;
  settingsOpen: boolean;
  fullscreen: boolean;
  stats: StreamStats;
  setStatus: (status: ConnectionStatus) => void;
  setQualityPreset: (preset: QualityPreset) => void;
  setSettingsOpen: (open: boolean) => void;
  setFullscreen: (fullscreen: boolean) => void;
  updateStats: (stats: Partial<StreamStats>) => void;
}

export const useMirrorStore = create<MirrorState>((set) => ({
  status: "disconnected",
  qualityPreset: "medium",
  settingsOpen: false,
  fullscreen: false,
  stats: {
    fps: 0,
    bitrateKbps: 9000,
    rttMs: 0,
    droppedFrames: 0,
  },
  setStatus: (status) => set({ status }),
  setQualityPreset: (qualityPreset) => set({ qualityPreset }),
  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
  setFullscreen: (fullscreen) => set({ fullscreen }),
  updateStats: (partial) =>
    set((state) => ({ stats: { ...state.stats, ...partial } })),
}));
