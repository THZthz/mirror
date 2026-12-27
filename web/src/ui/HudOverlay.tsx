import { type FocusEvent, type MouseEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ClipboardCopy,
  Lock,
  LockOpen,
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
import { observeFullscreen } from "./fullscreen";
import { KeyboardMenu } from "./KeyboardMenu";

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
  onReleaseAllKeys: () => void;
  onSendShortcut: (modifiers: readonly string[], key: string) => void;
  onCloseAutoFocus: () => void;
}

function exitFullscreen() {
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
  onReleaseAllKeys,
  onSendShortcut,
  onCloseAutoFocus,
}: HudOverlayProps) {
  const status = useMirrorStore((s) => s.status);
  const stats = useMirrorStore((s) => s.stats);
  const renderDiagnostics = useMirrorStore((s) => s.renderDiagnostics);
  const fullscreen = useMirrorStore((s) => s.fullscreen);
  const [pageFullscreen, setPageFullscreen] = useState(false);
  const keyboardLocked = useMirrorStore((s) => s.keyboardLocked);
  const keyboardMenuOpen = useMirrorStore((s) => s.keyboardMenuOpen);
  const audioEnabled = useMirrorStore((s) => s.audioEnabled);
  const opusSupported = useMirrorStore((s) => s.capabilities.opusAudio);
  const remoteClipboard = useMirrorStore((s) => s.remoteClipboard);
  const settingsOpen = useMirrorStore((s) => s.settingsOpen);
  const setFullscreen = useMirrorStore((s) => s.setFullscreen);
  const setKeyboardLockState = useMirrorStore((s) => s.setKeyboardLockState);
  const setSettingsOpen = useMirrorStore((s) => s.setSettingsOpen);

  const [expanded, setExpanded] = useState(true);
  const [pinned, setPinned] = useState(false);
  const hudRef = useRef<HTMLDivElement>(null);
  const keyboardButtonRef = useRef<HTMLButtonElement>(null);
  const focusKeyboardOnExpand = useRef(false);
  const fullscreenObserver = useRef<ReturnType<typeof observeFullscreen> | null>(null);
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
        // A dismissed popover can disappear under the pointer without a mouseleave.
        if (!hudRef.current?.matches(":hover, :focus-within")) {
          setExpanded(false);
        }
      }, delayMs);
    },
    [clearCollapseTimer],
  );

  // Briefly reveal the bar on connect, after local controls close, or on stream format changes.
  useEffect(() => {
    if (status === "connected" && !settingsOpen && !keyboardMenuOpen) {
      setExpanded(true);
      scheduleCollapse(INITIAL_COLLAPSE_DELAY_MS);
    }
    return clearCollapseTimer;
  }, [
    status, settingsOpen, keyboardMenuOpen, stats.width, stats.height, stats.videoCodec,
    scheduleCollapse, clearCollapseTimer,
  ]);

  useEffect(() => {
    const observer = observeFullscreen({
      onChange: (active, page) => {
        setPageFullscreen(page);
        setFullscreen(active);
      },
      onLockChange: setKeyboardLockState,
      onExit: onReleaseAllKeys,
    });
    fullscreenObserver.current = observer;
    return () => {
      fullscreenObserver.current = null;
      observer.dispose();
      setFullscreen(false);
      exitFullscreen();
    };
  }, [onReleaseAllKeys, setFullscreen, setKeyboardLockState]);

  async function enterFullscreen() {
    try {
      await document.documentElement.requestFullscreen();
      if (!hudRef.current) exitFullscreen();
    } catch {
      // A denied fullscreen request leaves the current capture mode unchanged.
    }
  }

  function revealHud() {
    clearCollapseTimer();
    setExpanded(true);
  }

  function handleExpandClick(event: MouseEvent<HTMLButtonElement>) {
    focusKeyboardOnExpand.current = event.detail === 0;
    setExpanded(true);
    scheduleCollapse(INITIAL_COLLAPSE_DELAY_MS);
  }

  function handleBlurCapture(e: FocusEvent<HTMLDivElement>) {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      scheduleCollapse(LEAVE_COLLAPSE_DELAY_MS);
    }
  }

  function togglePinned() {
    const next = !pinned;
    setPinned(next);
    revealHud();
    if (!next) scheduleCollapse(LEAVE_COLLAPSE_DELAY_MS);
  }

  // Keep pointer clicks from stealing IME focus while allowing keyboard Tab navigation.
  function preventPointerFocus(e: MouseEvent<HTMLButtonElement>) {
    e.preventDefault();
  }

  const forceExpanded =
    pinned || keyboardMenuOpen || status !== "connected" || hostInputStatus?.post_event_access === false;
  const isExpanded = expanded || forceExpanded;

  useLayoutEffect(() => {
    if (isExpanded && focusKeyboardOnExpand.current) {
      focusKeyboardOnExpand.current = false;
      keyboardButtonRef.current?.focus({ preventScroll: true });
    }
  }, [isExpanded]);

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
      className="fixed top-0 left-1/2 z-20 flex max-w-[calc(100vw-1rem)] -translate-x-1/2 justify-center pt-2"
      onMouseEnter={revealHud}
      onMouseLeave={() => scheduleCollapse(LEAVE_COLLAPSE_DELAY_MS)}
      onFocusCapture={() => {
        if (!isExpanded) focusKeyboardOnExpand.current = true;
        revealHud();
      }}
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
          {fullscreen && !keyboardLocked && (
            <LockOpen className="h-3 w-3 text-[#FDD663]" strokeWidth={2} aria-hidden="true" />
          )}
          <ChevronDown className="h-3.5 w-3.5" strokeWidth={2} aria-hidden="true" />
        </button>
      ) : (
        <div className="flex min-w-0 max-w-[calc(100vw-1rem)] items-center gap-1.5 rounded-full border border-[#444746] bg-[#1E1F20] px-2 py-1 text-[12px] text-[#E3E3E3] shadow-[0_2px_6px_rgba(0,0,0,0.45)] sm:px-3">
          <span
            aria-hidden="true"
            className={`h-2 w-2 shrink-0 rounded-full ${
              status === "connected" ? "bg-[#81C995]" : "animate-pulse bg-[#FDD663]"
            }`}
          />
          <span
            className="hidden min-w-0 truncate font-mono text-[11.5px] tracking-tight text-[#E3E3E3] tabular-nums min-[400px]:inline"
            title={`Bitrate: ${mbps} / ${targetMbps} Mbps`}
          >
            {resolution}
            <span className="hidden sm:inline">
              {" "}· {codecLabel(stats.videoCodec)}
              {isWebGpu && (
                <>
                  {" "}·{" "}
                  <span className="rounded-full bg-[#004A77] px-1.5 py-0.5 text-[10px] font-medium text-[#C2E7FF]">
                    GPU
                  </span>
                </>
              )}
              {" "}· {stats.fps}fps · {mbps}M · {stats.rttMs}ms
            </span>
          </span>

          {hostInputStatus && (
            <span
              data-testid="host-input-status"
              className={`inline-flex min-w-0 items-center gap-1 rounded-full px-1 py-0.5 font-mono text-[11px] whitespace-nowrap tabular-nums sm:ml-0.5 sm:px-2 ${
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
                  <span className="sr-only sm:not-sr-only">Input denied</span>
                </>
              ) : (
                <>
                  <MousePointerClick
                    className="h-3 w-3 shrink-0 text-[#8E918F]"
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                  <span className="sr-only sm:not-sr-only sm:truncate">
                    <span className="sr-only">Input </span>
                    {hostInputStatus.injector_ok}/{hostInputStatus.attempted}
                  </span>
                </>
              )}
              {staleFrameSec !== null && (
                <span className="hidden truncate text-[#FDD663] sm:inline">· {staleFrameSec}s</span>
              )}
            </span>
          )}

          <span className="mx-0.5 hidden h-4 w-px bg-[#444746] sm:inline" aria-hidden="true" />

          <div className="flex shrink-0 items-center gap-0.5">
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

            <KeyboardMenu
              triggerRef={keyboardButtonRef}
              triggerClassName={iconButtonBase}
              pageFullscreen={pageFullscreen}
              onCaptureKeyboard={pageFullscreen ? () => fullscreenObserver.current?.tryLockKeyboard() : enterFullscreen}
              onSendShortcut={onSendShortcut}
              onReleaseAllKeys={onReleaseAllKeys}
              onCloseAutoFocus={onCloseAutoFocus}
            />

            <button
              type="button"
              onMouseDown={preventPointerFocus}
              onClick={pageFullscreen ? exitFullscreen : enterFullscreen}
              aria-label={pageFullscreen ? "Exit Fullscreen" : "Fullscreen"}
              title={pageFullscreen ? "Exit Fullscreen" : "Fullscreen"}
              className={iconButtonBase}
            >
              {pageFullscreen ? (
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
