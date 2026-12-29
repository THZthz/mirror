import { describe, expect, it } from "vitest";
import {
  captureWarning, defaultKeyboard, mac, MODIFIERS, resolveShortcut, validKeyboard, type Chord,
} from "./shortcuts";

const ctrl = "ControlLeft", cmd = "MetaLeft", option = "AltLeft";
const copy: Chord = { modifiers: [ctrl], key: "KeyC" };

describe("Keyboard profiles", () => {
  it("defaults to the viewer's platform and starts Custom with no translations", () => {
    expect(defaultKeyboard("MacIntel").active).toBe("mac");
    for (const profile of ["mac", "custom"] as const) {
      const prefs = defaultKeyboard("Win32");
      expect(prefs.active).toBe("everyday");
      prefs.active = profile;
      for (const m of MODIFIERS) {
        expect(resolveShortcut(prefs, { key: "Home", modifiers: [m] }).target).toEqual(mac("Home", m));
      }
    }
  });

  it.each<[Chord, ReturnType<typeof mac>]>([
    [copy, mac("KeyC", cmd)],
    [{ key: "KeyC", modifiers: ["ControlRight"] }, mac("KeyC", "ControlRight")],
    [{ key: "Space", modifiers: [ctrl] }, mac("Space", ctrl)],
    [{ key: "Space", modifiers: ["ShiftRight", ctrl] }, mac("Space", cmd)],
    [{ key: "ArrowLeft", modifiers: [ctrl, "ShiftRight"] }, mac("ArrowLeft", option, "ShiftRight")],
    [{ key: "Backspace", modifiers: [ctrl] }, mac("Backspace", option)],
    [{ key: "End", modifiers: [] }, mac("ArrowRight", cmd)],
    [{ key: "Home", modifiers: [ctrl, "ShiftLeft"] }, mac("ArrowUp", "ShiftLeft", cmd)],
    [{ key: "KeyY", modifiers: [ctrl] }, mac("KeyZ", "ShiftLeft", cmd)],
    [{ key: "KeyY", modifiers: [ctrl, option] }, mac("KeyY", cmd, option)],
  ])("translates physical Everyday chords exactly: %o", (source, target) => {
    expect(resolveShortcut(defaultKeyboard("Linux"), source).target).toEqual(target);
  });

  it("gives rules precedence within their profile and preserves side-specific base mapping", () => {
    const prefs = defaultKeyboard("Win32");
    prefs.active = "terminal";
    const source: Chord = { key: "KeyV", modifiers: ["ShiftLeft", ctrl] };
    const rule = { source, enabled: true, target: { kind: "local" } as const };
    prefs.profiles.terminal.rules.push(rule);
    expect(resolveShortcut(prefs, { ...source, modifiers: [ctrl, "ShiftLeft"] }).target).toEqual(rule.target);
    expect(resolveShortcut(prefs, copy).target).toEqual(mac("KeyC", ctrl));
    rule.enabled = false;
    expect(resolveShortcut(prefs, source).target).toEqual(mac("KeyV", cmd));
    rule.enabled = true;
    prefs.active = "everyday";
    prefs.profiles.everyday.modifiers[ctrl] = "AltRight";
    expect(resolveShortcut(prefs, source).target).toEqual(mac("KeyV", "ShiftLeft", "AltRight"));
  });

  it("rejects malformed, duplicate, unsupported and reserved shortcuts", () => {
    const prefs = defaultKeyboard();
    const rule = { source: copy, target: mac("KeyV", cmd), enabled: true };
    const options = prefs.profiles.mac;
    options.rules = [rule];
    expect(validKeyboard(prefs)).toBe(true);
    options.rules.push(rule);
    expect(validKeyboard(prefs)).toBe(false);
    const source: Chord = { key: "KeyK", modifiers: ["ControlRight", option, "ShiftLeft"] };
    options.rules = [{ ...rule, source }];
    expect(validKeyboard(prefs)).toBe(false);
    expect(resolveShortcut(prefs, source).origin).toBe("Reserved");
    options.rules = [{ ...rule, target: mac("F21") }];
    expect(validKeyboard(prefs)).toBe(false);
    options.rules = [{ ...rule, target: mac("Space", ctrl, ctrl) }];
    expect(validKeyboard(prefs)).toBe(false);
    expect(validKeyboard({})).toBe(false);
    expect(validKeyboard({ ...defaultKeyboard(), favorites: ["bogus"] })).toBe(false);
  });

  it("distinguishes potential OS interception from browser lock status", () => {
    expect(captureWarning({ key: "Tab", modifiers: [option] }, true)).toContain("operating system");
    expect(captureWarning({ key: "KeyW", modifiers: [ctrl] }, false)).toContain("Keyboard Lock");
    expect(captureWarning({ key: "KeyW", modifiers: [ctrl] }, true)).toBeUndefined();
  });
});
