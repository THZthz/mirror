import {
  MAC_ACTIONS, MIRROR_ACTIONS, MODIFIERS, detectDefaultModifierMode, type Chord, type ShortcutTarget,
} from "../engine";

const labels: Record<string, string> = {
  ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", Escape: "Esc",
  Minus: "−", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\", Slash: "/",
  Quote: "'", Comma: ",", Period: ".", Semicolon: ";", Backquote: "`",
};

export function keyLabel(code: string, mac = false, side = true): string {
  const match = /^(Control|Meta|Shift|Alt)(Left|Right)$/.exec(code);
  if (!match) return labels[code] ?? code.replace(/^(Key|Digit)/, "").replace("Numpad", "Num ");
  const symbols: Record<string, string> = { Control: "⌃", Alt: "⌥", Shift: "⇧", Meta: "⌘" };
  const apple = detectDefaultModifierMode() === "passthrough";
  const local: Record<string, string> = { Control: "Ctrl", Alt: apple ? "Option" : "Alt", Shift: "Shift", Meta: apple ? "Cmd" : "Win" };
  return (side ? match[2] + " " : "") + (mac ? symbols : local)[match[1]];
}

export function chordLabel(chord: Chord, mac = false): string {
  const modifiers = MODIFIERS.filter((m) => chord.modifiers.includes(m));
  return [...modifiers.map((m) => keyLabel(m, mac, !mac)), keyLabel(chord.key)].join(mac ? " " : " + ");
}

export function targetName(target: ShortcutTarget): string {
  if (target.kind === "local") return "Keep on this computer";
  if (target.kind === "mirror") return MIRROR_ACTIONS[target.action];
  const label = chordLabel(target, true);
  return MAC_ACTIONS.find((a) => chordLabel(a, true) === label)?.name ?? "Mac shortcut";
}
