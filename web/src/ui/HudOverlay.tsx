import { useEffect } from "react";
import { useMirrorStore } from "../store/useMirrorStore";

export interface HostInputStatus {
  post_event_access: boolean | null;
  attempted: number;
  injector_ok: number;
  injector_errors: number;
  capture: { fresh_frames: number; last_fresh_age_ms: number | null } | null;
}

interface HudOverlayProps {
  hostInputStatus: HostInputStatus | null;
  onDisconnect: () => void;
  onToggleAudio: () => void;
  onCopyRemoteClipboard: () => void;
}

interface KeyboardLockNavigator extends Navigator {
  keyboard?: {
    lock?: (keyCodes?: string[]) => Promise<void>;
    unlock?: () => void;
  };
}

function codecLabel(videoCodec: "h264" | "hevc_420" | "hevc_422"): string {
  switch (videoCodec) {
    case "hevc_422":
      return "HEVC 4:2:2";
    case "hevc_420":
      return "HEVC";
    default:
      return "H.264";
  }
}

export function HudOverlay({
  hostInputStatus,
  onDisconnect,
  onToggleAudio,
  onCopyRemoteClipboard,
}: HudOverlayProps) {
  const status = useMirrorStore((s) => s.status);
  const stats = useMirrorStore((s) => s.stats);
  const fullscreen = useMirrorStore((s) => s.fullscreen);
  const keyboardLocked = useMirrorStore((s) => s.keyboardLocked);
  const audioEnabled = useMirrorStore((s) => s.audioEnabled);
  const opusSupported = useMirrorStore((s) => s.capabilities.opusAudio);
  const remoteClipboard = useMirrorStore((s) => s.remoteClipboard);
  const setFullscreen = useMirrorStore((s) => s.setFullscreen);
  const setKeyboardLocked = useMirrorStore((s) => s.setKeyboardLocked);
  const setSettingsOpen = useMirrorStore((s) => s.setSettingsOpen);

  useEffect(() => {
    function onFullscreenChange() {
      const active = Boolean(document.fullscreenElement);
      setFullscreen(active);
      const nav = navigator as KeyboardLockNavigator;
      if (!active) {
        nav.keyboard?.unlock?.();
        setKeyboardLocked(false);
      }
    }
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
    };
  }, [setFullscreen, setKeyboardLocked]);

  async function toggleFullscreen() {
    const nav = navigator as KeyboardLockNavigator;
    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen();
      try {
        if (nav.keyboard?.lock) {
          await nav.keyboard.lock();
          setKeyboardLocked(true);
        }
      } catch {
        setKeyboardLocked(false);
      }
    } else {
      nav.keyboard?.unlock?.();
      setKeyboardLocked(false);
      await document.exitFullscreen();
    }
  }

  const resolution =
    stats.width > 0 && stats.height > 0 ? `${stats.width}x${stats.height}` : status;
  const mbps = (stats.bitrateKbps / 1000).toFixed(1);
  const targetMbps = (stats.targetBitrateKbps / 1000).toFixed(1);

  return (
    <div className="fixed top-3 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2.5 rounded-full border border-neutral-800 bg-neutral-900/85 px-4 py-1.5 text-xs text-neutral-200 shadow-lg backdrop-blur-md">
      <span className="font-mono text-neutral-400">
        {resolution} · {codecLabel(stats.videoCodec)} · {stats.fps} fps · {mbps}/{targetMbps} Mbps
        {" · "}
        {stats.rttMs} ms
      </span>
      {hostInputStatus && (
        <span
          data-testid="host-input-status"
          className={hostInputStatus.post_event_access === false ? "text-rose-300" : "text-neutral-400"}
          title="Counts describe the host injector, not delivery to the foreground app. A still screen may have no new frames."
        >
          {hostInputStatus.post_event_access === false
            ? "Input permission denied on Mac"
            : `Input ${hostInputStatus.injector_ok}/${hostInputStatus.attempted}`}
          {hostInputStatus.capture?.last_fresh_age_ms !== null && hostInputStatus.capture?.last_fresh_age_ms !== undefined && hostInputStatus.capture.last_fresh_age_ms >= 5000
            ? ` · no fresh frame for ${Math.floor(hostInputStatus.capture.last_fresh_age_ms / 1000)}s`
            : ""}
        </span>
      )}
      {keyboardLocked && (
        <span
          title="Keyboard Lock active — hold Escape to exit fullscreen"
          className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300"
        >
          Keys Locked
        </span>
      )}
      {opusSupported && (
        <button
          type="button"
          onClick={onToggleAudio}
          className={`rounded-full px-2.5 py-1 font-medium transition ${
            audioEnabled
              ? "bg-sky-500/20 text-sky-300 hover:bg-sky-500/30"
              : "bg-neutral-800 text-neutral-300 hover:bg-neutral-700"
          }`}
        >
          {audioEnabled ? "Audio On" : "Audio Off"}
        </button>
      )}
      {remoteClipboard && (
        <button
          type="button"
          onClick={onCopyRemoteClipboard}
          title="Copy latest Mac clipboard text to local clipboard"
          className="rounded-full bg-neutral-800 px-2.5 py-1 font-medium hover:bg-neutral-700"
        >
          Copy Mac Clipboard
        </button>
      )}
      <button
        type="button"
        onClick={() => void toggleFullscreen()}
        className="rounded-full bg-neutral-800 px-2.5 py-1 font-medium hover:bg-neutral-700"
      >
        {fullscreen ? "Exit Fullscreen" : "Fullscreen"}
      </button>
      <button
        type="button"
        onClick={() => setSettingsOpen(true)}
        className="rounded-full bg-neutral-800 px-2.5 py-1 font-medium hover:bg-neutral-700"
      >
        Settings
      </button>
      <button
        type="button"
        onClick={onDisconnect}
        className="rounded-full bg-rose-500/20 px-2.5 py-1 font-medium text-rose-300 hover:bg-rose-500/30"
      >
        Disconnect
      </button>
    </div>
  );
}
