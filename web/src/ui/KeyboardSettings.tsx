import { useRef, useState } from "react";
import { ArrowRight, Check, Trash2 } from "lucide-react";
import {
  KEYBOARD_PROFILES, MODIFIERS, PROFILE_NAMES, chordId, defaultKeyboard, mapModifier,
  resolveShortcut, sameChord, validKeyboard, type Chord, type KeyboardPreferences, type Modifier,
  type ShortcutTarget,
} from "../engine";
import { useMirrorStore } from "../store/useMirrorStore";
import { chordLabel, keyLabel, targetName } from "./keyboardLabels";
import { ShortcutEditor, field, link, primary } from "./ShortcutEditor";

const descriptions = {
  everyday: "Left Ctrl works as Command. Right Ctrl stays Control. Ctrl+Space switches input sources.",
  terminal: "Ctrl stays Control. Use Ctrl+Shift+C and Ctrl+Shift+V to copy and paste.",
  mac: "Use the Mac keyboard layout with your own optional overrides.",
  custom: "Start with the physical keys and build your own layout.",
};

function ModifierSettings() {
  const keyboard = useMirrorStore((s) => s.keyboard);
  const updateProfile = useMirrorStore((s) => s.updateProfile);
  const { modifiers } = keyboard.profiles[keyboard.active];
  return (
    <details className="rounded-2xl bg-[#282A2C] p-3.5">
      <summary className="cursor-pointer font-medium">Modifier keys</summary>
      <p className="mt-2 text-[#C4C7C5]">Applies to unmatched shortcuts and pointer gestures.</p>
      <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
        {MODIFIERS.map((code) => (
          <label key={code} className="flex items-center gap-1.5">
            <span className="flex-1">{keyLabel(code)}</span>
            <ArrowRight size={12} aria-hidden="true" className="text-[#C4C7C5]" />
            <select value={mapModifier(keyboard, code)} aria-label={`Map ${keyLabel(code)}`}
              className={field + " w-[52%]"} onChange={(e) =>
                updateProfile({ modifiers: { ...modifiers, [code]: e.target.value as Modifier } })}>
              {MODIFIERS.map((m) => <option value={m} key={m}>{keyLabel(m, true)}</option>)}
            </select>
          </label>
        ))}
      </div>
      <button type="button" className={link + " mt-2"} onClick={() => updateProfile({ modifiers: {} })}>
        Restore profile modifiers
      </button>
    </details>
  );
}

function ManageKeyboard() {
  const keyboard = useMirrorStore((s) => s.keyboard);
  const setKeyboard = useMirrorStore((s) => s.setKeyboard);
  const updateProfile = useMirrorStore((s) => s.updateProfile);
  const input = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<KeyboardPreferences | "reset" | null>(null);
  const [error, setError] = useState("");

  async function readFile(file: File) {
    setError("");
    setPending(null);
    try {
      const data: unknown = JSON.parse(await file.text());
      if (!validKeyboard(data)) throw new Error();
      setPending(data);
    } catch {
      setError("Invalid keyboard file. Check the profiles, keys and duplicate shortcuts.");
    }
  }

  function download() {
    const blob = new Blob([JSON.stringify(keyboard, null, 2)], { type: "application/json" });
    const anchor = document.createElement("a");
    anchor.href = URL.createObjectURL(blob);
    anchor.download = "mirror-keyboard.json";
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(anchor.href), 1000);
  }

  return (
    <div>
      <div className="flex flex-wrap justify-between gap-1">
        <button type="button" className={link} onClick={() => { setPending("reset"); setError(""); }}>Reset profile</button>
        <div>
          <input type="file" hidden ref={input} accept="application/json,.json" aria-label="Keyboard settings file"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void readFile(file);
              e.target.value = "";
            }} />
          <button type="button" className={link} onClick={() => input.current?.click()}>Import</button>
          <button type="button" className={link} onClick={download}>Export</button>
        </div>
      </div>
      {error && <p role="alert" className="text-[#F2B8B5]">{error}</p>}
      {pending && (
        <div className="space-y-2 rounded-xl bg-[#282A2C] p-3">
          <p>{pending === "reset" ? `Remove all ${PROFILE_NAMES[keyboard.active]} overrides and modifier changes?`
            : "Replace all keyboard profiles and favorites with the imported settings?"}</p>
          <div className="flex justify-end gap-2">
            <button type="button" className={link} onClick={() => setPending(null)}>Cancel</button>
            <button type="button" className={primary} onClick={() => {
              if (pending === "reset") updateProfile(defaultKeyboard().profiles[keyboard.active]);
              else setKeyboard(pending);
              setPending(null);
            }}>{pending === "reset" ? "Reset" : "Replace all"}</button>
          </div>
        </div>
      )}
    </div>
  );
}

export function KeyboardSettings() {
  const keyboard = useMirrorStore((s) => s.keyboard);
  const setProfile = useMirrorStore((s) => s.setKeyboardProfile);
  const updateProfile = useMirrorStore((s) => s.updateProfile);
  const bypassed = useMirrorStore((s) => s.keyboardBypassed);
  const setBypassed = useMirrorStore((s) => s.setKeyboardBypassed);
  const locked = useMirrorStore((s) => s.keyboardLocked);
  const guard = useMirrorStore((s) => s.confirmBeforeUnload);
  const setGuard = useMirrorStore((s) => s.setConfirmBeforeUnload);
  const [source, setSource] = useState<Chord>({ modifiers: ["ControlLeft"], key: "KeyC" });
  const [selection, setSelection] = useState(0);
  const body = useRef<HTMLDivElement>(null);
  const { active, profiles } = keyboard;
  const { rules } = profiles[active];
  const current = rules.find((r) => sameChord(source, r.source));
  const { origin, target } = resolveShortcut(keyboard, source);

  function save(target: ShortcutTarget) {
    const next = { source, target, enabled: true };
    updateProfile({ rules: current ? rules.map((r) => r === current ? next : r) : [...rules, next] });
  }

  return (
    <div ref={body} className="md-scroll flex-1 space-y-4 overflow-y-auto px-4 py-4 text-xs sm:px-6">
      <section className="space-y-2">
        <div className="grid grid-cols-2 gap-1 rounded-2xl bg-[#282A2C] p-1 sm:grid-cols-4 sm:rounded-full"
          role="group" aria-label="Keyboard profile">
          {KEYBOARD_PROFILES.map((id) => (
            <button type="button" key={id} aria-pressed={id === active} onClick={() => {
              setSelection(0);
              setProfile(id);
            }}
              className="flex items-center justify-center gap-1 rounded-full py-2.5 font-medium text-[#C4C7C5] hover:bg-[#333537] aria-pressed:bg-[#004A77] aria-pressed:text-[#C2E7FF]">
              {id === active && <Check size={14} aria-hidden="true" />}{PROFILE_NAMES[id]}
            </button>
          ))}
        </div>
        <p className="px-1 leading-4 text-[#C4C7C5]">
          {Object.keys(profiles[active].modifiers).length || rules.length
            ? "Your custom settings are active. Test a shortcut below to check its mapping."
            : descriptions[active]}
        </p>
        {bypassed && <div role="status" className="rounded-xl bg-[#3A2E14] px-3 text-[#FDD663]">
          Mappings paused. Previewing {PROFILE_NAMES[active]}.
          <button type="button" className={link} onClick={() => setBypassed(false)}>Resume mappings</button>
        </div>}
      </section>

      <ShortcutEditor key={active + selection} editOnOpen={selection > 0} source={source} onChange={setSource}
        target={target} locked={locked} override={current?.target}
        origin={origin === "Reserved" ? "Reserved by Mirror" : origin === "Override" ? "Custom mapping"
          : current ? "Mapping disabled" : PROFILE_NAMES[active] + (origin === "Base" ? " · Base keys" : " default")}
        onSave={save} onRemove={() => updateProfile({ rules: rules.filter((r) => r !== current) })} />

      <section className="space-y-2 px-1">
        <h3 className="font-medium">Custom mappings · {rules.length}</h3>
        {!rules.length && <p className="text-[#C4C7C5]">Choose or record a shortcut above, then select Change.</p>}
        {rules.map((rule) => {
          const name = chordLabel(rule.source);
          return (
            <div key={chordId(rule.source)} className="flex items-center gap-2 border-t border-[#444746] py-1">
              <input type="checkbox" className="accent-[#A8C7FA]" aria-label={`Enable ${name}`}
                checked={rule.enabled} onChange={() => updateProfile({
                  rules: rules.map((r) => r === rule ? { ...r, enabled: !r.enabled } : r),
                })} />
              <button type="button" className="flex min-w-0 flex-1 flex-wrap items-center gap-1 rounded-lg p-2 text-left hover:bg-[#282A2C]"
                aria-label={`Edit ${name}`} onClick={() => {
                  setSource(rule.source);
                  setSelection((n) => n + 1);
                  body.current?.scrollTo({ top: 0 });
                }}>
                <span>{name}</span><ArrowRight size={13} aria-hidden="true" />
                <span className="text-[#A8C7FA]">{targetName(rule.target)}
                  {rule.target.kind === "mac" && " · " + chordLabel(rule.target, true)}</span>
              </button>
              <button type="button" aria-label={`Delete ${name}`} className={link}
                onClick={() => updateProfile({ rules: rules.filter((r) => r !== rule) })}>
                <Trash2 size={15} aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </section>
      <ModifierSettings />
      <label className="flex items-center gap-2 px-1">
        <input className="accent-[#A8C7FA]" type="checkbox" role="switch" checked={guard}
          onChange={(e) => setGuard(e.target.checked)} />
        Warn before closing tab (Ctrl+W guard)
      </label>
      <p className="px-1 text-[11px] leading-4 text-[#C4C7C5]">
        Ctrl+Alt+Shift+K opens the Keyboard menu. Use fullscreen for Keyboard Lock and hold Esc to exit.
        Shortcuts use physical key positions. The Mac’s active app determines their effect.
      </p>
      <ManageKeyboard key={active} />
    </div>
  );
}
