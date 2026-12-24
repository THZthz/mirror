import { type FocusEvent, type MouseEvent, useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ClipboardCopy,
  Lock,
  Maximize2,
  Minimize2,
  MousePointerClick,
  Pin,
  PinOff,
  Power,
  Settings,
  Volume2,
  VolumeX,
} from "lucide-react";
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

function releaseFullscreen() {
  (navigator as KeyboardLockNavigator).keyboard?.unlock?.();
  if (document.fullscreenElement === document.documentElement) {
    // The browser may already be exiting fullscreen on a tab switch.
    void document.exitFullscreen().catch(() => {});
  }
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

const INITIAL_COLLAPSE_DELAY_MS = 4000;
const LEAVE_COLLAPSE_DELAY_MS = 1200;

const iconButtonBase =
  "inline-flex h-7 w-7 items-center justify-center rounded-full text-[#C4C7C5] transition-colors hover:bg-[#333537] hover:text-[#E3E3E3] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A8C7FA]";

export function HudOverlay({
  hostInputStatus,
  onDisconnect,
  onToggleAudio,
  onCopyRemoteClipboard,
}: HudOverlayProps) {
  const status = useMirrorStore((s) => s.status);
  const stats = useMirrorStore((s) => s.stats);
  const renderDiagnostics = useMirrorStore((s) => s.renderDiagnostics);
  const fullscreen = useMirrorStore((s) => s.fullscreen);
  const keyboardLocked = useMirrorStore((s) => s.keyboardLocked);
  const audioEnabled = useMirrorStore((s) => s.audioEnabled);
  const opusSupported = useMirrorStore((s) => s.capabilities.opusAudio);
  const remoteClipboard = useMirrorStore((s) => s.remoteClipboard);
  const settingsOpen = useMirrorStore((s) => s.settingsOpen);
  const setFullscreen = useMirrorStore((s) => s.setFullscreen);
  const setKeyboardLocked = useMirrorStore((s) => s.setKeyboardLocked);
  const setSettingsOpen = useMirrorStore((s) => s.setSettingsOpen);

  const [expanded, setExpanded] = useState(true);
  const [pinned, setPinned] = useState(false);
  const hudRef = useRef<HTMLDivElement>(null);
  const hoveredRef = useRef(false);
  const focusedRef = useRef(false);
  const collapseTimerRef = useRef<number | null>(null);

  const clearCollapseTimer = useCallback(() => {
    if (collapseTimerRef.current !== null) {
      window.clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
  }, []);

  const scheduleCollapse = useCallback(
    (delayMs: number) => {
      clearCollapseTimer();
      collapseTimerRef.current = window.setTimeout(() => {
        collapseTimerRef.current = null;
        if (!hoveredRef.current && !focusedRef.current) {
          setExpanded(false);
        }
      }, delayMs);
    },
    [clearCollapseTimer],
  );

  // Briefly reveal the bar on connect, after closing Settings, or on stream format changes, then auto-collapse.
  useEffect(() => {
    if (status === "connected" && !settingsOpen) {
      setExpanded(true);
      scheduleCollapse(INITIAL_COLLAPSE_DELAY_MS);
    }
    return clearCollapseTimer;
  }, [status, settingsOpen, stats.width, stats.height, stats.videoCodec, scheduleCollapse, clearCollapseTimer]);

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
      releaseFullscreen();
    };
  }, [setFullscreen, setKeyboardLocked]);

  async function toggleFullscreen() {
    const nav = navigator as KeyboardLockNavigator;
    if (document.fullscreenElement) {
      releaseFullscreen();
      return;
    }
    try {
      await document.documentElement.requestFullscreen();
      if (!hudRef.current) {
        releaseFullscreen();
        return;
      }
      if (nav.keyboard?.lock) {
        await nav.keyboard.lock();
        if (hudRef.current && document.fullscreenElement) {
          setKeyboardLocked(true);
        } else {
          nav.keyboard.unlock?.();
        }
      }
    } catch {
      if (hudRef.current) setKeyboardLocked(false);
    }
  }

  function handleMouseEnter() {
    hoveredRef.current = true;
    clearCollapseTimer();
    setExpanded(true);
  }

  function handleExpandClick() {
    focusedRef.current = false;
    setExpanded(true);
    if (hoveredRef.current) {
      clearCollapseTimer();
    } else {
      scheduleCollapse(INITIAL_COLLAPSE_DELAY_MS);
    }
  }

  function handleMouseLeave() {
    hoveredRef.current = false;
    if (!focusedRef.current) {
      scheduleCollapse(LEAVE_COLLAPSE_DELAY_MS);
    }
  }

  function handleFocusCapture() {
    focusedRef.current = true;
    clearCollapseTimer();
    setExpanded(true);
  }

  function handleBlurCapture(e: FocusEvent<HTMLDivElement>) {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      focusedRef.current = false;
      if (!hoveredRef.current) {
        scheduleCollapse(LEAVE_COLLAPSE_DELAY_MS);
      }
    }
  }

  function togglePinned() {
    const next = !pinned;
    setPinned(next);
    if (next) {
      clearCollapseTimer();
      setExpanded(true);
    } else if (!hoveredRef.current && !focusedRef.current) {
      scheduleCollapse(LEAVE_COLLAPSE_DELAY_MS);
    }
  }

  // Keep pointer clicks on HUD controls from stealing focus from the hidden IME textarea
  // (and from holding focusedRef=true), while still allowing keyboard Tab navigation.
  function preventPointerFocus(e: MouseEvent<HTMLButtonElement>) {
    e.preventDefault();
  }

  const forceExpanded =
    pinned || status !== "connected" || hostInputStatus?.post_event_access === false;
  const isExpanded = expanded || forceExpanded;

  const isWebGpu = renderDiagnostics?.backend === "webgpu";
  const resolution =
    stats.width > 0 && stats.height > 0 ? `${stats.width}x${stats.height}` : status;
  const mbps = (stats.bitrateKbps / 1000).toFixed(1);
  const targetMbps = (stats.targetBitrateKbps / 1000).toFixed(1);
  const staleFrameSec =
    hostInputStatus?.capture?.last_fresh_age_ms !== null &&
    hostInputStatus?.capture?.last_fresh_age_ms !== undefined &&
    hostInputStatus.capture.last_fresh_age_ms >= 5000
      ? Math.floor(hostInputStatus.capture.last_fresh_age_ms / 1000)
      : null;

  return (
    <div
      ref={hudRef}
      className="fixed top-0 left-1/2 z-20 flex -translate-x-1/2 justify-center pt-2"
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onFocusCapture={handleFocusCapture}
      onBlurCapture={handleBlurCapture}
    >
      {!isExpanded ? (
        <button
          type="button"
          onMouseDown={preventPointerFocus}
          onClick={handleExpandClick}
          aria-label="Expand status bar"
          title={
            staleFrameSec !== null
              ? `No fresh frame for ${staleFrameSec}s — hover or click to expand status bar`
              : "Hover or click to expand status bar"
          }
          className="inline-flex h-6 items-center gap-1.5 rounded-full border border-[#444746] bg-[#1E1F20] px-3 text-[#C4C7C5] opacity-80 shadow-[0_1px_3px_rgba(0,0,0,0.4)] transition hover:bg-[#282A2C] hover:text-[#E3E3E3] hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A8C7FA]"
        >
          <span
            aria-hidden="true"
            className={`h-2 w-2 rounded-full ${
              staleFrameSec !== null ? "bg-[#FDD663]" : "bg-[#81C995]"
            }`}
          />
          {keyboardLocked && (
            <Lock className="h-3 w-3 text-[#81C995]" strokeWidth={2} aria-hidden="true" />
          )}
          <ChevronDown className="h-3.5 w-3.5" strokeWidth={2} aria-hidden="true" />
        </button>
      ) : (
        <div className="flex items-center gap-1.5 rounded-full border border-[#444746] bg-[#1E1F20] px-3 py-1 text-[12px] text-[#E3E3E3] shadow-[0_2px_6px_rgba(0,0,0,0.45)]">
          <span
            aria-hidden="true"
            className={`h-2 w-2 shrink-0 rounded-full ${
              status === "connected" ? "bg-[#81C995]" : "animate-pulse bg-[#FDD663]"
            }`}
          />
          <span
            className="font-mono text-[11.5px] tracking-tight whitespace-nowrap text-[#E3E3E3] tabular-nums"
            title={`Bitrate: ${mbps} / ${targetMbps} Mbps`}
          >
            {resolution} · {codecLabel(stats.videoCodec)}
            {isWebGpu && (
              <>
                {" "}
                ·{" "}
                <span className="rounded-full bg-[#004A77] px-1.5 py-0.5 text-[10px] font-medium text-[#C2E7FF]">
                  GPU
                </span>
              </>
            )}{" "}
            · {stats.fps}fps · {mbps}M · {stats.rttMs}ms
          </span>

          {hostInputStatus && (
            <span
              data-testid="host-input-status"
              className={`ml-0.5 inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[11px] whitespace-nowrap tabular-nums ${
                hostInputStatus.post_event_access === false
                  ? "bg-[#8C1D18]/45 text-[#F9DEDC]"
                  : "bg-[#282A2C] text-[#C4C7C5]"
              }`}
              title={
                hostInputStatus.post_event_access === false
                  ? "Input permission denied on Mac. Grant Accessibility permission to Mirror."
                  : `Host injector: ${hostInputStatus.injector_ok}/${hostInputStatus.attempted}. Counts describe the host injector, not delivery to the foreground app.${
                      staleFrameSec !== null ? ` No fresh frame for ${staleFrameSec}s.` : ""
                    }`
              }
            >
              {hostInputStatus.post_event_access === false ? (
                <>
                  <AlertTriangle className="h-3 w-3 shrink-0" strokeWidth={2} aria-hidden="true" />
                  <span>Input denied</span>
                </>
              ) : (
                <>
                  <MousePointerClick
                    className="h-3 w-3 shrink-0 text-[#8E918F]"
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                  <span>
                    <span className="sr-only">Input </span>
                    {hostInputStatus.injector_ok}/{hostInputStatus.attempted}
                  </span>
                </>
              )}
              {staleFrameSec !== null && (
                <span className="text-[#FDD663]">· {staleFrameSec}s</span>
              )}
            </span>
          )}

          {keyboardLocked && (
            <span
              title="Keyboard Lock active — hold Escape to exit fullscreen"
              aria-label="Keys Locked"
              className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-[#0F5223] text-[#81C995]"
            >
              <Lock className="h-3 w-3" strokeWidth={2} aria-hidden="true" />
            </span>
          )}

          <span className="mx-0.5 h-4 w-px bg-[#444746]" aria-hidden="true" />

          <div className="flex items-center gap-0.5">
            {opusSupported && (
              <button
                type="button"
                onMouseDown={preventPointerFocus}
                onClick={onToggleAudio}
                aria-label={audioEnabled ? "Audio On" : "Audio Off"}
                title={audioEnabled ? "Mute audio" : "Enable audio"}
                className={`${iconButtonBase} ${
                  audioEnabled
                    ? "bg-[#004A77] text-[#C2E7FF] hover:bg-[#005B91] hover:text-white"
                    : ""
                }`}
              >
                {audioEnabled ? (
                  <Volume2 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                ) : (
                  <VolumeX className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                )}
              </button>
            )}

            {remoteClipboard && (
              <button
                type="button"
                onMouseDown={preventPointerFocus}
                onClick={onCopyRemoteClipboard}
                aria-label={
                  remoteClipboard.kind === "image"
                    ? "Copy Mac Clipboard Image"
                    : "Copy Mac Clipboard"
                }
                title={
                  remoteClipboard.kind === "image"
                    ? "Copy latest Mac clipboard image to local clipboard"
                    : "Copy latest Mac clipboard text to local clipboard"
                }
                className={iconButtonBase}
              >
                <ClipboardCopy className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              </button>
            )}

            <button
              type="button"
              onMouseDown={preventPointerFocus}
              onClick={() => void toggleFullscreen()}
              aria-label={fullscreen ? "Exit Fullscreen" : "Fullscreen"}
              title={fullscreen ? "Exit Fullscreen" : "Fullscreen"}
              className={iconButtonBase}
            >
              {fullscreen ? (
                <Minimize2 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              )}
            </button>

            <button
              type="button"
              onMouseDown={preventPointerFocus}
              onClick={() => setSettingsOpen(true)}
              aria-label="Settings"
              title="Settings"
              className={iconButtonBase}
            >
              <Settings className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            </button>

            <button
              type="button"
              onMouseDown={preventPointerFocus}
              onClick={togglePinned}
              aria-label={pinned ? "Unpin status bar" : "Pin status bar"}
              aria-pressed={pinned}
              title={pinned ? "Unpin status bar (enable auto-collapse)" : "Pin status bar open"}
              className={`${iconButtonBase} ${
                pinned
                  ? "bg-[#004A77] text-[#C2E7FF] hover:bg-[#005B91] hover:text-white"
                  : ""
              }`}
            >
              {pinned ? (
                <PinOff className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <Pin className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              )}
            </button>

            <button
              type="button"
              onMouseDown={preventPointerFocus}
              onClick={onDisconnect}
              aria-label="Disconnect"
              title="Disconnect"
              className="inline-flex h-7 w-7 items-center justify-center rounded-full text-[#F28B82] transition-colors hover:bg-[#8C1D18]/45 hover:text-[#F9DEDC] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#F28B82]"
            >
              <Power className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
