import * as Dialog from "@radix-ui/react-dialog";
import { ArrowRight, ChevronDown, Keyboard, Lock, LockOpen, RotateCcw, X } from "lucide-react";
import { type Ref, useRef } from "react";
import {
  MODIFIER_MAP_SETTINGS,
  remapKeyboardCode,
  resolveModifierMode,
  type EffectiveModifierMode,
  type ModifierMapSetting,
} from "../engine";
import { type KeyboardLockState, useMirrorStore } from "../store/useMirrorStore";
import { MODIFIER_PRESETS } from "./modifierPresets";

const SHORTCUTS = [
  { label: "⌘ Tab", action: "Switch app", modifiers: ["MetaLeft"], key: "Tab" },
  { label: "⌘ Space", action: "Spotlight", modifiers: ["MetaLeft"], key: "Space" },
  { label: "⌘ W", action: "Close tab", modifiers: ["MetaLeft"], key: "KeyW" },
  { label: "⌘ T", action: "New tab", modifiers: ["MetaLeft"], key: "KeyT" },
  { label: "⌘ N", action: "New window", modifiers: ["MetaLeft"], key: "KeyN" },
  { label: "⌘ Q", action: "Quit app", modifiers: ["MetaLeft"], key: "KeyQ" },
  { label: "⌃ C", action: "Interrupt", modifiers: ["ControlLeft"], key: "KeyC" },
  { label: "⌃ Space", action: "Input source", modifiers: ["ControlLeft"], key: "Space" },
  { label: "⌃ ←", action: "Prev Space", modifiers: ["ControlLeft"], key: "ArrowLeft" },
  { label: "⌃ →", action: "Next Space", modifiers: ["ControlLeft"], key: "ArrowRight" },
  { label: "⌃ ↑", action: "Mission Control", modifiers: ["ControlLeft"], key: "ArrowUp" },
  { label: "Esc", action: "Escape", modifiers: [], key: "Escape" },
] as const;

const SPACE_SHORTCUTS = SHORTCUTS.filter((shortcut) => shortcut.key === "Space");
const MAC_KEY_LABELS: Record<string, string> = {
  Control: "⌃ Control",
  Alt: "⌥ Option",
  Meta: "⌘ Command",
  CapsLock: "Caps Lock",
};

function keyFamily(code: string) {
  return code.replace(/(Left|Right)$/, "");
}

function modifierRows(mode: EffectiveModifierMode) {
  const passthrough = mode === "passthrough";
  const target = (code: string) => keyFamily(remapKeyboardCode(code, mode));
  // Prefer a physical Ctrl over Win when both can trigger the same shortcut.
  const rows = [
    { code: "Control", local: "Ctrl", short: passthrough ? "⌃" : "Ctrl" },
    { code: "Alt", local: "Alt", short: "Alt" },
    { code: "Meta", local: passthrough ? MAC_KEY_LABELS.Meta : "Win / Super", short: passthrough ? "⌘" : "Win" },
  ].flatMap(({ code, local, short }) => {
    const left = target(`${code}Left`);
    const right = target(`${code}Right`);
    if (left === right) return [{ local, short, remote: left }];
    return [
      { local: `Left ${local}`, short: `L${short}`, remote: left },
      { local: `Right ${local}`, short: `R${short}`, remote: right },
    ];
  });
  rows.push({ local: "Caps Lock", short: "Caps Lock", remote: target("CapsLock") });
  return rows;
}

function ModifierMapping({ setting }: { setting: ModifierMapSetting }) {
  const mode = resolveModifierMode(setting);
  const rows = modifierRows(mode);

  return (
    <div aria-live="polite" className="rounded-2xl bg-(--md-dark-surface-container-high) px-3 py-2">
      <table aria-label="Modifier key mapping" className="w-full table-fixed text-left leading-[18px]">
        {setting === "auto" && (
          <caption className="pb-1 text-left font-medium text-(--md-dark-primary)">
            Auto → {mode !== "passthrough" && "Windows / Linux · "}{MODIFIER_PRESETS[mode].label}
          </caption>
        )}
        <thead className="text-[11px] text-(--md-dark-on-surface-variant)">
          <tr>
            <th scope="col" className="font-medium">Local Key</th>
            <th scope="col" className="pl-3 font-medium">Mac Key</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ local, remote }) => (
            <tr key={local}>
              <th scope="row" className="font-normal">
                <span className="flex items-center justify-between">
                  {local}
                  <ArrowRight aria-hidden="true" className="h-3 w-3 text-(--md-dark-outline)" />
                </span>
              </th>
              <td className="pl-3 font-medium">{MAC_KEY_LABELS[remote] ?? remote}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <dl className="mt-1.5 grid grid-cols-2 gap-1.5 border-t border-(--md-dark-outline-variant) pt-1.5 text-center text-[11px] leading-4">
        {SPACE_SHORTCUTS.map(({ action, key, modifiers: [modifier] }) => {
          const target = keyFamily(modifier);
          const row = rows.find(({ remote }) => remote === target);
          if (!row) return null;
          return (
            <div key={action} className="flex flex-col items-center gap-0.5">
              <dt className="text-(--md-dark-on-surface-variant)">{action}</dt>
              <dd className="rounded-full bg-(--md-light-primary-container) px-2 py-0.5 text-(--md-light-on-primary-container) dark:bg-(--md-dark-primary-container) dark:text-(--md-dark-on-primary-container)">
                <kbd className="font-sans font-medium">{row.short}+{key}</kbd>
                {row.short === "Win" && " (Fullscreen)"}
              </dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}

function captureStatus(fullscreen: boolean, pageFullscreen: boolean, state: KeyboardLockState) {
  if (!fullscreen) {
    return {
      label: "Windowed (Partial Capture)",
      note: "Chrome reserves Ctrl+W/T/N/Tab in windowed mode",
      action: "Fullscreen + Lock",
    };
  }
  if (!pageFullscreen) {
    return {
      label: "Keyboard Lock unavailable",
      note: "Use Mirror fullscreen to capture browser shortcuts",
      action: "Fullscreen + Lock",
    };
  }
  switch (state) {
    case "locked":
      return {
        label: "Keyboard Locked (Fullscreen)",
        note: "Browser shortcuts captured · Hold Esc to exit",
      };
    case "unsupported":
      return {
        label: "Keyboard Lock unavailable",
        note: "Use the shortcuts below for keys reserved by your browser",
      };
    case "failed":
      return {
        label: "Keyboard Lock failed",
        note: "Check your browser’s Keyboard Lock permission",
        action: "Retry Lock",
      };
    case "inactive":
      return { label: "Requesting Keyboard Lock…", note: "Browser shortcuts are still reserved" };
  }
}

interface KeyboardMenuProps {
  triggerRef: Ref<HTMLButtonElement>;
  triggerClassName: string;
  pageFullscreen: boolean;
  onCaptureKeyboard: () => void;
  onSendShortcut: (modifiers: readonly string[], key: string) => void;
  onReleaseAllKeys: () => void;
  onCloseAutoFocus: () => void;
}

const focusRing = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A8C7FA]";

export function KeyboardMenu({
  triggerRef,
  triggerClassName,
  pageFullscreen,
  onCaptureKeyboard,
  onSendShortcut,
  onReleaseAllKeys,
  onCloseAutoFocus,
}: KeyboardMenuProps) {
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const connected = useMirrorStore((s) => s.status === "connected");
  const open = useMirrorStore((s) => s.keyboardMenuOpen);
  const setOpen = useMirrorStore((s) => s.setKeyboardMenuOpen);
  const fullscreen = useMirrorStore((s) => s.fullscreen);
  const lockState = useMirrorStore((s) => s.keyboardLockState);
  const modifierMode = useMirrorStore((s) => s.modifierMode);
  const setModifierMode = useMirrorStore((s) => s.setModifierMode);
  const capture = captureStatus(fullscreen, pageFullscreen, lockState);
  const locked = lockState === "locked";
  const LockIcon = locked ? Lock : LockOpen;

  return (
    <Dialog.Root modal={false} open={open} onOpenChange={setOpen}>
      <Dialog.Trigger
        ref={triggerRef}
        disabled={!connected}
        onMouseDown={(event) => event.preventDefault()}
        aria-label="Keyboard"
        aria-keyshortcuts="Control+Alt+Shift+K"
        title={`Keyboard (Ctrl+Alt+Shift+K) · ${capture.label}`}
        className={`${triggerClassName} relative disabled:opacity-50 data-[state=open]:bg-[#004A77] data-[state=open]:text-[#C2E7FF]`}
      >
        <Keyboard className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
        <span
          aria-hidden="true"
          className={`absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full ring-1 ring-[#1E1F20] ${
            locked ? "bg-[#81C995]" : fullscreen ? "bg-[#FDD663]" : "bg-[#C4C7C5]"
          }`}
        />
      </Dialog.Trigger>

      <Dialog.Content
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          closeButtonRef.current?.focus({ preventScroll: true });
        }}
        onEscapeKeyDown={(event) => event.stopPropagation()}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onCloseAutoFocus();
        }}
        className="md-scroll absolute top-full left-1/2 mt-2 max-h-[calc(100dvh-4rem)] w-[min(380px,calc(100vw-1rem))] -translate-x-1/2 space-y-2.5 overflow-y-auto rounded-[24px] border border-[#444746] bg-[#1E1F20] p-4 text-xs text-[#E3E3E3] shadow-[0_8px_24px_rgba(0,0,0,0.5)] outline-none"
      >
        <div className="flex items-center justify-between">
          <Dialog.Title className="flex items-center gap-2 text-[15px] font-medium">
            <Keyboard className="h-4 w-4 text-[#A8C7FA]" aria-hidden="true" />
            Keyboard
          </Dialog.Title>
          <kbd className="text-[11px] text-[#C4C7C5]">Ctrl+Alt+Shift+K</kbd>
          <Dialog.Close ref={closeButtonRef} aria-label="Close keyboard menu" className={triggerClassName}>
            <X className="h-4 w-4" aria-hidden="true" />
          </Dialog.Close>
        </div>

        <div className="space-y-1.5" aria-live="polite">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium ${
              locked ? "bg-[#133322] text-[#81C995]" : "bg-[#3A2E14] text-[#FDD663]"
            }`}>
              <LockIcon className="h-3 w-3" aria-hidden="true" />
              {capture.label}
            </span>
            {capture.action && (
              <button
                type="button"
                onClick={() => {
                  // The action disappears as soon as a lock request is pending.
                  closeButtonRef.current?.focus({ preventScroll: true });
                  onCaptureKeyboard();
                }}
                className={`rounded-full bg-[#A8C7FA] px-3 py-1.5 text-[11px] font-medium text-[#062E6F] hover:bg-[#D3E3FD] ${focusRing}`}
              >
                {capture.action}
              </button>
            )}
          </div>
          <Dialog.Description className="text-[11px] text-[#C4C7C5]">{capture.note}</Dialog.Description>
        </div>

        <section className="space-y-2 border-t border-[#444746] pt-3">
          <h3 className="font-medium">Send Shortcut to Mac</h3>
          <div className="grid grid-cols-3 gap-1.5">
            {SHORTCUTS.map(({ label, action, modifiers, key }) => (
              <Dialog.Close
                key={label}
                aria-label={label}
                aria-description={action}
                onClick={() => onSendShortcut(modifiers, key)}
                className={`flex flex-col items-center rounded-xl border border-[#444746] bg-[#282A2C] py-1 transition-colors hover:border-[#A8C7FA] hover:bg-[#333537] active:bg-[#004A77] ${focusRing}`}
              >
                <span className="text-sm font-medium text-[#A8C7FA]">{label}</span>
                <span className="text-[11px] text-[#C4C7C5]">{action}</span>
              </Dialog.Close>
            ))}
          </div>
        </section>

        <label className="flex flex-wrap items-center justify-between gap-2 font-medium">
          Quick Modifier Preset
          <span className="relative">
            <select
              value={modifierMode}
              onChange={(event) => setModifierMode(event.target.value as ModifierMapSetting)}
              className={`appearance-none rounded-full border border-[#444746] bg-[#282A2C] py-2 pr-8 pl-3 text-[#A8C7FA] hover:bg-[#333537] ${focusRing}`}
            >
              {MODIFIER_MAP_SETTINGS.map((mode) => (
                <option key={mode} value={mode}>{MODIFIER_PRESETS[mode].compact}</option>
              ))}
            </select>
            <ChevronDown aria-hidden="true" className="pointer-events-none absolute top-1/2 right-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[#C4C7C5]" />
          </span>
        </label>

        <ModifierMapping setting={modifierMode} />

        <Dialog.Close
          onClick={onReleaseAllKeys}
          className={`flex w-full items-center justify-center gap-2 rounded-full border border-[#444746] py-2 font-medium text-[#A8C7FA] transition-colors hover:bg-[#333537] ${focusRing}`}
        >
          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
          Release All Stuck Keys
        </Dialog.Close>
      </Dialog.Content>
    </Dialog.Root>
  );
}
