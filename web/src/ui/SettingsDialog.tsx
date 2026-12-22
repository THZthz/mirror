import * as Dialog from "@radix-ui/react-dialog";
import { type QualityPreset, useMirrorStore } from "../store/useMirrorStore";

const PRESETS: { value: QualityPreset; label: string; detail: string }[] = [
  { value: "low", label: "Low", detail: "4 Mbps avg / 8 Mbps peak" },
  { value: "medium", label: "Medium (Default)", detail: "9 Mbps avg / 17 Mbps peak (24 Mbps tunnel)" },
  { value: "high", label: "High", detail: "14 Mbps avg / 20 Mbps peak" },
];

interface SettingsDialogProps {
  onPresetSelect: (preset: QualityPreset) => void;
}

export function SettingsDialog({ onPresetSelect }: SettingsDialogProps) {
  const open = useMirrorStore((s) => s.settingsOpen);
  const setOpen = useMirrorStore((s) => s.setSettingsOpen);
  const preset = useMirrorStore((s) => s.qualityPreset);
  const setPreset = useMirrorStore((s) => s.setQualityPreset);

  function handleSelect(next: QualityPreset) {
    setPreset(next);
    onPresetSelect(next);
  }

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-30 bg-black/60 backdrop-blur-xs" />
        <Dialog.Content className="fixed top-1/2 left-1/2 z-40 w-full max-w-md -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-neutral-800 bg-neutral-900 p-6 text-neutral-100 shadow-2xl">
          <Dialog.Title className="text-base font-semibold">Stream Settings</Dialog.Title>
          <Dialog.Description className="mt-1 text-xs text-neutral-400">
            Tune H.264 target bitrate for your tunnel bandwidth.
          </Dialog.Description>

          <div className="mt-4 space-y-2">
            {PRESETS.map((item) => (
              <button
                key={item.value}
                type="button"
                onClick={() => handleSelect(item.value)}
                className={`flex w-full items-center justify-between rounded-lg border px-3 py-2.5 text-left text-sm transition ${
                  preset === item.value
                    ? "border-sky-500 bg-sky-500/10 text-white"
                    : "border-neutral-800 bg-neutral-950/60 text-neutral-300 hover:border-neutral-700"
                }`}
              >
                <span className="font-medium">{item.label}</span>
                <span className="text-xs text-neutral-400">{item.detail}</span>
              </button>
            ))}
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
