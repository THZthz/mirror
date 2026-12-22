import { useEffect } from "react";
import { useMirrorStore } from "../store/useMirrorStore";

export function HudOverlay() {
  const stats = useMirrorStore((s) => s.stats);
  const preset = useMirrorStore((s) => s.qualityPreset);
  const fullscreen = useMirrorStore((s) => s.fullscreen);
  const setFullscreen = useMirrorStore((s) => s.setFullscreen);
  const setSettingsOpen = useMirrorStore((s) => s.setSettingsOpen);
  const setStatus = useMirrorStore((s) => s.setStatus);

  useEffect(() => {
    function onFullscreenChange() {
      setFullscreen(Boolean(document.fullscreenElement));
    }
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
    };
  }, [setFullscreen]);

  async function toggleFullscreen() {
    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen();
    } else {
      await document.exitFullscreen();
    }
  }

  return (
    <div className="fixed top-3 left-1/2 z-20 flex -translate-x-1/2 items-center gap-3 rounded-full border border-neutral-800 bg-neutral-900/85 px-4 py-1.5 text-xs text-neutral-200 shadow-lg backdrop-blur-md">
      <span className="font-mono text-neutral-400">
        {stats.fps} fps · {preset}
      </span>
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
        onClick={() => setStatus("disconnected")}
        className="rounded-full bg-rose-500/20 px-2.5 py-1 font-medium text-rose-300 hover:bg-rose-500/30"
      >
        Disconnect
      </button>
    </div>
  );
}
