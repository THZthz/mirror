import { detectDefaultModifierMode, remapKeyboardCode, type EffectiveModifierMode } from "./keymap";

export const PROFILE_NAMES = {
  everyday: "Everyday", terminal: "Terminal", mac: "Mac Native", custom: "Custom",
} as const;
export type KeyboardProfile = keyof typeof PROFILE_NAMES;
export const KEYBOARD_PROFILES = Object.keys(PROFILE_NAMES) as KeyboardProfile[];
export const MIRROR_ACTIONS = {
  keyboard: "Open Keyboard menu", settings: "Open settings", fullscreen: "Toggle fullscreen",
  profile: "Next keyboard profile", release: "Release stuck keys", clipboard: "Send clipboard to Mac",
} as const;
export type MirrorAction = keyof typeof MIRROR_ACTIONS;
export const MODIFIERS = [
  "ControlLeft", "ControlRight", "AltLeft", "AltRight",
  "ShiftLeft", "ShiftRight", "MetaLeft", "MetaRight",
] as const;
export type Modifier = typeof MODIFIERS[number];
export type Chord = { modifiers: readonly Modifier[]; key: string };
export type ShortcutTarget =
  | ({ kind: "mac" } & Chord)
  | { kind: "mirror"; action: MirrorAction }
  | { kind: "local" };
export interface ShortcutRule {
  source: Chord;
  target: ShortcutTarget;
  enabled: boolean;
}
export interface ProfileOptions {
  modifiers: Partial<Record<Modifier, Modifier>>;
  rules: ShortcutRule[];
}
export interface KeyboardPreferences {
  active: KeyboardProfile;
  profiles: Record<KeyboardProfile, ProfileOptions>;
  favorites: string[];
}

// Physical positions supported by the Mac injector. Caps Lock is a latch, not a chord modifier.
export const SHORTCUT_KEYS = [
  ...Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", (c) => "Key" + c),
  ...Array.from("0123456789", (n) => "Digit" + n),
  "Space", "Tab", "Enter", "Escape", "Backspace", "Delete", "Home", "End", "PageUp", "PageDown",
  "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Insert", "Help", "ContextMenu",
  "Minus", "Equal", "BracketLeft", "BracketRight", "Backslash", "Semicolon", "Quote", "Backquote",
  "Comma", "Period", "Slash", "IntlBackslash", "IntlYen", "IntlRo",
  ...Array.from({ length: 20 }, (_, i) => "F" + (i + 1)),
  ...Array.from("0123456789", (n) => "Numpad" + n),
  "NumpadDecimal", "NumpadMultiply", "NumpadAdd", "NumpadDivide", "NumpadEnter", "NumpadSubtract",
  "NumpadEqual", "NumpadComma", "NumLock",
];

export function mac(key: string, ...modifiers: Modifier[]): Chord & { kind: "mac" } {
  return { kind: "mac", modifiers, key };
}
const cmd = "MetaLeft", ctrl = "ControlLeft", shift = "ShiftLeft", option = "AltLeft";
export const MAC_ACTIONS = [
  { name: "Switch app", ...mac("Tab", cmd) },
  { name: "Spotlight", ...mac("Space", cmd) },
  { name: "Input source", ...mac("Space", ctrl) },
  { name: "Mission Control", ...mac("ArrowUp", ctrl) },
  { name: "Previous Space", ...mac("ArrowLeft", ctrl) },
  { name: "Next Space", ...mac("ArrowRight", ctrl) },
  { name: "Escape", ...mac("Escape") },
  { name: "Interrupt", ...mac("KeyC", ctrl) },
  { name: "Close tab", ...mac("KeyW", cmd) },
  { name: "New tab", ...mac("KeyT", cmd) },
  { name: "New window", ...mac("KeyN", cmd) },
  { name: "Quit app", ...mac("KeyQ", cmd) },
  { name: "Copy", ...mac("KeyC", cmd) },
  { name: "Cut", ...mac("KeyX", cmd) },
  { name: "Paste", ...mac("KeyV", cmd) },
  { name: "Undo", ...mac("KeyZ", cmd) },
  { name: "Redo", ...mac("KeyZ", shift, cmd) },
  { name: "Select all", ...mac("KeyA", cmd) },
  { name: "Find", ...mac("KeyF", cmd) },
  { name: "Save", ...mac("KeyS", cmd) },
  { name: "Move one word left", ...mac("ArrowLeft", option) },
  { name: "Move one word right", ...mac("ArrowRight", option) },
  { name: "Delete previous word", ...mac("Backspace", option) },
  { name: "Start of line", ...mac("ArrowLeft", cmd) },
  { name: "End of line", ...mac("ArrowRight", cmd) },
  { name: "Start of document", ...mac("ArrowUp", cmd) },
  { name: "End of document", ...mac("ArrowDown", cmd) },
  { name: "Return", ...mac("Enter") },
];

export function defaultKeyboard(platform?: string): KeyboardPreferences {
  return {
    active: detectDefaultModifierMode(platform) === "passthrough" ? "mac" : "everyday",
    profiles: {
      everyday: { modifiers: {}, rules: [] }, terminal: { modifiers: {}, rules: [] },
      mac: { modifiers: {}, rules: [] }, custom: { modifiers: {}, rules: [] },
    },
    favorites: ["Switch app", "Spotlight", "Input source", "Mission Control", "Interrupt", "Escape"],
  };
}

export function modifierCode(code: string): Modifier | undefined {
  if (code === "OSLeft") return "MetaLeft";
  if (code === "OSRight") return "MetaRight";
  return MODIFIERS.find((m) => m === code);
}

export function mapModifier(prefs: KeyboardPreferences, code: Modifier): Modifier {
  const base: EffectiveModifierMode = prefs.active === "everyday" ? "win_left_ctrl_to_cmd" : "passthrough";
  return prefs.profiles[prefs.active].modifiers[code] ?? remapKeyboardCode(code, base) as Modifier;
}

export function chordId(chord: Chord): string {
  return [...MODIFIERS.filter((m) => chord.modifiers.includes(m)), chord.key].join("+");
}

export function isMenuChord({ key, modifiers }: Chord): boolean {
  return key === "KeyK" && ["Control", "Alt", "Shift"].every((family) => modifiers.some((m) => m.startsWith(family)))
    && !modifiers.some((m) => m.startsWith("Meta"));
}

export function sameChord(a: Chord, b: Chord): boolean {
  return a.key === b.key && a.modifiers.length === b.modifiers.length &&
    a.modifiers.every((m) => b.modifiers.includes(m));
}

// The capture path and tester both use physical sides, before base modifier translation.
function profileShortcut(profile: KeyboardProfile, { modifiers, key }: Chord): ShortcutTarget | undefined {
  if (profile !== "everyday" && profile !== "terminal") return;
  if (modifiers.some((m) => m !== ctrl && !m.startsWith("Shift"))) return;
  const hasCtrl = modifiers.includes(ctrl);
  const shifts = modifiers.filter((m) => m.startsWith("Shift"));
  if (hasCtrl && key === "Space") return mac("Space", shifts.length ? cmd : ctrl);
  if (profile === "terminal") {
    if (hasCtrl && shifts.length && (key === "KeyC" || key === "KeyV")) return mac(key, cmd);
    return;
  }
  if (key === "Home" || key === "End") {
    const start = key === "Home";
    return mac(hasCtrl ? (start ? "ArrowUp" : "ArrowDown") : (start ? "ArrowLeft" : "ArrowRight"), ...shifts, cmd);
  }
  if (!hasCtrl) return;
  if (key === "ArrowLeft" || key === "ArrowRight" || key === "Backspace" || key === "Delete") {
    return mac(key, option, ...shifts);
  }
  if (key === "KeyY" && !shifts.length) return mac("KeyZ", shift, cmd);
}

export function resolveShortcut(prefs: KeyboardPreferences, source: Chord) {
  if (isMenuChord(source)) {
    return { origin: "Reserved", target: { kind: "mirror", action: "keyboard" } } as const;
  }
  const settings = prefs.profiles[prefs.active];
  const rule = settings.rules.find((r) => r.enabled && sameChord(source, r.source));
  if (rule) return { origin: "Override", target: rule.target } as const;
  const target = profileShortcut(prefs.active, source);
  if (target) return { origin: "Profile", target } as const;
  const modifiers = new Set(source.modifiers.map((m) => mapModifier(prefs, m)));
  return { origin: "Base", target: mac(source.key, ...modifiers) } as const;
}

export function captureWarning(chord: Chord, locked: boolean): string | undefined {
  const has = (type: string) => chord.modifiers.some((m) => m.startsWith(type));
  if ((has("Alt") && ["Tab", "F4"].includes(chord.key)) || (has("Control") && has("Alt") && chord.key === "Delete")
    || (has("Meta") && detectDefaultModifierMode() !== "passthrough")) {
    return "Your operating system may intercept this shortcut. Try another combination.";
  }
  if (!locked && ((has("Control") || has("Meta")) &&
    ["KeyW", "KeyT", "KeyN", "Tab", "KeyL", "KeyR"].includes(chord.key) || ["F5", "F11"].includes(chord.key))) {
    return "The browser may take this shortcut. Try fullscreen with Keyboard Lock or choose another combination.";
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function validModifier(code: unknown): code is Modifier {
  return MODIFIERS.some((m) => m === code);
}
function validChord(value: unknown): value is Chord {
  return record(value) && typeof value.key === "string" && SHORTCUT_KEYS.includes(value.key)
    && Array.isArray(value.modifiers) && value.modifiers.every(validModifier)
    && new Set(value.modifiers).size === value.modifiers.length;
}
function validRule(value: unknown): value is ShortcutRule {
  if (!record(value) || typeof value.enabled !== "boolean" || !validChord(value.source) || isMenuChord(value.source)) return false;
  const target = value.target;
  return record(target) && (target.kind === "local" || (target.kind === "mac" && validChord(target))
    || (target.kind === "mirror" && typeof target.action === "string" && Object.hasOwn(MIRROR_ACTIONS, target.action)));
}

export function validKeyboard(value: unknown): value is KeyboardPreferences {
  if (!record(value) || !KEYBOARD_PROFILES.some((p) => value.active === p) || !record(value.profiles)) return false;
  for (const name of KEYBOARD_PROFILES) {
    const config = value.profiles[name];
    if (!record(config) || !record(config.modifiers) || !Array.isArray(config.rules)
      || !Object.entries(config.modifiers).every(([from, to]) => validModifier(from) && validModifier(to))
      || !config.rules.every(validRule) || new Set(config.rules.map((r) => chordId(r.source))).size !== config.rules.length) return false;
  }
  return Array.isArray(value.favorites) && value.favorites.every((f) => MAC_ACTIONS.some((a) => a.name === f))
    && new Set(value.favorites).size === value.favorites.length;
}
