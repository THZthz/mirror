import * as Dialog from "@radix-ui/react-dialog";
import {
  Check,
  ClipboardCopy,
  ClipboardPaste,
  Keyboard,
  Monitor,
  MousePointer2,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import {
  CONNECTION_PROFILES,
  MODIFIER_MAP_SETTINGS,
  TARGET_FPS_OPTIONS,
  TRANSPORT_PREFERENCES,
  resolveModifierMode,
  type CodecPreferenceWire,
  type ResolutionScaleWire,
  type ScalingMode,
} from "../engine";
import { type QualityPreset, useMirrorStore } from "../store/useMirrorStore";
import { LoginAttemptsCard } from "./LoginAttemptsCard";
import { MODIFIER_PRESETS } from "./modifierPresets";
import {
  PROFILE_LABELS, bitratePair, buildPipelineStatus, presetBitrates, stageLatencies, type ColorRangeTone,
} from "./pipelineStatus";
import { TrafficStatsCard } from "./TrafficStatsCard";

const PRESETS: { value: QualityPreset; label: string }[] = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
];

const selectClass = "mt-2 block w-full rounded-xl border border-[#444746] bg-[#1E1F20] px-3 py-2.5 text-xs text-[#E3E3E3] hover:border-[#8E918F] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A8C7FA]";

const SCALES: { value: ResolutionScaleWire; label: string }[] = [
  { value: 100, label: "100% Native" },
  { value: 75, label: "75%" },
  { value: 50, label: "50% (1x)" },
];

const CODECS: { value: CodecPreferenceWire; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "hevc_422", label: "HEVC 4:2:2" },
  { value: "hevc_main10", label: "HEVC Main 10" },
  { value: "hevc_420", label: "HEVC 4:2:0" },
  { value: "h264", label: "H.264" },
  { value: "hevc_444", label: "HEVC 4:4:4 (Exp)" },
];

const CAS_PRESETS: { value: number; label: string }[] = [
  { value: 0, label: "Off" },
  { value: 0.25, label: "25% Subtle" },
  { value: 0.5, label: "50% Crisp" },
  { value: 0.75, label: "75% Strong" },
];

const SCALING_MODES: { value: ScalingMode; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "catmull-rom", label: "Catmull-Rom" },
  { value: "lanczos2", label: "Lanczos2" },
  { value: "bilinear", label: "Bilinear" },
];

function colorRangeBadgeClass(tone: ColorRangeTone): string {
  switch (tone) {
    case "full":
      return "border-[#81C995]/30 bg-[#133322] text-[#81C995]";
    case "limited":
      return "border-[#FDD663]/30 bg-[#3A2E14] text-[#FDD663]";
    case "unknown":
      return "border-[#444746] bg-[#1E1F20] text-[#C4C7C5]";
  }
}

interface SettingsDialogProps {
  onCloseAutoFocus: () => void;
  onPresetSelect: (preset: QualityPreset) => void;
  onResolutionScaleSelect: (scale: ResolutionScaleWire) => void;
  onCodecPreferenceSelect: (pref: CodecPreferenceWire) => void;
  onScalingModeChange: (mode: ScalingMode) => void;
  onCasSharpnessChange: (sharpness: number) => void;
  onDisplaySelect: (displayId: number) => void;
  onSyncClipboardToHost: () => void;
  onCopyRemoteClipboard: () => void;
}

export function SettingsDialog({
  onCloseAutoFocus,
  onPresetSelect,
  onResolutionScaleSelect,
  onCodecPreferenceSelect,
  onScalingModeChange,
  onCasSharpnessChange,
  onDisplaySelect,
  onSyncClipboardToHost,
  onCopyRemoteClipboard,
}: SettingsDialogProps) {
  const open = useMirrorStore((s) => s.settingsOpen);
  const setOpen = useMirrorStore((s) => s.setSettingsOpen);
  const transport = useMirrorStore((s) => s.transportPreference);
  const setTransport = useMirrorStore((s) => s.setTransportPreference);
  const webrtcEnabled = useMirrorStore((s) => s.webrtcEnabled);
  const browserSupportsRtc = typeof RTCPeerConnection !== "undefined";
  const rtcAvailable = webrtcEnabled && browserSupportsRtc;
  const profileOverride = useMirrorStore((s) => s.connectionProfileOverride);
  const fpsOverride = useMirrorStore((s) => s.targetFpsOverride);
  const setConnectionProfile = useMirrorStore((s) => s.setConnectionProfile);
  const setTargetFps = useMirrorStore((s) => s.setTargetFps);
  const preset = useMirrorStore((s) => s.qualityPresetOverridden ? s.qualityPreset : null);
  const setPreset = useMirrorStore((s) => s.setQualityPreset);
  const resolutionScale = useMirrorStore((s) => s.resolutionScale);
  const setResolutionScale = useMirrorStore((s) => s.setResolutionScale);
  const codecPreference = useMirrorStore((s) => s.codecPreference);
  const setCodecPreference = useMirrorStore((s) => s.setCodecPreference);
  const scalingMode = useMirrorStore((s) => s.scalingMode);
  const setScalingMode = useMirrorStore((s) => s.setScalingMode);
  const casSharpness = useMirrorStore((s) => s.casSharpness);
  const setCasSharpness = useMirrorStore((s) => s.setCasSharpness);
  const renderDiagnostics = useMirrorStore((s) => s.renderDiagnostics);
  const stats = useMirrorStore((s) => s.stats);
  const cursorMode = useMirrorStore((s) => s.cursorMode);
  const setCursorMode = useMirrorStore((s) => s.setCursorMode);
  const modifierMode = useMirrorStore((s) => s.modifierMode);
  const setModifierMode = useMirrorStore((s) => s.setModifierMode);
  const confirmBeforeUnload = useMirrorStore((s) => s.confirmBeforeUnload);
  const setConfirmBeforeUnload = useMirrorStore((s) => s.setConfirmBeforeUnload);
  const displays = useMirrorStore((s) => s.displays);
  const activeDisplayIndex = useMirrorStore((s) => s.activeDisplayIndex);
  const capabilities = useMirrorStore((s) => s.capabilities);
  const remoteClipboard = useMirrorStore((s) => s.remoteClipboard);

  const effectiveMod = resolveModifierMode(modifierMode);
  const isCanvas2DFallback = renderDiagnostics?.backend === "canvas2d";
  const casPercent = Math.round(casSharpness * 100);
  const pipeline = buildPipelineStatus(renderDiagnostics, stats);

  function handlePreset(next: QualityPreset) {
    setPreset(next);
    onPresetSelect(next);
  }

  function handleScale(next: ResolutionScaleWire) {
    setResolutionScale(next);
    onResolutionScaleSelect(next);
  }

  function handleCodec(next: CodecPreferenceWire) {
    setCodecPreference(next);
    onCodecPreferenceSelect(next);
  }

  function handleScalingMode(next: ScalingMode) {
    setScalingMode(next);
    onScalingModeChange(next);
  }

  function handleCasSharpness(next: number) {
    setCasSharpness(next);
    onCasSharpnessChange(next);
  }

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-30 bg-black/55" />
        <Dialog.Content
          onEscapeKeyDown={(event) => event.stopPropagation()}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            onCloseAutoFocus();
          }}
          className="fixed top-1/2 left-1/2 z-40 flex max-h-[86vh] w-[calc(100vw-2rem)] max-w-[540px] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[28px] border border-[#444746] bg-[#1E1F20] text-[#E3E3E3] shadow-[0_8px_24px_rgba(0,0,0,0.5)] focus:outline-none"
        >
          {/* Header */}
          <div className="flex items-start justify-between gap-4 border-b border-[#333537] px-6 pt-5 pb-4">
            <div className="flex items-start gap-3">
              <div className="mt-0.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#004A77] text-[#C2E7FF]">
                <SlidersHorizontal className="h-4 w-4" strokeWidth={2} aria-hidden="true" />
              </div>
              <div>
                <Dialog.Title className="text-[18px] leading-6 font-medium tracking-[-0.01em] text-[#E3E3E3]">
                  Stream Settings
                </Dialog.Title>
                <Dialog.Description className="mt-0.5 text-xs text-[#C4C7C5]">
                  Configure video quality, transport, scaling, display, cursor, and keyboard input.
                </Dialog.Description>
              </div>
            </div>
            <Dialog.Close
              aria-label="Close settings"
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[#C4C7C5] transition-colors hover:bg-[#333537] hover:text-[#E3E3E3] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A8C7FA]"
            >
              <X className="h-4 w-4" strokeWidth={2} aria-hidden="true" />
            </Dialog.Close>
          </div>

          {/* Scrollable Body */}
          <div className="md-scroll flex-1 space-y-4 overflow-y-auto px-6 py-4">
            {/* Stream Quality & Codec Card */}
            <section className="space-y-4 rounded-2xl bg-[#282A2C] p-4">
              {/* Bitrate Preset */}
              <div>
                <h3 className="text-xs font-medium tracking-[0.01em] text-[#E3E3E3]">
                  Bitrate Target (Adaptive)
                  <span className="ml-2 text-[11px] font-normal text-[#C4C7C5]">Average / peak</span>
                </h3>
                <div className="mt-2 grid grid-cols-3 gap-2">
                  {PRESETS.map((item) => {
                    const [avg, peak] = presetBitrates(stats.connectionProfile, stats.videoCodec, item.value);
                    const active = preset ? preset === item.value
                      : stats.activeBitrateKbps === avg && stats.activeMaxBitrateKbps === peak;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        aria-pressed={active}
                        onClick={() => handlePreset(item.value)}
                        className={`flex flex-col items-start rounded-xl border px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A8C7FA] ${
                          active
                            ? "border-[#A8C7FA] bg-[#004A77] text-[#C2E7FF]"
                            : "border-[#444746] bg-[#1E1F20] text-[#E3E3E3] hover:bg-[#333537]"
                        }`}
                      >
                        <div className="flex w-full items-center justify-between text-xs font-medium">
                          <span>{item.label}</span>
                          {active && (
                            <Check className="h-3.5 w-3.5 text-[#A8C7FA]" strokeWidth={2.5} aria-hidden="true" />
                          )}
                        </div>
                        <div
                          className={`mt-0.5 text-[11px] tabular-nums ${
                            active ? "text-[#C2E7FF]/80" : "text-[#C4C7C5]"
                          }`}
                        >
                          {bitratePair(avg, peak)}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 text-xs font-medium sm:grid-cols-3">
                <label>
                  Connection Profile
                  <select
                    className={selectClass}
                    value={profileOverride ?? stats.connectionProfile}
                    onChange={(event) => {
                      const profile = CONNECTION_PROFILES.find((p) => p === event.target.value);
                      if (profile) setConnectionProfile(profile);
                    }}
                  >
                    {CONNECTION_PROFILES.map((p) => (
                      <option key={p} value={p}>{PROFILE_LABELS[p]}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Target FPS
                  <select
                    className={selectClass}
                    value={fpsOverride ?? stats.targetFps}
                    onChange={(event) => {
                      const fps = TARGET_FPS_OPTIONS.find((rate) => rate === Number(event.target.value));
                      if (fps) setTargetFps(fps);
                    }}
                  >
                    {fpsOverride === null && !TARGET_FPS_OPTIONS.some((fps) => fps === stats.targetFps) && (
                      <option value={stats.targetFps}>{stats.targetFps} Hz (host)</option>
                    )}
                    {TARGET_FPS_OPTIONS.map((fps) => (
                      <option key={fps} value={fps}>{fps} Hz</option>
                    ))}
                  </select>
                </label>
                <label className="col-span-2 sm:col-span-1">
                  Transport
                  <select
                    className={selectClass}
                    value={transport}
                    aria-describedby="transport-help"
                    onChange={(event) => {
                      const preference = TRANSPORT_PREFERENCES.find((p) => p === event.target.value);
                      if (preference) setTransport(preference);
                    }}
                  >
                    <option value="auto">Auto</option>
                    <option value="webrtc" disabled={!rtcAvailable}>WebRTC</option>
                    <option value="wss">WSS</option>
                  </select>
                </label>
                <p id="transport-help" className="col-span-full text-[11px] font-normal text-[#C4C7C5]">
                  {!webrtcEnabled
                    ? "WebRTC is disabled on this host. Auto uses WSS."
                    : !browserSupportsRtc
                      ? "WebRTC is unavailable in this browser. Auto uses WSS."
                      : transport === "auto" && (stats.transportMode === "dual-ws" || stats.transportMode === "single-ws")
                        ? "Auto fell back to WSS for this session (host-only WebRTC requires direct LAN or IPv6 UDP)."
                        : "Auto tries host-only WebRTC (direct LAN / IPv6 UDP) first, then WSS."}
                  {" "}Switching to a different active transport reconnects the stream.
                </p>
                {stats.rtcFallbackReason && (
                  <p
                    data-testid="rtc-fallback-reason"
                    className="col-span-full rounded-xl border border-[#FDD663]/30 bg-[#3A2E14]/60 px-3 py-2 text-[11px] font-normal text-[#FDD663]"
                  >
                    WebRTC fallback reason: {stats.rtcFallbackReason}
                  </p>
                )}
              </div>

              {/* Resolution Scale (Material 3 Segmented Button) */}
              <div>
                <h3 className="text-xs font-medium tracking-[0.01em] text-[#E3E3E3]">
                  Resolution Scale
                </h3>
                <div className="mt-2 grid grid-cols-3 divide-x divide-[#444746] overflow-hidden rounded-full border border-[#444746] bg-[#1E1F20]">
                  {SCALES.map((item) => {
                    const active = resolutionScale === item.value;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        onClick={() => handleScale(item.value)}
                        className={`px-3 py-2 text-center text-xs font-medium transition-colors focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#A8C7FA] ${
                          active
                            ? "bg-[#004A77] text-[#C2E7FF]"
                            : "text-[#E3E3E3] hover:bg-[#333537]"
                        }`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Video Codec */}
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-medium tracking-[0.01em] text-[#E3E3E3]">
                    Video Codec
                  </h3>
                  <span className="text-[11px] text-[#C4C7C5]">
                    Unsupported codecs are dimmed
                  </span>
                </div>
                <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {CODECS.map((item) => {
                    const disabled =
                      (item.value === "hevc_444" && !capabilities.hevc444) ||
                      (item.value === "hevc_main10" && !capabilities.hevcMain10) ||
                      (item.value === "hevc_422" && !capabilities.hevc422) ||
                      (item.value === "hevc_420" && !capabilities.hevc420);
                    const active = codecPreference === item.value;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        disabled={disabled}
                        onClick={() => handleCodec(item.value)}
                        className={`rounded-full border px-2 py-1.5 text-center text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A8C7FA] ${
                          active
                            ? "border-[#A8C7FA] bg-[#004A77] text-[#C2E7FF]"
                            : disabled
                              ? "cursor-not-allowed border-[#333537] bg-[#1E1F20]/60 text-[#5F6368]"
                              : "border-[#444746] bg-[#1E1F20] text-[#E3E3E3] hover:bg-[#333537]"
                        }`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </section>

            {/* Traffic Statistics Card */}
            <TrafficStatsCard />

            {/* Image Enhancement Card */}
            <section className="space-y-3.5 rounded-2xl bg-[#282A2C] p-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                  <Sparkles className="h-3.5 w-3.5 text-[#A8C7FA]" strokeWidth={2} aria-hidden="true" />
                  <h3 className="text-xs font-medium tracking-[0.01em] text-[#E3E3E3]">
                    Image Enhancement
                  </h3>
                </div>
                {isCanvas2DFallback && (
                  <span className="rounded-full bg-[#333537] px-2.5 py-0.5 text-[11px] font-medium text-[#C4C7C5]">
                    Requires WebGPU
                  </span>
                )}
              </div>

              {/* CAS Sharpness */}
              <div className={isCanvas2DFallback ? "opacity-50" : ""}>
                <div className="flex items-center justify-between text-xs">
                  <label htmlFor="cas-sharpness-slider" className="text-[#C4C7C5]">
                    CAS Sharpness
                  </label>
                  <span className="rounded-full bg-[#1E1F20] px-2 py-0.5 font-mono text-[11px] text-[#A8C7FA] tabular-nums">
                    {casPercent}%
                  </span>
                </div>
                <input
                  id="cas-sharpness-slider"
                  type="range"
                  aria-label="CAS Sharpness"
                  min={0}
                  max={100}
                  step={5}
                  disabled={isCanvas2DFallback}
                  value={casPercent}
                  onChange={(e) => handleCasSharpness(Number(e.target.value) / 100)}
                  className="md-slider mt-2.5 w-full disabled:cursor-not-allowed"
                />
                <div className="mt-2.5 grid grid-cols-4 gap-2">
                  {CAS_PRESETS.map((item) => {
                    const active = Math.abs(casSharpness - item.value) < 0.001;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        disabled={isCanvas2DFallback}
                        onClick={() => handleCasSharpness(item.value)}
                        className={`rounded-full border px-2 py-1.5 text-center text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A8C7FA] ${
                          active && !isCanvas2DFallback
                            ? "border-[#A8C7FA] bg-[#004A77] text-[#C2E7FF]"
                            : isCanvas2DFallback
                              ? "cursor-not-allowed border-[#333537] bg-[#1E1F20]/60 text-[#5F6368]"
                              : "border-[#444746] bg-[#1E1F20] text-[#E3E3E3] hover:bg-[#333537]"
                        }`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Scaling Filter */}
              <div className={isCanvas2DFallback ? "opacity-50" : ""}>
                <div className="text-xs text-[#C4C7C5]">Scaling Filter</div>
                <div className="mt-2 grid grid-cols-4 divide-x divide-[#444746] overflow-hidden rounded-full border border-[#444746] bg-[#1E1F20]">
                  {SCALING_MODES.map((item) => {
                    const active = scalingMode === item.value && !isCanvas2DFallback;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        disabled={isCanvas2DFallback}
                        onClick={() => handleScalingMode(item.value)}
                        className={`px-2 py-1.5 text-center text-xs font-medium transition-colors focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#A8C7FA] ${
                          active
                            ? "bg-[#004A77] text-[#C2E7FF]"
                            : isCanvas2DFallback
                              ? "cursor-not-allowed text-[#5F6368]"
                              : "text-[#E3E3E3] hover:bg-[#333537]"
                        }`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Pipeline Status */}
              <div>
                <div className="text-[11px] text-[#C4C7C5]">Pipeline Status</div>
                <dl
                  data-testid="pipeline-status"
                  className="mt-1.5 grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-[#333537] bg-[#282A2C] sm:grid-cols-2"
                >
                  <div className="bg-[#131314] px-3 py-2">
                    <dt className="text-[10px] text-[#8E918F]">Renderer</dt>
                    <dd className="mt-1 flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-xs font-medium text-[#E3E3E3]">
                        {pipeline.rendererLabel}
                        {pipeline.isWebGpu && ` · ${stats.skippedPresentations} skipped`}
                      </span>
                      {pipeline.rendererFormat && (
                        <span
                          className={`rounded-md border px-1.5 py-0.5 font-mono text-[10px] leading-none ${
                            pipeline.isWebGpu
                              ? "border-[#A8C7FA]/30 bg-[#004A77]/45 text-[#C2E7FF]"
                              : "border-[#444746] bg-[#1E1F20] text-[#C4C7C5]"
                          }`}
                        >
                          {pipeline.rendererFormat}
                        </span>
                      )}
                    </dd>
                  </div>

                  <div className="bg-[#131314] px-3 py-2">
                    <dt className="text-[10px] text-[#8E918F]">Codec · Capture format</dt>
                    <dd className="mt-1 font-mono text-xs font-medium text-[#E3E3E3]">
                      {pipeline.codecLabel} · {pipeline.capturePixelFormat}
                    </dd>
                  </div>

                  <div className="bg-[#131314] px-3 py-2">
                    <dt className="text-[10px] text-[#8E918F]">Resolution</dt>
                    <dd className="mt-1 font-mono text-xs text-[#E3E3E3] tabular-nums">
                      {pipeline.sourceDims ? (
                        pipeline.outputDims ? (
                          <span className="inline-flex flex-wrap items-center gap-1">
                            <span>{pipeline.sourceDims}</span>
                            <span className="text-[#8E918F]" aria-hidden="true">
                              →
                            </span>
                            <span className="text-[#A8C7FA]">{pipeline.outputDims}</span>
                          </span>
                        ) : (
                          pipeline.sourceDims
                        )
                      ) : (
                        <span className="text-[#8E918F]">—</span>
                      )}
                    </dd>
                  </div>

                  <div className="bg-[#131314] px-3 py-2">
                    <dt className="text-[10px] text-[#8E918F]">Color Space</dt>
                    <dd className="mt-1 flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[11px] text-[#E3E3E3]">
                        {pipeline.colorSpaceSummary}
                      </span>
                      {pipeline.colorRangeLabel && (
                        <span
                          className={`rounded-md border px-1.5 py-0.5 font-mono text-[10px] leading-none ${colorRangeBadgeClass(
                            pipeline.colorRangeTone,
                          )}`}
                        >
                          {pipeline.colorRangeLabel}
                        </span>
                      )}
                    </dd>
                  </div>
                  <div className="bg-[#131314] px-3 py-2">
                    <dt className="text-[10px] text-[#8E918F]">Connection · Target FPS · Transport</dt>
                    <dd className="mt-1 font-mono text-xs">{pipeline.connection}</dd>
                  </div>
                  <div className="bg-[#131314] px-3 py-2">
                    <dt className="text-[10px] text-[#8E918F]">Active average / peak</dt>
                    <dd className="mt-1 font-mono text-xs tabular-nums">{pipeline.activeBitrate}</dd>
                  </div>
                  <div className="bg-[#131314] px-3 py-2 sm:col-span-2">
                    <dt className="text-[10px] text-[#8E918F]">Stage latency (ms)</dt>
                    <dd title="RTT measures a round trip. Render measures submission to the renderer.">
                      <dl className="mt-1 grid grid-cols-5 gap-1">
                        {stageLatencies(stats).map(({ label, value }) => (
                          <div key={label}>
                            <dt className="text-[11px] text-[#C4C7C5]">{label}</dt>
                            <dd className="mt-0.5 font-mono text-xs text-[#A8C7FA] tabular-nums">{value}</dd>
                          </div>
                        ))}
                      </dl>
                    </dd>
                  </div>
                </dl>
              </div>
            </section>

            {/* Multi-display Picker */}
            {displays.length > 0 && (
              <section className="space-y-2.5 rounded-2xl bg-[#282A2C] p-4">
                <div className="flex items-center gap-1.5">
                  <Monitor className="h-3.5 w-3.5 text-[#A8C7FA]" strokeWidth={2} aria-hidden="true" />
                  <h3 className="text-xs font-medium tracking-[0.01em] text-[#E3E3E3]">Display</h3>
                </div>
                <div className="space-y-1.5">
                  {displays.map((d, idx) => {
                    const active = idx === activeDisplayIndex;
                    return (
                      <button
                        key={d.id}
                        type="button"
                        onClick={() => onDisplaySelect(d.id)}
                        className={`flex w-full items-center justify-between rounded-xl border px-3.5 py-2.5 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A8C7FA] ${
                          active
                            ? "border-[#A8C7FA] bg-[#004A77] text-[#C2E7FF]"
                            : "border-[#444746] bg-[#1E1F20] text-[#E3E3E3] hover:bg-[#333537]"
                        }`}
                      >
                        <span className="flex items-center gap-2.5 font-medium">
                          <span
                            aria-hidden="true"
                            className={`inline-flex h-4 w-4 items-center justify-center rounded-full border ${
                              active ? "border-[#A8C7FA]" : "border-[#8E918F]"
                            }`}
                          >
                            {active && <span className="h-2 w-2 rounded-full bg-[#A8C7FA]" />}
                          </span>
                          {d.name}
                        </span>
                        <span
                          className={`font-mono text-[11px] tabular-nums ${
                            active ? "text-[#C2E7FF]/85" : "text-[#C4C7C5]"
                          }`}
                        >
                          {d.pixel_width}x{d.pixel_height} ({d.scale_factor}x)
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>
            )}

            <section className="space-y-2.5 rounded-2xl bg-[#282A2C] p-4">
              <h3 className="flex items-center gap-1.5 text-xs font-medium text-[#E3E3E3]">
                <MousePointer2 className="h-3.5 w-3.5 text-[#A8C7FA]" aria-hidden="true" />
                Cursor
              </h3>
              <div role="group" aria-label="Cursor mode" className="grid grid-cols-2 gap-2">
                {(["local", "embedded"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={cursorMode === mode}
                    onClick={() => setCursorMode(mode)}
                    className={`rounded-xl border px-2 py-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A8C7FA] ${
                      cursorMode === mode
                        ? "border-[#A8C7FA] bg-[#004A77] text-[#C2E7FF]"
                        : "border-[#444746] bg-[#1E1F20] text-[#E3E3E3] hover:bg-[#333537]"
                    }`}
                  >
                    {mode === "local" ? "Local (Low Latency)" : "Embedded (Host)"}
                  </button>
                ))}
              </div>
              <p className="text-[11px] leading-4 text-[#C4C7C5]">
                {cursorMode === "local"
                  ? "The browser shows its default pointer. The Mac’s cursor stays out of the video."
                  : "The Mac includes its cursor in the video stream."}
              </p>
            </section>

            {/* Modifier Remapping */}
            <section className="space-y-2.5 rounded-2xl bg-[#282A2C] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Keyboard className="h-3.5 w-3.5 text-[#A8C7FA]" strokeWidth={2} aria-hidden="true" />
                  <h3 className="text-xs font-medium tracking-[0.01em] text-[#E3E3E3]">
                    Modifier Remapping
                  </h3>
                </div>
                <span className="rounded-full bg-[#1E1F20] px-2.5 py-0.5 text-[11px] text-[#C4C7C5]">
                  Active · {MODIFIER_PRESETS[effectiveMod].activeLabel}
                </span>
              </div>
              <div className="space-y-1.5">
                {MODIFIER_MAP_SETTINGS.map((mode) => {
                  const item = MODIFIER_PRESETS[mode];
                  const active = modifierMode === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setModifierMode(mode)}
                      className={`flex w-full items-center gap-2.5 rounded-xl border px-3.5 py-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A8C7FA] ${
                        active
                          ? "border-[#A8C7FA] bg-[#004A77] text-[#C2E7FF]"
                          : "border-[#444746] bg-[#1E1F20] text-[#E3E3E3] hover:bg-[#333537]"
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                          active ? "border-[#A8C7FA]" : "border-[#8E918F]"
                        }`}
                      >
                        {active && <span className="h-2 w-2 rounded-full bg-[#A8C7FA]" />}
                      </span>
                      <span className="flex flex-col gap-0.5">
                        <span className="font-medium">{item.label}</span>
                        <span className={`text-[11px] ${active ? "text-[#C2E7FF]/80" : "text-[#C4C7C5]"}`}>
                          {item.detail}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={confirmBeforeUnload}
                onClick={() => setConfirmBeforeUnload(!confirmBeforeUnload)}
                className="flex w-full items-center justify-between gap-3 rounded-lg px-1 py-1.5 text-left text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A8C7FA]"
              >
                Warn before closing tab (Ctrl+W guard)
                <span
                  aria-hidden="true"
                  className={`flex h-5 w-9 shrink-0 items-center rounded-full px-0.5 transition-colors ${
                    confirmBeforeUnload ? "bg-[#A8C7FA]" : "bg-[#444746]"
                  }`}
                >
                  <span className={`h-4 w-4 rounded-full transition-transform ${
                    confirmBeforeUnload ? "translate-x-4 bg-[#062E6F]" : "bg-[#C4C7C5]"
                  }`} />
                </span>
              </button>
              <p className="border-t border-[#444746] pt-2.5 text-[11px] leading-4 text-[#C4C7C5]">
                In Chrome on Windows, use Fullscreen for Keyboard Lock. Hold Esc to exit.
                <br />
                While controlling the Mac, press <kbd>Ctrl+Alt+Shift+K</kbd> to open Keyboard
                and send reserved shortcuts or release stuck keys.
              </p>
            </section>

            {/* Clipboard */}
            <section className="flex flex-wrap items-center gap-2 rounded-2xl bg-[#282A2C] p-4">
              <button
                type="button"
                onClick={onSyncClipboardToHost}
                className="inline-flex items-center gap-2 rounded-full border border-[#444746] bg-[#1E1F20] px-3.5 py-2 text-xs font-medium text-[#E3E3E3] transition-colors hover:bg-[#333537] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A8C7FA]"
              >
                <ClipboardPaste className="h-3.5 w-3.5 text-[#A8C7FA]" strokeWidth={2} aria-hidden="true" />
                <span>Send Clipboard to Mac</span>
              </button>

              {remoteClipboard && (
                <button
                  type="button"
                  onClick={onCopyRemoteClipboard}
                  className="inline-flex items-center gap-2 rounded-full border border-[#444746] bg-[#1E1F20] px-3.5 py-2 text-xs font-medium text-[#E3E3E3] transition-colors hover:bg-[#333537] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A8C7FA]"
                >
                  <ClipboardCopy className="h-3.5 w-3.5 text-[#A8C7FA]" strokeWidth={2} aria-hidden="true" />
                  <span>
                    {remoteClipboard.kind === "image"
                      ? "Copy Mac Clipboard (Image)"
                      : "Copy Mac Clipboard"}
                  </span>
                </button>
              )}
            </section>

            {/* Login Attempts Card */}
            <LoginAttemptsCard open={open} />
          </div>

          {/* Footer */}
          <div className="flex justify-end border-t border-[#333537] bg-[#1E1F20] px-6 py-4">
            <Dialog.Close className="rounded-full bg-[#A8C7FA] px-6 py-2 text-xs font-medium text-[#062E6F] transition-colors hover:bg-[#D3E3FD] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A8C7FA] focus-visible:ring-offset-2 focus-visible:ring-offset-[#1E1F20]">
              Done
            </Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
