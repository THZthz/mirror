import * as Dialog from "@radix-ui/react-dialog";
import { Keyboard, Lock, LockOpen, RotateCcw, Search, SlidersHorizontal, Star, X } from "lucide-react";
import { type Ref, useRef, useState } from "react";
import { KEYBOARD_PROFILES, MAC_ACTIONS, PROFILE_NAMES, type KeyboardProfile } from "../engine";
import { type KeyboardLockState, useMirrorStore } from "../store/useMirrorStore";
import { chordLabel } from "./keyboardLabels";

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
  const profile = useMirrorStore((s) => s.keyboard.active);
  const setProfile = useMirrorStore((s) => s.setKeyboardProfile);
  const bypassed = useMirrorStore((s) => s.keyboardBypassed);
  const setBypassed = useMirrorStore((s) => s.setKeyboardBypassed);
  const setSettingsOpen = useMirrorStore((s) => s.setSettingsOpen);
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
        title={`Keyboard (Ctrl+Alt+Shift+K) · ${bypassed ? "Native keys" : PROFILE_NAMES[profile]} · ${capture.label}`}
        className={`${triggerClassName} relative gap-1.5 disabled:opacity-50 data-[state=open]:bg-[#004A77] data-[state=open]:text-[#C2E7FF] md:w-auto md:px-2.5`}
      >
        <Keyboard className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
        <span className="hidden whitespace-nowrap md:inline" aria-live="polite">
          {bypassed ? "Native keys" : PROFILE_NAMES[profile]}
        </span>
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

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#444746] pt-3">
          <label className="flex items-center gap-2 font-medium">
            Profile
            <select
              aria-label="Keyboard profile"
              className={`rounded-xl border border-[#444746] bg-[#282A2C] px-2 py-2 text-[#A8C7FA] ${focusRing}`}
              value={profile}
              onChange={(e) => setProfile(e.target.value as KeyboardProfile)}
            >
              {KEYBOARD_PROFILES.map((id) => <option key={id} value={id}>{PROFILE_NAMES[id]}</option>)}
            </select>
          </label>
          <label className="flex items-center gap-1.5 text-[#C4C7C5]">
            <input type="checkbox" className="accent-[#A8C7FA]" checked={bypassed}
              onChange={(e) => setBypassed(e.target.checked)} />
            Bypass mappings
          </label>
        </div>
        {bypassed && <p role="status" className="text-[#FDD663]">Native keys until you resume, switch profiles or disconnect.</p>}
        <MacActions onSendShortcut={onSendShortcut} />
        <div className="flex flex-wrap items-center justify-between gap-1 border-t border-[#444746] pt-2">
          <button type="button" onClick={() => setSettingsOpen(true, "keyboard")}
            className={`flex items-center gap-1.5 rounded-full px-2 py-2 font-medium text-[#A8C7FA] hover:bg-[#333537] ${focusRing}`}>
            <SlidersHorizontal size={14} aria-hidden="true" /> Test &amp; customize
          </button>
          <Dialog.Close onClick={onReleaseAllKeys}
            className={`flex items-center gap-1.5 rounded-full px-2 py-2 text-[#C4C7C5] hover:bg-[#333537] ${focusRing}`}>
            <RotateCcw size={14} aria-hidden="true" /> Release All Stuck Keys
          </Dialog.Close>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}

function MacActions({ onSendShortcut }: Pick<KeyboardMenuProps, "onSendShortcut">) {
  const keyboard = useMirrorStore((s) => s.keyboard);
  const setKeyboard = useMirrorStore((s) => s.setKeyboard);
  const [search, setSearch] = useState("");
  const [showAll, setShowAll] = useState(false);
  const query = search.trim().toLowerCase();
  const { favorites } = keyboard;
  const actions = MAC_ACTIONS.filter((action) => query
    ? (action.name + " " + chordLabel(action, true)).toLowerCase().includes(query)
    : showAll || favorites.includes(action.name));

  return (
    <section className="space-y-2" aria-label="Send shortcut to Mac">
      <div className="flex items-center gap-2">
        <label className="flex min-w-0 flex-1 items-center gap-2 rounded-xl bg-[#282A2C] px-3 py-2 focus-within:ring-2 focus-within:ring-[#A8C7FA]">
          <Search size={14} className="shrink-0 text-[#C4C7C5]" aria-hidden="true" />
          <input type="search" className="min-w-0 flex-1 outline-none" aria-label="Search Mac actions"
            placeholder="Search Mac actions" value={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
        <button type="button" className={`rounded-xl px-2 py-2 text-[#A8C7FA] hover:bg-[#333537] ${focusRing}`}
          onClick={() => { setSearch(""); setShowAll(!(showAll || query)); }}>
          {showAll || query ? "Favorites" : "All actions"}
        </button>
      </div>
      <div className="grid grid-cols-2 gap-1.5">
        {actions.map((action) => {
          const pinned = favorites.includes(action.name);
          const label = chordLabel(action, true);
          return (
            <div key={action.name} className="flex items-center rounded-xl bg-[#282A2C]">
              <Dialog.Close aria-label={label} aria-description={action.name}
                onClick={() => onSendShortcut(action.modifiers, action.key)}
                className={`flex min-w-0 flex-1 flex-col items-start rounded-xl px-2.5 py-1.5 text-left hover:bg-[#333537] ${focusRing}`}>
                <span className="text-sm font-medium text-[#A8C7FA]">{label}</span>
                <span className="text-[11px] text-[#C4C7C5]">{action.name}</span>
              </Dialog.Close>
              <button type="button" aria-label={`${pinned ? "Unpin" : "Pin"} ${action.name}`} aria-pressed={pinned}
                className={`mr-1 rounded-full p-2 hover:bg-[#444746] ${focusRing}`}
                onClick={() => setKeyboard({ ...keyboard, favorites: pinned
                  ? favorites.filter((name) => name !== action.name) : [...favorites, action.name] })}>
                <Star size={14} className={pinned ? "fill-[#A8C7FA] text-[#A8C7FA]" : "text-[#C4C7C5]"} aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </div>
      {!actions.length && <p role="status" className="py-3 text-center text-[#C4C7C5]">
        {query ? "No matching actions" : "Choose All actions and star your favorites."}
      </p>}
    </section>
  );
}
