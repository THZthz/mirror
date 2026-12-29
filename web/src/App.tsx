import { useCallback, useEffect, useRef, useState } from "react";
import {
  MirrorClient,
  defaultKeyboard,
  KEYBOARD_PROFILES,
  type CodecPreferenceWire,
  type RenderDiagnostics,
  type ResolutionScaleWire,
  type ScalingMode,
} from "./engine";
import { getReconnectSyncPreferences, type QualityPreset, useMirrorStore } from "./store/useMirrorStore";
import { HudOverlay, type HostInputStatus } from "./ui/HudOverlay";
import { LoginView } from "./ui/LoginView";
import { SettingsDialog } from "./ui/SettingsDialog";

declare global {
  interface Window {
    __mirrorDebug?: {
      rerenderLastFrame: () => boolean;
      getRenderDiagnostics: () => RenderDiagnostics;
    };
  }
}

const nativeKeyboard = defaultKeyboard("Mac");

function isInputPaused(state: ReturnType<typeof useMirrorStore.getState>) {
  return state.settingsOpen || state.keyboardMenuOpen;
}

export function App() {
  const status = useMirrorStore((s) => s.status);
  const confirmBeforeUnload = useMirrorStore((s) => s.confirmBeforeUnload);
  const keyboardLocked = useMirrorStore((s) => s.keyboardLocked);
  const setStatus = useMirrorStore((s) => s.setStatus);
  const setWebrtcEnabled = useMirrorStore((s) => s.setWebrtcEnabled);
  const endSession = useMirrorStore((s) => s.endSession);
  const setLastError = useMirrorStore((s) => s.setLastError);
  const setDisplayList = useMirrorStore((s) => s.setDisplayList);
  const setRemoteClipboard = useMirrorStore((s) => s.setRemoteClipboard);
  const setCapabilities = useMirrorStore((s) => s.setCapabilities);
  const setRenderDiagnostics = useMirrorStore((s) => s.setRenderDiagnostics);
  const updateStats = useMirrorStore((s) => s.updateStats);
  const recordStatsSnapshot = useMirrorStore((s) => s.recordStatsSnapshot);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const clientRef = useRef<MirrorClient | null>(null);
  const [canvasKey, setCanvasKey] = useState(0);
  const appliedCanvasKeyRef = useRef(0);
  const [hostInputStatus, setHostInputStatus] = useState<HostInputStatus | null>(null);
  const [totpRequired, setTotpRequired] = useState(false);

  // Restore an existing authenticated cookie session on page reload.
  useEffect(() => {
    let cancelled = false;
    async function checkSession() {
      try {
        const resp = await fetch("/api/session", { credentials: "same-origin" });
        if (!resp.ok || cancelled) return;
        const body = (await resp.json()) as {
          authenticated?: boolean;
          webrtcEnabled?: boolean;
          totp_required?: boolean;
        };
        if (!cancelled) {
          setWebrtcEnabled(body.webrtcEnabled === true);
          setTotpRequired(Boolean(body.totp_required));
          if (body.authenticated) {
            setStatus("connecting");
          }
        }
      } catch {
        // Stay on login screen if host is unreachable.
      }
    }
    void checkSession();
    return () => {
      cancelled = true;
    };
  }, [setStatus, setWebrtcEnabled]);

  const sessionActive = status === "connecting" || status === "connected";

  useEffect(() => {
    if (status !== "connected" || !confirmBeforeUnload || keyboardLocked || navigator.webdriver === true) {
      return;
    }
    function warnBeforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", warnBeforeUnload);
    return () => window.removeEventListener("beforeunload", warnBeforeUnload);
  }, [status, confirmBeforeUnload, keyboardLocked]);

  useEffect(() => {
    if (status !== "connected") { setHostInputStatus(null); return; }
    let cancelled = false;
    const controller = new AbortController();
    async function poll() {
      try {
        const response = await fetch("/api/input-status", { credentials: "same-origin", cache: "no-store", signal: controller.signal });
        if (!response.ok || cancelled) return;
        const result = (await response.json()) as HostInputStatus;
        if (!cancelled) setHostInputStatus(result);
      } catch { /* Older servers or transient loss of connectivity don't interrupt playback. */ }
    }
    void poll();
    const timer = window.setInterval(() => void poll(), 2000);
    return () => { cancelled = true; controller.abort(); window.clearInterval(timer); };
  }, [status]);

  useEffect(() => {
    if (!sessionActive) {
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }

    const initialState = useMirrorStore.getState();
    const client = new MirrorClient({
      canvas,
      webrtcEnabled: initialState.webrtcEnabled,
      transportPreference: initialState.transportPreference,
      initialCodecPreference: initialState.codecPreference,
      initialCursorMode: initialState.cursorMode,
      initialRendererOptions: {
        scalingMode: initialState.scalingMode,
        casSharpness: initialState.casSharpness,
      },
      isInputPaused: () => isInputPaused(useMirrorStore.getState()),
      getKeyboard: () => {
        const { keyboard, keyboardBypassed } = useMirrorStore.getState();
        return keyboardBypassed ? nativeKeyboard : keyboard;
      },
      onMirrorAction: (action) => {
        const state = useMirrorStore.getState();
        switch (action) {
          case "keyboard": state.setKeyboardMenuOpen(true); break;
          case "settings": state.setSettingsOpen(true); break;
          case "release": client.releaseAllModifiers(); break;
          case "clipboard": void client.syncClipboardFromBrowser({ force: true }); break;
          case "profile": {
            const index = KEYBOARD_PROFILES.indexOf(state.keyboard.active);
            state.setKeyboardProfile(KEYBOARD_PROFILES[(index + 1) % KEYBOARD_PROFILES.length]);
            break;
          }
          case "fullscreen": {
            const request = document.fullscreenElement
              ? document.exitFullscreen() : document.documentElement.requestFullscreen();
            void request.catch(() => {});
            break;
          }
        }
      },
      onWebrtcEnabledChange: (enabled) => setWebrtcEnabled(enabled),
      onConnecting: () => setStatus("connecting"),
      onConnected: () => {
        setLastError(null);
        setStatus("connected");
        const sync = getReconnectSyncPreferences(useMirrorStore.getState());
        console.info("[mirror-app] syncing saved stream preferences after connect", sync);
        if (sync.connectionProfile !== null) client.setConnectionProfile(sync.connectionProfile);
        if (sync.targetFps !== null) client.setTargetFps(sync.targetFps);
        if (sync.qualityPreset !== null) {
          clientRef.current?.setQualityPreset(sync.qualityPreset);
        }
        clientRef.current?.setResolutionScale(sync.resolutionScale);
      },
      onReconnecting: (attempt, _delayMs, reason) => {
        setLastError(`Connection lost (${reason}). Reconnecting (attempt ${attempt})…`);
        setStatus("connecting");
      },
      onDisconnected: (reason) => {
        endSession(`Session ended: ${reason}`);
      },
      onPipelineMetrics: (metrics) => {
        updateStats({ ...metrics, targetBitrateKbps: metrics.activeBitrateKbps });
      },
      onStreamInfo: (info) => {
        updateStats({
          width: info.width,
          height: info.height,
          codec: info.codecString,
          videoCodec: info.codec,
          targetBitrateKbps: info.bitrateKbps,
          activeBitrateKbps: info.bitrateKbps,
          activeMaxBitrateKbps: info.maxBitrateKbps,
          targetFps: info.fps,
        });
      },
      onDisplayList: (list) => {
        setDisplayList(list.displays, list.activeIndex);
      },
      onCapabilitiesProbed: (caps) => {
        setCapabilities({
          hevc420: caps.hevc420,
          hevc422: caps.hevc422,
          hevcMain10: caps.hevcMain10,
          hevc444: caps.hevc444TenBit || caps.hevc444EightBit,
        });
      },
      onRenderDiagnostics: (diagnostics) => {
        setRenderDiagnostics(diagnostics);
      },
      onCanvasFallbackRequired: () => {
        setCanvasKey((k) => k + 1);
      },
      onRemoteClipboard: (text) => {
        setRemoteClipboard(text ? { kind: "text", text } : null);
      },
      onRemoteClipboardImage: (info) => {
        setRemoteClipboard({ kind: "image", imageId: info.imageId, byteLen: info.byteLen });
      },
      onStats: (stats) => {
        recordStatsSnapshot(stats);
      },
    });
    clientRef.current = client;
    // Release remote input before local controls take focus or the mapping changes.
    const unsubscribe = useMirrorStore.subscribe((state, previous) => {
      if (state.transportPreference !== previous.transportPreference) {
        client.setTransportPreference(state.transportPreference);
      }
      if (state.cursorMode !== previous.cursorMode) {
        client.setCursorMode(state.cursorMode);
      }
      if (state.connectionProfileOverride !== null && state.connectionProfileOverride !== previous.connectionProfileOverride) {
        client.setConnectionProfile(state.connectionProfileOverride);
      }
      if (state.targetFpsOverride !== null && state.targetFpsOverride !== previous.targetFpsOverride) {
        client.setTargetFps(state.targetFpsOverride);
      }
      if ((isInputPaused(state) && !isInputPaused(previous))
        || state.keyboard.active !== previous.keyboard.active
        || state.keyboard.profiles !== previous.keyboard.profiles
        || state.keyboardBypassed !== previous.keyboardBypassed) {
        client.releaseAllModifiers();
      }
    });
    window.__mirrorDebug = {
      rerenderLastFrame: () => client.rerenderLastFrame(),
      getRenderDiagnostics: () => client.getRenderDiagnostics(),
    };
    client.connect();

    return () => {
      unsubscribe();
      if (window.__mirrorDebug) {
        delete window.__mirrorDebug;
      }
      client.disconnect();
      clientRef.current = null;
      setRenderDiagnostics(null);
    };
  }, [
    sessionActive,
    setCapabilities,
    setDisplayList,
    setLastError,
    setRemoteClipboard,
    setRenderDiagnostics,
    setStatus,
    updateStats,
    recordStatsSnapshot,
    endSession,
  ]);

  // Rebind the replacement canvas for Canvas2D fallback without reconnecting.
  useEffect(() => {
    if (canvasKey === appliedCanvasKeyRef.current) {
      return;
    }
    appliedCanvasKeyRef.current = canvasKey;
    const nextCanvas = canvasRef.current;
    if (nextCanvas && clientRef.current) {
      clientRef.current.rebindCanvas(nextCanvas);
    }
  }, [canvasKey]);

  const handleDisconnect = useCallback(() => {
    clientRef.current?.disconnect();
    clientRef.current = null;
    endSession();
    void fetch("/api/logout", { method: "POST", credentials: "same-origin" });
  }, [endSession]);

  const handlePresetSelect = useCallback((preset: QualityPreset) => {
    clientRef.current?.setQualityPreset(preset);
  }, []);

  const handleResolutionScaleSelect = useCallback((scale: ResolutionScaleWire) => {
    clientRef.current?.setResolutionScale(scale);
  }, []);

  const handleCodecPreferenceSelect = useCallback((pref: CodecPreferenceWire) => {
    clientRef.current?.setCodecPreference(pref);
  }, []);

  const handleDisplaySelect = useCallback((displayId: number) => {
    clientRef.current?.selectDisplay(displayId);
  }, []);

  const handleReleaseAllKeys = useCallback(() => {
    clientRef.current?.releaseAllModifiers();
  }, []);

  const handleRemoteShortcut = useCallback((modifiers: readonly string[], key: string) => {
    clientRef.current?.sendRemoteShortcut(modifiers, key);
  }, []);

  const handleScalingModeChange = useCallback((scalingMode: ScalingMode) => {
    clientRef.current?.setRendererOptions({ scalingMode });
  }, []);

  const handleCasSharpnessChange = useCallback((casSharpness: number) => {
    clientRef.current?.setRendererOptions({ casSharpness });
  }, []);

  const focusInput = useCallback((client = clientRef.current) => {
    if (client && clientRef.current === client && !isInputPaused(useMirrorStore.getState())) {
      client.focusInput();
    }
  }, []);

  const handleSyncClipboardToHost = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    await client.syncClipboardFromBrowser({ force: true });
    focusInput(client);
  }, [focusInput]);

  const handleCopyRemoteClipboard = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    const remote = useMirrorStore.getState().remoteClipboard;
    if (remote?.kind === "text") {
      await client.copyRemoteClipboardText(remote.text);
    } else if (remote?.kind === "image") {
      await client.copyRemoteClipboardImage(remote.imageId);
    }
    focusInput(client);
  }, [focusInput]);

  if (status === "disconnected" || status === "authenticating") {
    return <LoginView totpRequired={totpRequired} />;
  }

  return (
    <div className="relative flex h-screen w-screen items-center justify-center overflow-hidden bg-[#131314] select-none">
      <HudOverlay
        hostInputStatus={hostInputStatus}
        onDisconnect={handleDisconnect}
        onCopyRemoteClipboard={() => void handleCopyRemoteClipboard()}
        onReleaseAllKeys={handleReleaseAllKeys}
        onSendShortcut={handleRemoteShortcut}
        onCloseAutoFocus={focusInput}
      />
      <SettingsDialog
        onCloseAutoFocus={focusInput}
        onPresetSelect={handlePresetSelect}
        onResolutionScaleSelect={handleResolutionScaleSelect}
        onCodecPreferenceSelect={handleCodecPreferenceSelect}
        onScalingModeChange={handleScalingModeChange}
        onCasSharpnessChange={handleCasSharpnessChange}
        onDisplaySelect={handleDisplaySelect}
        onSyncClipboardToHost={() => void handleSyncClipboardToHost()}
        onCopyRemoteClipboard={() => void handleCopyRemoteClipboard()}
      />
      <canvas
        key={canvasKey}
        ref={canvasRef}
        aria-label="Remote desktop"
        tabIndex={0}
        style={{ cursor: "default" }}
        className="block max-h-full max-w-full outline-none"
      />
    </div>
  );
}
