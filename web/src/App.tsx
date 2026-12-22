import { useCallback, useEffect, useRef } from "react";
import { MirrorClient } from "./engine";
import { type QualityPreset, useMirrorStore } from "./store/useMirrorStore";
import { HudOverlay } from "./ui/HudOverlay";
import { LoginView } from "./ui/LoginView";
import { SettingsDialog } from "./ui/SettingsDialog";

export function App() {
  const status = useMirrorStore((s) => s.status);
  const setStatus = useMirrorStore((s) => s.setStatus);
  const setLastError = useMirrorStore((s) => s.setLastError);
  const updateStats = useMirrorStore((s) => s.updateStats);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const clientRef = useRef<MirrorClient | null>(null);

  // Restore an existing authenticated cookie session on page reload.
  useEffect(() => {
    let cancelled = false;
    async function checkSession() {
      try {
        const resp = await fetch("/api/session", { credentials: "same-origin" });
        if (!resp.ok || cancelled) return;
        const body = (await resp.json()) as { authenticated?: boolean };
        if (body.authenticated && !cancelled) {
          setStatus("connecting");
        }
      } catch {
        // Stay on login screen if host is unreachable.
      }
    }
    void checkSession();
    return () => {
      cancelled = true;
    };
  }, [setStatus]);

  const sessionActive = status === "connecting" || status === "connected";

  useEffect(() => {
    if (!sessionActive) {
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }

    const client = new MirrorClient({
      canvas,
      isInputPaused: () => useMirrorStore.getState().settingsOpen,
      onConnected: () => {
        setLastError(null);
        setStatus("connected");
      },
      onDisconnected: (reason) => {
        setLastError(`Session ended: ${reason}`);
        setStatus("disconnected");
      },
      onStreamInfo: (info) => {
        updateStats({
          width: info.width,
          height: info.height,
          codec: info.codecString,
        });
      },
      onStats: (stats) => {
        updateStats(stats);
      },
    });
    clientRef.current = client;
    client.connect();

    return () => {
      client.disconnect();
      clientRef.current = null;
    };
  }, [sessionActive, setLastError, setStatus, updateStats]);

  const handleDisconnect = useCallback(() => {
    clientRef.current?.disconnect();
    clientRef.current = null;
    void fetch("/api/logout", { method: "POST", credentials: "same-origin" });
    setLastError(null);
    setStatus("disconnected");
  }, [setLastError, setStatus]);

  const handlePresetSelect = useCallback((preset: QualityPreset) => {
    clientRef.current?.setQualityPreset(preset);
  }, []);

  if (status === "disconnected" || status === "authenticating") {
    return <LoginView />;
  }

  return (
    <div className="relative flex h-screen w-screen items-center justify-center overflow-hidden bg-black select-none">
      <HudOverlay onDisconnect={handleDisconnect} />
      <SettingsDialog onPresetSelect={handlePresetSelect} />
      <canvas
        ref={canvasRef}
        tabIndex={0}
        className="max-h-full max-w-full cursor-default object-contain outline-none"
      />
    </div>
  );
}
