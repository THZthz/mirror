import { useRef, useState, type KeyboardEvent } from "react";
import { Keyboard, Pencil, TriangleAlert } from "lucide-react";
import {
  MAC_ACTIONS, MIRROR_ACTIONS, MODIFIERS, SHORTCUT_KEYS, captureWarning, chordId,
  isMenuChord, mac, modifierCode, physicalChord, sameChord,
  type Chord, type MirrorAction, type ShortcutTarget,
} from "../engine";
import { chordLabel, keyLabel, targetName } from "./keyboardLabels";

export const field = "min-w-0 rounded-xl border border-[#494D50] bg-[#1E1F20] px-2.5 py-2 text-xs text-[#E3E3E3] hover:border-[#8E918F]";
export const link = "inline-flex items-center justify-center gap-1.5 rounded-full px-2.5 py-2 font-medium text-[#A8C7FA] hover:bg-[#383B3E]";
export const primary = "inline-flex items-center justify-center gap-1.5 rounded-full bg-[#A8C7FA] px-4 py-2 font-medium text-[#062E6F] hover:bg-[#D3E3FD]";

function ChordPicker({ value, onChange, remote }: {
  value: Chord; onChange: (chord: Chord) => void; remote: boolean;
}) {
  const name = remote ? "Mac" : "Local";
  return (
    <fieldset className="space-y-2">
      <legend className="text-[#C4C7C5]">{name} modifiers · choose either side</legend>
      <div className="grid grid-cols-2 gap-1 sm:grid-cols-4">
        {MODIFIERS.map((code) => {
          const selected = value.modifiers.includes(code);
          return (
            <button key={code} type="button" aria-pressed={selected}
              aria-label={name + " " + code.replace(/(Left|Right)$/, " $1")}
              onClick={() => onChange({
                key: value.key,
                modifiers: MODIFIERS.filter((m) => m === code ? !selected : value.modifiers.includes(m)),
              })}
              className={`rounded-lg border px-1 py-1.5 ${selected
                ? "border-[#A8C7FA] bg-[#004A77] text-[#C2E7FF]" : "border-[#494D50] hover:bg-[#333537]"}`}>
              {keyLabel(code, remote)}
            </button>
          );
        })}
      </div>
      <label className="flex items-center justify-between gap-2">
        {name} key
        <select value={value.key} className={field + " w-1/2"}
          onChange={(e) => onChange({ ...value, key: e.target.value })}>
          {SHORTCUT_KEYS.map((key) => <option key={key} value={key}>{keyLabel(key)}</option>)}
        </select>
      </label>
    </fieldset>
  );
}

function Recorder({ onChange }: { onChange: (chord: Chord) => void }) {
  const [recording, setRecording] = useState(false);
  const [message, setMessage] = useState("");
  const held = useRef(new Set<string>());

  function stop() {
    held.current.clear();
    setRecording(false);
    setMessage("");
  }

  function record(event: KeyboardEvent<HTMLButtonElement>) {
    if (!recording) return;
    const e = event.nativeEvent;
    if (e.code === "Tab" && !e.altKey && !e.metaKey && !e.ctrlKey) {
      stop();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (e.repeat) return;
    if (e.code === "Escape") return stop();
    if (e.key === "AltGraph" || e.getModifierState("AltGraph") || e.isComposing) {
      held.current.clear();
      setMessage("Text input detected. Use Choose keys for this combination.");
      return;
    }
    if (modifierCode(e.code)) {
      held.current.add(e.code);
      setMessage([...held.current].map((code) => keyLabel(code)).join(" + ") + " + …");
      return;
    }
    if (!SHORTCUT_KEYS.includes(e.code)) {
      setMessage("Unsupported key. Select a physical key from Choose keys.");
      return;
    }
    onChange(physicalChord(e, held.current));
    stop();
  }

  return (
    <>
      <button type="button" className={recording ? primary : link} data-recording={recording}
        aria-pressed={recording} onKeyDown={record} onKeyUp={(e) => {
          if (held.current.delete(e.code)) setMessage([...held.current].map((code) => keyLabel(code)).join(" + "));
        }}
        onClick={() => recording ? stop() : setRecording(true)} onBlur={stop}>
        <Keyboard size={15} aria-hidden="true" /> {recording ? "Listening… Esc cancels" : "Record shortcut"}
      </button>
      {recording && <span role="status" className="w-full text-center text-[#FDD663]">
        {message || "Press your keys. Use Choose keys for browser shortcuts like Ctrl+W."}
      </span>}
    </>
  );
}

function Keycaps({ chord, remote = false }: { chord: Chord; remote?: boolean }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-center gap-1.5">
      {[...chord.modifiers, chord.key].map((code) =>
        <kbd key={code} className={`inline-flex min-h-8 min-w-0 max-w-full items-center justify-center rounded-lg border-b-[3px] px-2.5 py-1 font-sans text-sm font-medium wrap-anywhere ${remote
          ? "border-[#28618B] bg-[#004A77] text-[#C2E7FF]" : "border-[#54585E] bg-[#393C40]"}`}>
          {keyLabel(code, remote, !remote || code.endsWith("Right") && !!modifierCode(code))}
        </kbd>,
      )}
    </div>
  );
}

const examples: Chord[] = [
  { modifiers: ["ControlLeft"], key: "KeyC" }, { modifiers: ["ControlRight"], key: "KeyC" },
  { modifiers: ["ControlLeft", "ShiftLeft"], key: "KeyC" }, { modifiers: ["ControlLeft"], key: "Space" },
  { modifiers: ["ControlLeft"], key: "ArrowLeft" }, { modifiers: ["ControlLeft"], key: "KeyW" },
];

interface ShortcutEditorProps {
  source: Chord;
  onChange: (source: Chord) => void;
  target: ShortcutTarget;
  origin: string;
  override?: ShortcutTarget;
  editOnOpen?: boolean;
  locked: boolean;
  onSave: (target: ShortcutTarget) => void;
  onRemove: () => void;
}

export function ShortcutEditor({
  source, onChange, target, origin, override, editOnOpen, locked, onSave, onRemove,
}: ShortcutEditorProps) {
  const [choosing, setChoosing] = useState(false);
  const [draft, setDraft] = useState<ShortcutTarget | null>(editOnOpen && override ? override : null);
  const [custom, setCustom] = useState(() => draft?.kind === "mac" && !MAC_ACTIONS.some((a) => sameChord(a, draft)));
  const preview = draft ?? target;
  const reserved = isMenuChord(source);
  const warning = preview.kind !== "local" && captureWarning(source, locked);
  const editRef = useRef<HTMLButtonElement>(null);
  const selectRef = useRef<HTMLSelectElement>(null);
  const option = preview.kind === "mirror" ? preview.action
    : preview.kind === "local" ? "local" : custom ? "custom" : chordId(preview);

  function changeTarget(value: string) {
    setCustom(value === "custom");
    if (value === "local") setDraft({ kind: "local" });
    else if (value === "custom") setDraft(preview.kind === "mac" ? preview : mac(source.key));
    else if (Object.hasOwn(MIRROR_ACTIONS, value)) setDraft({ kind: "mirror", action: value as MirrorAction });
    else {
      const action = MAC_ACTIONS.find((item) => chordId(item) === value)!;
      setDraft(mac(action.key, ...action.modifiers));
    }
  }

  function edit() {
    const next = override ?? target;
    setDraft(next);
    setChoosing(false);
    setCustom(next.kind === "mac" && !MAC_ACTIONS.some((a) => sameChord(a, next)));
    requestAnimationFrame(() => selectRef.current?.focus());
  }

  function finish() {
    setDraft(null);
    requestAnimationFrame(() => editRef.current?.focus({ preventScroll: true }));
  }

  return (
    <section className="space-y-3 rounded-2xl bg-[#282A2C] p-3.5" aria-label="Shortcut tester">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <h3 className="text-[13px] font-medium">Try a shortcut</h3>
        <span className="text-[11px] text-[#C4C7C5]">Preview only · Nothing sent to the Mac</span>
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1 py-1 text-center" aria-live="polite">
        <div className="space-y-2">
          <div className="text-[#C4C7C5]">You press</div>
          <Keycaps chord={source} />
        </div>
        <span className="mt-6 text-lg text-[#C4C7C5]" aria-hidden="true">→</span>
        <div className="space-y-2">
          <div className="text-[#C4C7C5]">{preview.kind === "mac" ? "Mac receives" : "Handled by"}</div>
          {preview.kind === "mac" ? <Keycaps chord={preview} remote /> :
            <div className="py-2 text-sm font-medium text-[#A8C7FA]">{preview.kind === "mirror" ? "Mirror" : "This computer"}</div>}
        </div>
      </div>
      {warning && <p className="flex items-start gap-2 text-[11px] leading-4 text-[#FDD663]">
        <TriangleAlert size={14} className="shrink-0" aria-hidden="true" />{warning}
      </p>}
      {draft ? (
        <div className="space-y-3 rounded-xl bg-[#1E1F20] p-3">
          <label className="block space-y-1.5">
            <span>Send {chordLabel(source)} to</span>
            <select ref={selectRef} autoFocus={editOnOpen} aria-label="Shortcut destination" className={field + " block w-full"}
              value={option} onChange={(e) => changeTarget(e.target.value)}>
              <option value="custom">Custom Mac shortcut…</option>
              <option value="local">Keep on this computer</option>
              <optgroup label="Mirror actions">
                {Object.entries(MIRROR_ACTIONS).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </optgroup>
              <optgroup label="Mac shortcuts">
                {MAC_ACTIONS.map((a) => <option key={a.name} value={chordId(a)}>{a.name} · {chordLabel(a, true)}</option>)}
              </optgroup>
            </select>
          </label>
          {custom && draft.kind === "mac" &&
            <ChordPicker value={draft} remote onChange={(next) => setDraft(mac(next.key, ...next.modifiers))} />}
          <p className="text-[11px] text-[#C4C7C5]">
            {override ? "Replaces the existing mapping" : "Overrides the profile default"} for this combination only.
            {!source.modifiers.length && /^(Key|Digit|Space)/.test(source.key) && " This will replace a typing key."}
          </p>
          <div className="flex justify-end gap-2">
            <button type="button" className={link} onClick={finish}>Cancel</button>
            <button type="button" className={primary} onClick={() => { onSave(draft); finish(); }}>
              {override ? "Update mapping" : "Save mapping"}
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[#1E1F20] p-3">
            <div role="status">
              <div className="text-[14px] font-medium">{targetName(target)}</div>
              <div className="text-[11px] text-[#C4C7C5]">{origin}</div>
            </div>
            {!reserved && <div className="flex items-center gap-1">
              {override && <button type="button" className={link} onClick={onRemove}>Use default</button>}
              <button ref={editRef} type="button" className={primary} onClick={edit}>
                <Pencil size={13} aria-hidden="true" /> Change
              </button>
            </div>}
          </div>
          <div className="flex flex-wrap items-center justify-center gap-1">
            <Recorder onChange={onChange} />
            <button type="button" className={link} aria-expanded={choosing} onClick={() => setChoosing(!choosing)}>
              {choosing ? "Hide keys" : "Choose keys"}
            </button>
          </div>
          {choosing ? <ChordPicker value={source} remote={false} onChange={onChange} /> : (
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
              {examples.map((example) => <button key={chordId(example)} type="button"
                onClick={() => onChange(example)} aria-pressed={sameChord(example, source)}
                className="rounded-xl border border-[#494D50] px-1 py-2 hover:bg-[#333537] aria-pressed:border-[#A8C7FA] aria-pressed:text-[#A8C7FA]">
                {chordLabel(example).replaceAll("Left ", "")}
              </button>)}
            </div>
          )}
        </>
      )}
    </section>
  );
}
