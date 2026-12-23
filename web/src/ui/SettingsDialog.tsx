import * as Dialog from "@radix-ui/react-dialog";
import {
  resolveModifierMode,
  type CodecPreferenceWire,
  type ModifierMapSetting,
  type ResolutionScaleWire,
} from "../engine";
import { type QualityPreset, useMirrorStore } from "../store/useMirrorStore";

const PRESETS: { value: QualityPreset; label: string; detail: string }[] = [
  { value: "low", label: "Low", detail: "4 / 8 Mbps" },
  { value: "medium", label: "Medium", detail: "9 / 17 Mbps" },
  { value: "high", label: "High", detail: "14 / 20 Mbps" },
];

const SCALES: { value: ResolutionScaleWire; label: string }[] = [
  { value: 100, label: "100% Native" },
  { value: 75, label: "75%" },
  { value: 50, label: "50% (1x)" },
];

const CODECS: { value: CodecPreferenceWire; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "hevc_422", label: "HEVC 4:2:2" },
  { value: "hevc_420", label: "HEVC 4:2:0" },
  { value: "h264", label: "H.264" },
];

const MODIFIER_MODES: { value: ModifierMapSetting; label: string; detail: string }[] = [
  { value: "auto", label: "Auto (OS-detected)", detail: "Remaps Ctrl->Cmd on Win/Linux" },
  { value: "passthrough", label: "macOS Pass-through", detail: "1:1 physical modifier keys" },
  { value: "win_ctrl_to_cmd", label: "Win/Linux: Ctrl -> Cmd", detail: "Ctrl=Cmd, Win=Ctrl, Alt=Opt" },
  { value: "win_alt_to_cmd", label: "Win/Linux: Alt -> Cmd", detail: "Alt=Cmd, Win=Opt, Ctrl=Ctrl" },
];

interface SettingsDialogProps {
  onPresetSelect: (preset: QualityPreset) => void;
  onResolutionScaleSelect: (scale: ResolutionScaleWire) => void;
  onCodecPreferenceSelect: (pref: CodecPreferenceWire) => void;
  onDisplaySelect: (displayId: number) => void;
  onModifierModeChange: (mode: ModifierMapSetting) => void;
  onToggleAudio: () => void;
  onSyncClipboardToHost: () => void;
  onCopyRemoteClipboard: () => void;
}

export function SettingsDialog({
  onPresetSelect,
  onResolutionScaleSelect,
  onCodecPreferenceSelect,
  onDisplaySelect,
  onModifierModeChange,
  onToggleAudio,
  onSyncClipboardToHost,
  onCopyRemoteClipboard,
}: SettingsDialogProps) {
  const open = useMirrorStore((s) => s.settingsOpen);
  const setOpen = useMirrorStore((s) => s.setSettingsOpen);
  const preset = useMirrorStore((s) => s.qualityPreset);
  const setPreset = useMirrorStore((s) => s.setQualityPreset);
  const resolutionScale = useMirrorStore((s) => s.resolutionScale);
  const setResolutionScale = useMirrorStore((s) => s.setResolutionScale);
  const codecPreference = useMirrorStore((s) => s.codecPreference);
  const setCodecPreference = useMirrorStore((s) => s.setCodecPreference);
  const modifierMode = useMirrorStore((s) => s.modifierMode);
  const setModifierMode = useMirrorStore((s) => s.setModifierMode);
  const displays = useMirrorStore((s) => s.displays);
  const activeDisplayIndex = useMirrorStore((s) => s.activeDisplayIndex);
  const audioEnabled = useMirrorStore((s) => s.audioEnabled);
  const capabilities = useMirrorStore((s) => s.capabilities);
  const remoteClipboard = useMirrorStore((s) => s.remoteClipboard);

  const effectiveMod = resolveModifierMode(modifierMode);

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

  function handleModifier(next: ModifierMapSetting) {
    setModifierMode(next);
    onModifierModeChange(next);
  }

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-30 bg-black/60 backdrop-blur-xs" />
        <Dialog.Content className="fixed top-1/2 left-1/2 z-40 max-h-[85vh] w-full max-w-lg -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border border-neutral-800 bg-neutral-900 p-6 text-neutral-100 shadow-2xl">
          <Dialog.Title className="text-base font-semibold">Stream Settings</Dialog.Title>
          <Dialog.Description className="mt-1 text-xs text-neutral-400">
            Configure bitrate, resolution scaling, codec negotiation, display, keyboard, audio, and
            clipboard.
          </Dialog.Description>

          {/* Bitrate Preset */}
          <div className="mt-4">
            <h3 className="text-xs font-medium text-neutral-300">Bitrate Target (Adaptive)</h3>
            <div className="mt-2 grid grid-cols-3 gap-2">
              {PRESETS.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => handlePreset(item.value)}
                  className={`rounded-lg border px-3 py-2 text-left text-xs transition ${
                    preset === item.value
                      ? "border-sky-500 bg-sky-500/10 text-white"
                      : "border-neutral-800 bg-neutral-950/60 text-neutral-300 hover:border-neutral-700"
                  }`}
                >
                  <div className="font-medium">{item.label}</div>
                  <div className="mt-0.5 text-[11px] text-neutral-400">{item.detail}</div>
                </button>
              ))}
            </div>
          </div>

          {/* Resolution Scale */}
          <div className="mt-4">
            <h3 className="text-xs font-medium text-neutral-300">Resolution Scale</h3>
            <div className="mt-2 grid grid-cols-3 gap-2">
              {SCALES.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => handleScale(item.value)}
                  className={`rounded-lg border px-3 py-2 text-center text-xs font-medium transition ${
                    resolutionScale === item.value
                      ? "border-sky-500 bg-sky-500/10 text-white"
                      : "border-neutral-800 bg-neutral-950/60 text-neutral-300 hover:border-neutral-700"
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          {/* Video Codec */}
          <div className="mt-4">
            <h3 className="text-xs font-medium text-neutral-300">
              Video Codec (HEVC 4:2:2: {capabilities.hevc422 ? "supported" : "no"} · HEVC:{" "}
              {capabilities.hevc420 ? "supported" : "no"})
            </h3>
            <div className="mt-2 grid grid-cols-4 gap-2">
              {CODECS.map((item) => {
                const disabled =
                  (item.value === "hevc_422" && !capabilities.hevc422) ||
                  (item.value === "hevc_420" && !capabilities.hevc420);
                return (
                  <button
                    key={item.value}
                    type="button"
                    disabled={disabled}
                    onClick={() => handleCodec(item.value)}
                    className={`rounded-lg border px-2 py-2 text-center text-xs font-medium transition ${
                      codecPreference === item.value
                        ? "border-sky-500 bg-sky-500/10 text-white"
                        : disabled
                          ? "cursor-not-allowed border-neutral-900 bg-neutral-950/30 text-neutral-600"
                          : "border-neutral-800 bg-neutral-950/60 text-neutral-300 hover:border-neutral-700"
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Multi-display Picker */}
          {displays.length > 0 && (
            <div className="mt-4">
              <h3 className="text-xs font-medium text-neutral-300">Display</h3>
              <div className="mt-2 space-y-1.5">
                {displays.map((d, idx) => (
                  <button
                    key={d.id}
                    type="button"
                    onClick={() => onDisplaySelect(d.id)}
                    className={`flex w-full items-center justify-between rounded-lg border px-3 py-2 text-left text-xs transition ${
                      idx === activeDisplayIndex
                        ? "border-sky-500 bg-sky-500/10 text-white"
                        : "border-neutral-800 bg-neutral-950/60 text-neutral-300 hover:border-neutral-700"
                    }`}
                  >
                    <span className="font-medium">{d.name}</span>
                    <span className="text-neutral-400">
                      {d.pixel_width}x{d.pixel_height} ({d.scale_factor}x)
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Modifier Remapping */}
          <div className="mt-4">
            <h3 className="text-xs font-medium text-neutral-300">
              Modifier Remapping (Active: {effectiveMod.replaceAll("_", " ")})
            </h3>
            <div className="mt-2 space-y-1.5">
              {MODIFIER_MODES.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => handleModifier(item.value)}
                  className={`flex w-full items-center justify-between rounded-lg border px-3 py-2 text-left text-xs transition ${
                    modifierMode === item.value
                      ? "border-sky-500 bg-sky-500/10 text-white"
                      : "border-neutral-800 bg-neutral-950/60 text-neutral-300 hover:border-neutral-700"
                  }`}
                >
                  <span className="font-medium">{item.label}</span>
                  <span className="text-[11px] text-neutral-400">{item.detail}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Audio & Clipboard */}
          <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-neutral-800 pt-4">
            <button
              type="button"
              disabled={!capabilities.opusAudio}
              onClick={onToggleAudio}
              className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                audioEnabled
                  ? "border-sky-500 bg-sky-500/15 text-sky-200"
                  : capabilities.opusAudio
                    ? "border-neutral-800 bg-neutral-950/60 text-neutral-200 hover:border-neutral-700"
                    : "cursor-not-allowed border-neutral-900 text-neutral-600"
              }`}
            >
              {audioEnabled ? "System Audio: On" : "System Audio: Off"}
            </button>
            <button
              type="button"
              onClick={onSyncClipboardToHost}
              className="rounded-lg border border-neutral-800 bg-neutral-950/60 px-3 py-1.5 text-xs font-medium text-neutral-200 hover:border-neutral-700"
            >
              Send Clipboard to Mac
            </button>
            {remoteClipboard && (
              <button
                type="button"
                onClick={onCopyRemoteClipboard}
                className="rounded-lg border border-neutral-800 bg-neutral-950/60 px-3 py-1.5 text-xs font-medium text-neutral-200 hover:border-neutral-700"
              >
                {remoteClipboard.kind === "image"
                  ? "Copy Mac Clipboard (Image)"
                  : "Copy Mac Clipboard"}
              </button>
            )}
          </div>

          <div className="mt-5 flex justify-end">
            <Dialog.Close className="rounded-lg bg-neutral-800 px-3 py-1.5 text-xs font-medium text-neutral-200 hover:bg-neutral-700">
              Done
            </Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
