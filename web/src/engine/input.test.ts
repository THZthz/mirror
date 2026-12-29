import { afterEach, describe, expect, it, vi } from "vitest";
import { InputCaptureController, type InputCaptureOptions } from "./input";
import { resolveModifierMode } from "./keymap";
import { defaultKeyboard, mac, type ShortcutTarget } from "./shortcuts";
import type { ClientInputEvent } from "./protocol";

function makeTarget() {
  const listeners = new Map<string, Set<EventListener>>();
  return {
    addEventListener: vi.fn((type: string, fn: EventListener, _capture?: boolean) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    }),
    removeEventListener: vi.fn((type: string, fn: EventListener, _capture?: boolean) => {
      listeners.get(type)?.delete(fn);
    }),
    dispatch(type: string, fields: Record<string, unknown> = {}) {
      const event = {
        preventDefault: vi.fn(),
        stopImmediatePropagation: vi.fn(),
        ...fields,
      };
      for (const fn of listeners.get(type) ?? []) {
        fn(event as unknown as Event);
        if (event.stopImmediatePropagation.mock.calls.length) break;
      }
      return event;
    },
    focus: vi.fn(),
    setPointerCapture: vi.fn(),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
  };
}

const noModifiers = { ctrlKey: false, altKey: false, metaKey: false, shiftKey: false };
const ctrl = { ctrlKey: true };
const meta = { metaKey: true };
const windowsCommands = [
  ["win_ctrl_to_cmd", "ControlRight", ctrl],
  ["win_alt_to_cmd", "AltRight", { altKey: true }],
] as const;
const pointer = { ...noModifiers, button: 0, pointerId: 1, clientX: 25, clientY: 50 };
const wheel = { ...noModifiers, deltaMode: 1, deltaX: 1, deltaY: -2 };
const press = (code: string) => ({ type: "key", code, pressed: true });
const release = (code: string) => ({ type: "key", code, pressed: false });
const text = (value: string) => ({ type: "unicode_text", text: value });
const reset = { type: "release_all_modifiers" };
const click = (pressed: boolean, button = 0) => ({ type: "mouse_button", button, pressed, x: 0.25, y: 0.5 });
const move = { type: "mouse_move", x: 0.25, y: 0.5 };
const scroll = { type: "mouse_wheel", dx: 16, dy: -32 };

function capture(options: Partial<InputCaptureOptions> = {}, raw?: "window" | "canvas") {
  const win = makeTarget();
  const doc = { ...makeTarget(), hidden: false, body: { tabIndex: 0 }, documentElement: { tabIndex: 0 } };
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  const canvas = { ...makeTarget(), tabIndex: 0 };
  if (raw) Object.assign(raw === "window" ? win : canvas, { onpointerrawupdate: null });
  const events: ClientInputEvent[] = [];
  const controller = new InputCaptureController({
    canvas: canvas as unknown as HTMLCanvasElement,
    onEvent: (event) => events.push(event),
    isPaused: () => false,
    ...options,
  });
  controller.attach();

  const key = (type: string, code: string, fields: Record<string, unknown> = {}) =>
    win.dispatch(type, { code, key: code, repeat: false, target: canvas, ...noModifiers, ...fields });
  const down = (code: string, fields?: Record<string, unknown>) => key("keydown", code, fields);
  const up = (code: string, fields?: Record<string, unknown>) => key("keyup", code, fields);
  return { win, doc, canvas, controller, events, down, up };
}

function expectOwnership(event: ReturnType<ReturnType<typeof makeTarget>["dispatch"]>, owned: boolean) {
  expect(event.preventDefault).toHaveBeenCalledTimes(owned ? 1 : 0);
  expect(event.stopImmediatePropagation).toHaveBeenCalledTimes(owned ? 1 : 0);
}

function deferredPaste() {
  let resolve!: (ready: boolean) => void;
  const promise = new Promise<boolean>((done) => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("InputCaptureController keyboard ownership", () => {
  it("focuses the current canvas without scrolling on attach, pointer down and rebind", () => {
    const { canvas, controller } = capture();
    expect(canvas.focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    canvas.focus.mockClear();
    canvas.dispatch("pointerdown", pointer);
    expect(canvas.focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    const next = makeTarget();
    controller.rebindCanvas(next as unknown as HTMLCanvasElement);
    expect(next.focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    controller.detach();
    controller.focusInputTarget();
    expect(next.focus).toHaveBeenCalledOnce();
  });

  it("forwards physical keys for the Mac input source regardless of the browser's text", () => {
    const { win, canvas, down, up, events } = capture();
    const keys = [
      ["CapsLock", { key: "CapsLock" }],
      ["KeyN", { key: "Process", keyCode: 229, isComposing: true }],
      ["Quote", { key: "Dead" }],
      ["Comma", { key: "，" }],
      ["Digit6", { key: "……" }],
    ] as const;
    win.dispatch("compositionstart", { target: canvas });
    for (const [code, fields] of keys) {
      expectOwnership(down(code, fields), true);
      expectOwnership(up(code, fields), true);
    }
    win.dispatch("compositionend", { data: "你好", target: canvas });
    canvas.dispatch("input", { data: "你好" });
    expect(events).toEqual(keys.flatMap(([code]) => [press(code), release(code)]));
  });

  it("ignores events without a usable physical key code", () => {
    const { down, up, events } = capture();
    for (const code of ["", "Unidentified"]) {
      expectOwnership(down(code, { key: "Process" }), false);
      expectOwnership(up(code), false);
    }
    expect(events).toEqual([]);
  });

  it.each([
    ["auto", "ControlLeft", ctrl, "MetaLeft"],
    ["auto", "MetaLeft", meta, "ControlLeft"],
    ["win_ctrl_to_cmd", "ControlRight", ctrl, "MetaRight"],
    ["win_left_ctrl_to_cmd", "ControlLeft", ctrl, "MetaLeft"],
    ["win_left_ctrl_to_cmd", "ControlRight", ctrl, "ControlRight"],
    ["win_alt_to_cmd", "ControlLeft", ctrl, "ControlLeft"],
    ["win_alt_to_cmd", "AltLeft", { altKey: true }, "MetaLeft"],
    ["passthrough", "ControlLeft", ctrl, "ControlLeft"],
  ] as const)("maps Windows %s %s+Space through the selected preset", (mode, physical, flags, remote) => {
    const { down, up, events } = capture({ getModifierMode: () => resolveModifierMode(mode, "Windows") });
    expectOwnership(down(physical, flags), true);
    expectOwnership(down("Space", flags), true);
    expectOwnership(up("Space", flags), true);
    expectOwnership(up(physical), true);
    expect(events).toEqual([press(remote), press("Space"), release("Space"), release(remote)]);
  });

  it("reserves Ctrl+Alt+Shift+K for the local keyboard menu during remote input", () => {
    let paused = false;
    const onToggleKeyboardMenu = vi.fn(() => { paused = true; });
    const { down, up, events } = capture({ isPaused: () => paused, onToggleKeyboardMenu });
    const flags = { ...ctrl, altKey: true, shiftKey: true };
    down("ControlRight", ctrl);
    down("AltLeft", { ...ctrl, altKey: true });
    down("ShiftLeft", flags);
    expectOwnership(down("KeyK", { ...flags, repeat: true }), true);
    expect(onToggleKeyboardMenu).not.toHaveBeenCalled();
    expectOwnership(down("KeyK", flags), true);
    expect(events).toEqual([press("ControlRight"), press("AltLeft"), press("ShiftLeft"), reset]);
    expectOwnership(down("KeyK", flags), false);
    up("KeyK", flags);
    up("ShiftLeft");
    up("AltLeft");
    up("ControlRight");
    paused = false;
    expect(onToggleKeyboardMenu).toHaveBeenCalledTimes(1);
    down("KeyK");
    up("KeyK");
    expect(events.slice(4)).toEqual([press("KeyK"), release("KeyK")]);
  });

  it("forwards Ctrl+Alt+Shift+K when no menu shortcut is configured", () => {
    const { down, up, events } = capture();
    const flags = { ...ctrl, altKey: true, shiftKey: true };
    down("KeyK", flags);
    up("KeyK", flags);
    expect(events).toEqual([
      press("ControlLeft"), press("AltLeft"), press("ShiftLeft"), press("KeyK"), release("KeyK"),
    ]);
  });

  it("consumes both phases of a remote keystroke at window capture and removes both listeners", () => {
    const { win, doc, canvas, controller, down, up, events } = capture();
    controller.attach();
    const localHandler = vi.fn();
    for (const type of ["keydown", "keyup"]) {
      expect(win.addEventListener).toHaveBeenCalledWith(type, expect.any(Function), true);
      win.addEventListener(type, localHandler);
    }

    for (const target of [canvas, doc.body, doc.documentElement]) {
      expectOwnership(down("Enter", { target }), true);
      expectOwnership(up("Enter", { target }), true);
    }
    expect(localHandler).not.toHaveBeenCalled();
    expect(events).toEqual(Array(3).fill([press("Enter"), release("Enter")]).flat());
    controller.detach();
    for (const type of ["keydown", "keyup"]) {
      expect(win.removeEventListener).toHaveBeenCalledWith(type, expect.any(Function), true);
    }
    expectOwnership(down("KeyX"), false);
    expectOwnership(up("KeyX"), false);
    expect(localHandler).toHaveBeenCalledTimes(2);
  });

  it("leaves focused controls, cancelled keydowns and their unmatched keyups with the browser", () => {
    const { down, up, events } = capture();
    for (const target of [
      { tagName: "BUTTON" }, { tagName: "INPUT" }, { tagName: "TEXTAREA" },
      { tagName: "SELECT" }, { isContentEditable: true }, { tabIndex: 0 },
      { closest: () => ({ role: "menuitem" }) },
    ]) {
      expectOwnership(down("Space", { target, ...ctrl }), false);
      expectOwnership(up("Space"), false);
    }
    expectOwnership(down("KeyQ", { defaultPrevented: true, ...ctrl }), false);
    expectOwnership(up("KeyQ", ctrl), false);
    expect(events).toEqual([]);
  });

  it("releases an owned key over a local control exactly once with its original mapping", () => {
    let remap = true;
    const { down, up, events } = capture({
      getModifierMode: () => remap ? "win_ctrl_to_cmd" : "passthrough",
    });
    down("ControlRight");
    down("KeyA", ctrl);
    remap = false;
    const target = { tagName: "BUTTON" };
    expectOwnership(up("KeyA", { target }), true);
    expectOwnership(up("ControlRight", { target }), true);
    expectOwnership(up("ControlRight"), false);
    expect(events).toEqual([
      press("MetaRight"), press("KeyA"), release("KeyA"), release("MetaRight"),
    ]);
  });

  it("leaves a fresh HUD Space press and release local after recovering a missing Meta+Space release", () => {
    const { down, up, events } = capture();
    down("MetaLeft", meta);
    down("Space", meta);
    up("MetaLeft");
    const target = { tagName: "BUTTON" };
    expectOwnership(down("Space", { target }), false);
    expectOwnership(up("Space", { target }), false);
    expect(events).toEqual([
      press("MetaLeft"), press("Space"), release("Space"), release("MetaLeft"),
    ]);
  });

  it.each(["Escape", "Enter", "Space"])("keeps %s dismissal, repeats and release local across Settings close", (code) => {
    let paused = false;
    const sync = vi.fn();
    const { down, up, controller, events, win, canvas } = capture({
      isPaused: () => paused, onFocusSyncClipboard: sync,
    });
    down("ShiftLeft");
    canvas.dispatch("pointerdown", { ...pointer, shiftKey: true });
    controller.releaseAll();
    paused = true;
    canvas.focus.mockClear();
    expectOwnership(down(code), false);
    expectOwnership(up("ShiftLeft"), false);
    controller.focusInputTarget();
    win.dispatch("focus");
    canvas.dispatch("pointerdown", pointer);
    canvas.dispatch("wheel", wheel);
    expect(canvas.focus).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    paused = false;
    controller.focusInputTarget();
    expect(canvas.focus).toHaveBeenCalledTimes(1);
    expectOwnership(down(code, { repeat: true }), true);
    expectOwnership(up(code), false);
    canvas.dispatch("pointerup", pointer);
    down("KeyT");
    up("KeyT");
    expect(events).toEqual([press("ShiftLeft"), click(true), reset, press("KeyT"), release("KeyT")]);
  });
});

describe("InputCaptureController FIFO paste ordering", () => {
  it("serializes Ctrl+V, repeats, released Ctrl, pointer, wheel and subsequent keys across the barrier", async () => {
    const paste = deferredPaste();
    const onBeforePaste = vi.fn(() => paste.promise);
    const { canvas, down, up, events } = capture({
      getModifierMode: () => "win_ctrl_to_cmd", onBeforePaste,
    });
    down("ControlLeft");
    expectOwnership(down("KeyV", ctrl), true);
    expectOwnership(down("KeyV", { ...ctrl, repeat: true }), true);
    expectOwnership(up("KeyV", ctrl), true);
    up("ControlLeft");
    down("KeyW");
    up("KeyW");
    canvas.dispatch("pointerdown", pointer);
    canvas.dispatch("pointermove", { ...pointer, buttons: 1 });
    canvas.dispatch("pointerup", pointer);
    canvas.dispatch("wheel", wheel);
    down("Comma", { key: "，" });
    up("Comma");
    down("KeyQ");
    up("KeyQ");
    expect(onBeforePaste).toHaveBeenCalledTimes(1);
    expect(events).toEqual([press("MetaLeft")]);

    paste.resolve(true);
    await paste.promise;
    expect(events).toEqual([
      press("MetaLeft"), press("KeyV"), press("KeyV"), release("KeyV"), release("MetaLeft"),
      press("KeyW"), release("KeyW"),
      click(true), move, click(false), scroll,
      press("Comma"), release("Comma"), press("KeyQ"), release("KeyQ"),
    ]);
  });

  it("preserves both sides of every modifier until its queued release", async () => {
    const paste = deferredPaste();
    const { down, up, events } = capture({ onBeforePaste: () => paste.promise });
    const codes = [
      "MetaLeft", "MetaRight", "ShiftRight", "ShiftLeft",
      "AltLeft", "AltRight", "ControlRight", "ControlLeft",
    ];
    const all = { ...ctrl, ...meta, altKey: true, shiftKey: true };
    for (const code of codes) down(code, all);
    down("KeyV", all);
    up("AltLeft", all);
    up("KeyV", all);
    for (const code of codes.filter((code) => code !== "AltLeft")) up(code);
    expect(events).toEqual(codes.map(press));
    paste.resolve(true);
    await paste.promise;
    expect(events).toEqual([
      ...codes.map(press), press("KeyV"), release("AltLeft"), release("KeyV"),
      ...codes.filter((code) => code !== "AltLeft").map(release),
    ]);
  });

  it("starts successive clipboard reads only when each paste reaches the front", async () => {
    const first = deferredPaste();
    const second = deferredPaste();
    const onBeforePaste = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { down, up, events } = capture({ onBeforePaste });
    down("MetaLeft");
    down("KeyV", meta);
    up("KeyV", meta);
    down("ShiftRight");
    down("KeyV", { ...meta, shiftKey: true });
    up("KeyV", { ...meta, shiftKey: true });
    up("MetaLeft");
    up("ShiftRight");
    expect(onBeforePaste).toHaveBeenCalledTimes(1);
    expect(events).toEqual([press("MetaLeft")]);

    first.resolve(true);
    await first.promise;
    expect(onBeforePaste).toHaveBeenCalledTimes(2);
    const prefix = [press("MetaLeft"), press("KeyV"), release("KeyV"), press("ShiftRight")];
    expect(events).toEqual(prefix);
    second.resolve(true);
    await second.promise;
    expect(events).toEqual([
      ...prefix, press("KeyV"), release("KeyV"), release("MetaLeft"), release("ShiftRight"),
    ]);
  });

  it("balances a missing V release before a second non-repeat paste", async () => {
    const onBeforePaste = vi.fn(async () => true);
    const { down, up, events } = capture({ onBeforePaste });
    down("OSRight");
    down("KeyV", meta);
    down("KeyV", meta);
    up("OSRight");
    await Promise.resolve();
    await Promise.resolve();
    up("KeyV");
    expect(onBeforePaste).toHaveBeenCalledTimes(2);
    expect(events).toEqual([
      press("MetaRight"), press("KeyV"), release("KeyV"), press("KeyV"), release("KeyV"),
      release("MetaRight"),
    ]);
  });

  it.each(windowsCommands)("recovers a missing V release before Command up in %s", async (mode, code, flags) => {
    const paste = deferredPaste();
    const { down, up, events } = capture({
      getModifierMode: () => mode, onBeforePaste: () => paste.promise,
    });
    down(code, flags);
    down("KeyV", flags);
    up(code);
    down("KeyW");
    up("KeyW");
    expect(events).toEqual([press("MetaRight")]);
    paste.resolve(true);
    await paste.promise;
    expect(events).toEqual([
      press("MetaRight"), press("KeyV"), release("KeyV"), release("MetaRight"),
      press("KeyW"), release("KeyW"),
    ]);
    expectOwnership(up("KeyV"), true);
    expect(events).toHaveLength(6);
  });

  it.each([
    ["passthrough", "MetaRight", meta],
    ...windowsCommands,
  ] as const)("keeps a real V release in FIFO order after Command up in %s", async (mode, code, flags) => {
    const paste = deferredPaste();
    const { down, up, events } = capture({
      getModifierMode: () => mode, onBeforePaste: () => paste.promise,
    });
    down(code, flags);
    down("KeyV", flags);
    up(code);
    down("KeyQ");
    up("KeyV");
    up("KeyQ");
    paste.resolve(true);
    await paste.promise;
    expect(events).toEqual([
      press("MetaRight"), press("KeyV"), release("MetaRight"), press("KeyQ"),
      release("KeyV"), release("KeyQ"),
    ]);
  });

  it.each(["false", "throw"])("drops a failed paste (%s) and its repeats without dropping the next shortcut", async (failure) => {
    const onBeforePaste = vi.fn()
      .mockImplementationOnce(async () => {
        if (failure === "throw") throw new Error("denied");
        return false;
      })
      .mockResolvedValueOnce(true);
    const { down, up, events } = capture({ onBeforePaste });
    down("ControlLeft");
    down("MetaRight");
    down("KeyV", { ...meta, ...ctrl });
    down("KeyV", { ...meta, ...ctrl, repeat: true });
    up("KeyV", { ...meta, ...ctrl });
    up("ControlLeft");
    down("KeyV", meta);
    up("KeyV", meta);
    up("MetaRight");
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual([
      press("ControlLeft"), press("MetaRight"), release("ControlLeft"),
      press("KeyV"), release("KeyV"), release("MetaRight"),
    ]);
  });

  it.each(["release", "blur", "hidden", "detach", "pause"])("discards all queued work on %s", async (reason) => {
    const paste = deferredPaste();
    const onBeforePaste = vi.fn(() => paste.promise);
    let paused = false;
    const { win, doc, controller, canvas, down, up, events } = capture({
      onBeforePaste, isPaused: () => paused,
    });
    down("MetaLeft");
    down("KeyV", meta);
    up("KeyV", meta);
    down("KeyV", meta);
    up("MetaLeft");
    down("KeyW");
    canvas.dispatch("pointerdown", pointer);
    canvas.dispatch("wheel", wheel);
    if (reason === "release") controller.releaseAll();
    if (reason === "blur") win.dispatch("blur");
    if (reason === "hidden") {
      doc.hidden = true;
      doc.dispatch("visibilitychange");
      doc.hidden = false;
    }
    if (reason === "detach") {
      controller.detach();
      controller.attach();
    }
    if (reason === "pause") paused = true;
    paste.resolve(true);
    await paste.promise;
    paused = false;
    up("KeyW");
    up("KeyV");
    canvas.dispatch("pointerup", pointer);
    down("KeyQ");
    up("KeyQ");
    expect(onBeforePaste).toHaveBeenCalledTimes(1);
    expect(events).toEqual([press("MetaLeft"), reset, press("KeyQ"), release("KeyQ")]);
  });

  it("ignores a stale completion while a new generation has its own pending paste", async () => {
    const first = deferredPaste();
    const next = deferredPaste();
    const { down, up, events, controller } = capture({
      onBeforePaste: vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise),
    });
    down("MetaRight");
    down("KeyV", meta);
    controller.releaseAll();
    down("MetaLeft");
    down("KeyV", meta);
    first.resolve(true);
    await first.promise;
    up("KeyV", meta);
    up("MetaLeft");
    expect(events).toEqual([press("MetaRight"), reset, press("MetaLeft")]);
    next.resolve(true);
    await next.promise;
    expect(events).toEqual([
      press("MetaRight"), reset, press("MetaLeft"), press("KeyV"), release("KeyV"), release("MetaLeft"),
    ]);
  });

  it("reconciles a missing Command down and stale release in the physical state during a paste", async () => {
    const paste = deferredPaste();
    const { down, up, events } = capture({
      getModifierMode: () => "win_alt_to_cmd", onBeforePaste: () => paste.promise,
    });
    down("KeyV", { altKey: true });
    up("KeyV", { altKey: true });
    down("KeyW");
    up("KeyW");
    up("AltLeft");
    expect(events).toEqual([press("MetaLeft")]);
    paste.resolve(true);
    await paste.promise;
    expect(events).toEqual([
      press("MetaLeft"), press("KeyV"), release("KeyV"), release("MetaLeft"),
      press("KeyW"), release("KeyW"),
    ]);
  });
});

describe("InputCaptureController modifier recovery", () => {
  it.each(["pause", "fullscreen exit"])("preserves Right Ctrl+V without clipboard sync across %s", (reason) => {
    let paused = false;
    const onBeforePaste = vi.fn();
    const { down, up, controller, events } = capture({
      isPaused: () => paused, getModifierMode: () => "win_left_ctrl_to_cmd", onBeforePaste,
    });
    down("ControlRight", ctrl);
    paused = reason === "pause";
    controller.releaseAll();
    if (paused) {
      expectOwnership(down("Escape", ctrl), false);
      expectOwnership(up("Escape", ctrl), false);
    }
    paused = false;
    down("KeyV", ctrl);
    up("KeyV", ctrl);
    up("ControlRight");
    expect(onBeforePaste).not.toHaveBeenCalled();
    expect(events).toEqual([
      press("ControlRight"), reset, press("ControlRight"), press("KeyV"), release("KeyV"), release("ControlRight"),
    ]);
  });

  it("tracks modifier presses and releases on local controls while paused", () => {
    let paused = false;
    const { down, up, controller, events } = capture({ isPaused: () => paused });
    down("ControlLeft", ctrl);
    paused = true;
    controller.releaseAll();
    const target = { tagName: "BUTTON" };
    const flags = { ...ctrl, ...meta, shiftKey: true, altKey: true };
    const codes = ["ControlRight", "AltRight", "MetaRight", "ShiftRight"];
    for (const code of codes) expectOwnership(down(code, { target, ...flags }), false);
    expectOwnership(up("ControlLeft", { target, ...flags }), false);
    paused = false;
    down("KeyX", flags);
    up("KeyX", flags);
    for (const code of codes) up(code);
    expect(events).toEqual([
      press("ControlLeft"), reset, ...codes.map(press), press("KeyX"), release("KeyX"), ...codes.map(release),
    ]);
  });

  it.each(["blur", "hidden", "detach"])("forgets modifier sides on %s", (reason) => {
    const { down, up, win, doc, controller, events } = capture();
    down("ControlRight", ctrl);
    if (reason === "blur") win.dispatch("blur");
    if (reason === "hidden") {
      doc.hidden = true;
      doc.dispatch("visibilitychange");
      doc.hidden = false;
    }
    if (reason === "detach") {
      controller.detach();
      controller.attach();
    }
    down("KeyC", ctrl);
    up("KeyC", ctrl);
    up("ControlRight");
    expect(events).toEqual([
      press("ControlRight"), reset, press("ControlLeft"), press("KeyC"), release("KeyC"), release("ControlLeft"),
    ]);
  });

  it("recovers a missing Command keyup while right Ctrl keeps its terminal mapping", () => {
    const onBeforePaste = vi.fn();
    const { down, up, events } = capture({
      getModifierMode: () => "win_left_ctrl_to_cmd", onBeforePaste,
    });
    down("ControlRight", ctrl);
    down("ControlLeft", ctrl);
    down("Space", ctrl);
    up("ControlLeft", ctrl);
    expectOwnership(up("Space", ctrl), true);
    down("KeyV", ctrl);
    up("KeyV", ctrl);
    down("KeyC", ctrl);
    up("KeyC", ctrl);
    down("KeyX"); // ctrlKey cleared without a ControlRight keyup.
    up("KeyX");
    expectOwnership(up("ControlRight"), true);
    expect(onBeforePaste).not.toHaveBeenCalled();
    expect(events).toEqual([
      press("ControlRight"), press("MetaLeft"), press("Space"), release("Space"), release("MetaLeft"),
      press("KeyV"), release("KeyV"), press("KeyC"), release("KeyC"), release("ControlRight"),
      press("KeyX"), release("KeyX"),
    ]);
  });

  it("balances an inferred left Command and a missing V up across the paste queue", async () => {
    const paste = deferredPaste();
    const { down, up, events } = capture({
      getModifierMode: () => "win_left_ctrl_to_cmd", onBeforePaste: () => paste.promise,
    });
    down("KeyV", ctrl);
    up("ControlRight");
    down("ControlRight", ctrl);
    down("KeyD", ctrl);
    up("KeyD", ctrl);
    up("ControlRight");
    expect(events).toEqual([press("MetaLeft")]);
    paste.resolve(true);
    await paste.promise;
    expect(events).toEqual([
      press("MetaLeft"), press("KeyV"), release("KeyV"), release("MetaLeft"),
      press("ControlRight"), press("KeyD"), release("KeyD"), release("ControlRight"),
    ]);
  });

  it.each(["ControlRight", "OSRight"])("keeps shared Control down when %s is released first", (first) => {
    const { down, up, events } = capture({ getModifierMode: () => "win_left_ctrl_to_cmd" });
    const remaining = first === "ControlRight" ? "OSRight" : "ControlRight";
    const flags = remaining === "ControlRight" ? ctrl : meta;
    down(first);
    down(remaining, { ...ctrl, ...meta });
    up(first, flags);
    down("ArrowLeft", flags);
    up("ArrowLeft", flags);
    up(remaining);
    expect(events).toEqual([
      press("ControlRight"), press("ArrowLeft"), release("ArrowLeft"), release("ControlRight"),
    ]);
  });

  it.each(["win_ctrl_to_cmd", "win_left_ctrl_to_cmd", "passthrough"] as const)("never infers Ctrl from a trackpad pinch in %s", (mode) => {
    const { canvas, down, up, events } = capture({ getModifierMode: () => mode });
    canvas.dispatch("wheel", { ...wheel, ...ctrl });
    canvas.dispatch("pointermove", { ...pointer, buttons: 0 });
    expect(events).toEqual([scroll, move]);

    const mapped = mode === "win_ctrl_to_cmd" ? "MetaRight" : "ControlRight";
    down("ControlRight", ctrl);
    canvas.dispatch("wheel", { ...wheel, ...ctrl });
    canvas.dispatch("wheel", wheel);
    up("ControlRight");
    expect(events).toEqual([scroll, move, press(mapped), scroll, release(mapped), scroll]);
  });

  it("releases an inferred left Ctrl when the last observed right Ctrl goes up", () => {
    const { down, up, events } = capture({ getModifierMode: () => "win_ctrl_to_cmd" });
    down("KeyC", ctrl);
    up("KeyC", ctrl);
    down("ControlRight", ctrl);
    up("ControlRight", { ctrlKey: false });
    expect(events).toEqual([
      press("MetaLeft"), press("KeyC"), release("KeyC"), press("MetaRight"),
      release("MetaRight"), release("MetaLeft"),
    ]);
  });

  it("preserves both observed Ctrl sides even when the left press was initially inferred", () => {
    const { down, up, events } = capture();
    down("KeyC", ctrl);
    up("KeyC", ctrl);
    down("ControlLeft", ctrl);
    down("ControlRight", ctrl);
    up("ControlRight");
    expect(events).toEqual([
      press("ControlLeft"), press("KeyC"), release("KeyC"), press("ControlRight"), release("ControlRight"),
    ]);
    expectOwnership(up("ControlLeft"), true);
    expect(events.at(-1)).toEqual(release("ControlLeft"));
  });

  it("waits for both physical Meta and remapped Command to be released before recovering a key", () => {
    const { down, up, events } = capture({ getModifierMode: () => "win_ctrl_to_cmd" });
    down("MetaLeft", meta);
    down("ControlRight", { ...ctrl, ...meta });
    down("KeyC", { ...ctrl, ...meta });
    up("MetaLeft", ctrl);
    up("ControlRight");
    expect(events).toEqual([
      press("ControlLeft"), press("MetaRight"), press("KeyC"),
      release("ControlLeft"), release("KeyC"), release("MetaRight"),
    ]);
  });

  it("restores held modifiers after blur and releases inferred left keys on right keyup", () => {
    const sync = vi.fn();
    const { down, up, win, events, canvas } = capture({
      getModifierMode: () => "win_ctrl_to_cmd", onFocusSyncClipboard: sync,
    });
    down("ShiftRight");
    win.dispatch("blur");
    win.dispatch("focus");
    expect(canvas.focus).toHaveBeenCalledTimes(2);
    expect(sync).toHaveBeenCalledTimes(1);
    const held = { ...ctrl, ...meta, shiftKey: true, altKey: true };
    down("KeyX", held);
    up("KeyX", held);
    up("ControlRight");
    up("AltRight");
    up("OSRight");
    up("ShiftRight");
    expect(events).toEqual([
      press("ShiftRight"), reset,
      press("MetaLeft"), press("AltLeft"), press("ControlLeft"), press("ShiftLeft"),
      press("KeyX"), release("KeyX"),
      release("MetaLeft"), release("AltLeft"), release("ControlLeft"), release("ShiftLeft"),
    ]);
  });

  it("uses the recorded physical sides and removes stale groups before an unmodified key", () => {
    const { down, up, events } = capture({ getModifierMode: () => "win_ctrl_to_cmd" });
    down("ControlRight");
    down("ControlLeft");
    down("AltRight");
    down("OSRight");
    down("ShiftRight");
    const all = { ...ctrl, ...meta, altKey: true, shiftKey: true };
    down("KeyC", all);
    up("KeyC", all);
    down("KeyQ");
    up("ShiftRight");
    up("AltRight");
    up("ControlRight");
    up("ControlLeft");
    up("OSRight");
    up("KeyQ");
    expect(events).toEqual([
      press("MetaRight"), press("MetaLeft"), press("AltRight"), press("ControlRight"),
      press("ShiftRight"), press("KeyC"), release("KeyC"),
      release("MetaLeft"), release("MetaRight"), release("AltRight"), release("ControlRight"),
      release("ShiftRight"), press("KeyQ"), release("KeyQ"),
    ]);
  });

  it("reconciles stale and missing modifiers before a matching ordinary keyup", () => {
    const { down, up, events } = capture();
    down("KeyD", { shiftKey: true });
    up("KeyD", { altKey: true });
    up("AltLeft");
    up("ShiftLeft");
    expect(events).toEqual([
      press("ShiftLeft"), press("KeyD"), release("ShiftLeft"),
      press("AltLeft"), release("KeyD"), release("AltLeft"),
    ]);
  });

  it("repairs physical state before both pointer buttons and wheel events", () => {
    const { down, up, canvas, events } = capture({ getModifierMode: () => "win_alt_to_cmd" });
    down("ShiftRight");
    canvas.dispatch("pointerdown", { ...pointer, altKey: true });
    canvas.dispatch("pointerup", { ...pointer, ...ctrl });
    canvas.dispatch("wheel", { ...wheel, ...meta, shiftKey: true });
    canvas.dispatch("wheel", wheel);
    up("ControlLeft");
    expect(events).toEqual([
      press("ShiftRight"), release("ShiftRight"), press("MetaLeft"), click(true),
      release("MetaLeft"), press("ControlLeft"), click(false),
      release("ControlLeft"), press("AltLeft"), press("ShiftLeft"), scroll,
      release("AltLeft"), release("ShiftLeft"), scroll,
    ]);
  });

  it.each(["win_ctrl_to_cmd", "win_left_ctrl_to_cmd", "win_alt_to_cmd"] as const)("protects AltGr text and pointer input under %s", (mode) => {
    const onBeforePaste = vi.fn();
    const { down, up, canvas, events } = capture({ getModifierMode: () => mode, onBeforePaste });
    const altGraph = { ...ctrl, altKey: true, getModifierState: (name: string) => name === "AltGraph" };
    down("ControlLeft", altGraph);
    down("AltRight", { ...altGraph, key: "AltGraph" });
    down("ShiftRight", { ...altGraph, shiftKey: true });
    down("KeyS", { ...altGraph, shiftKey: true, key: "ẞ" });
    up("KeyS", { ...altGraph, shiftKey: true });
    up("ShiftRight", altGraph);
    for (const [code, key] of [["KeyQ", "@"], ["KeyE", "€"], ["KeyV", "|"]]) {
      expectOwnership(down(code, { ...altGraph, key }), true);
      expectOwnership(up(code, { ...altGraph, key }), true);
    }
    canvas.dispatch("pointerdown", { ...pointer, ...altGraph });
    canvas.dispatch("pointerup", { ...pointer, ...altGraph });
    canvas.dispatch("wheel", { ...wheel, ...altGraph });
    up("AltRight", ctrl);
    up("ControlLeft");
    down("KeyA");
    up("KeyA");
    expect(onBeforePaste).not.toHaveBeenCalled();
    expect(events).toEqual([
      press("ShiftRight"), text("ẞ"), release("ShiftRight"),
      text("@"), text("€"), text("|"), click(true), click(false), scroll,
      press("KeyA"), release("KeyA"),
    ]);
  });

  it.each(["win_ctrl_to_cmd", "win_left_ctrl_to_cmd"] as const)("suppresses a delayed AltGr Ctrl prefix without tapping Command in %s", (mode) => {
    vi.useFakeTimers();
    const { down, up, events } = capture({ getModifierMode: () => mode });
    const altGraph = { ...ctrl, altKey: true, getModifierState: () => true };
    down("ControlLeft", ctrl);
    vi.advanceTimersByTime(5);
    down("AltRight", altGraph);
    vi.runAllTimers();
    down("KeyE", { ...altGraph, key: "€" });
    up("KeyE", altGraph);
    up("ControlLeft");
    up("AltRight");
    down("KeyW");
    up("KeyW");
    expect(events).toEqual([text("€"), press("KeyW"), release("KeyW")]);
  });

  it("does not mistake a synthetic AltGr prefix for Left Ctrl when Right Ctrl stays held", () => {
    const onBeforePaste = vi.fn();
    const { down, up, controller, events } = capture({
      getModifierMode: () => "win_left_ctrl_to_cmd", onBeforePaste,
    });
    down("ControlRight", ctrl);
    down("ControlLeft", ctrl);
    down("AltRight", { ...ctrl, altKey: true, key: "AltGraph" });
    up("AltRight", ctrl);
    controller.releaseAll();
    down("KeyV", ctrl);
    up("KeyV", ctrl);
    up("ControlRight");
    expect(onBeforePaste).not.toHaveBeenCalled();
    expect(events).toEqual([
      press("ControlRight"), release("ControlRight"), reset, press("ControlRight"),
      press("KeyV"), release("KeyV"), release("ControlRight"),
    ]);
  });

  it("sends real Left Ctrl taps, holds and pointer chords in order and cancels on reset", () => {
    vi.useFakeTimers();
    const { down, up, canvas, controller, events } = capture({ getModifierMode: () => "win_left_ctrl_to_cmd" });
    down("ControlLeft", ctrl);
    up("ControlLeft");
    down("ControlLeft", ctrl);
    vi.advanceTimersByTime(100);
    expect(events).toEqual([press("MetaLeft"), release("MetaLeft"), press("MetaLeft")]);
    up("ControlLeft");
    down("ControlLeft", ctrl);
    canvas.dispatch("pointerdown", { ...pointer, ...ctrl });
    canvas.dispatch("pointerup", { ...pointer, ...ctrl });
    up("ControlLeft");
    down("ControlLeft", ctrl);
    controller.releaseAll();
    vi.runAllTimers();
    expect(events.slice(3)).toEqual([
      release("MetaLeft"), press("MetaLeft"), click(true), click(false), release("MetaLeft"), reset,
    ]);
  });

  it("closes only unreleased ordinary keys on the last physical Meta release and suppresses late ups", () => {
    const { down, up, events } = capture({ getModifierMode: () => "win_ctrl_to_cmd" });
    down("KeyZ");
    down("MetaLeft");
    down("KeyA", meta);
    down("OSRight");
    down("KeyB", meta);
    down("KeyC", meta);
    up("KeyB", meta);
    up("MetaLeft", meta);
    const prefix = [
      press("KeyZ"), press("ControlLeft"), press("KeyA"), press("ControlRight"),
      press("KeyB"), press("KeyC"), release("KeyB"), release("ControlLeft"),
    ];
    expect(events).toEqual(prefix);
    up("OSRight");
    expectOwnership(up("KeyA"), true);
    down("KeyC");
    up("KeyC");
    up("KeyZ");
    expect(events).toEqual([
      ...prefix, release("KeyA"), release("KeyC"), release("ControlRight"),
      press("KeyC"), release("KeyC"), release("KeyZ"),
    ]);
  });

  it("also balances ordinary keys when the browser only reports a stale Meta flag", () => {
    const { down, up, events } = capture();
    down("OSLeft");
    down("KeyC", meta);
    down("KeyX");
    up("KeyC");
    up("OSLeft");
    up("KeyX");
    expect(events).toEqual([
      press("MetaLeft"), press("KeyC"), release("KeyC"), release("MetaLeft"),
      press("KeyX"), release("KeyX"),
    ]);
  });
});

describe("InputCaptureController high-frequency movement", () => {
  it.each(["window", "canvas", undefined] as const)("uses exactly one movement stream with support on %s", (raw) => {
    const { canvas, events, controller } = capture({}, raw);
    const active = raw ? "pointerrawupdate" : "pointermove";
    const inactive = raw ? "pointermove" : "pointerrawupdate";
    expect(canvas.addEventListener.mock.calls.map(([type]) => type)).not.toContain(inactive);
    canvas.dispatch(inactive, { ...pointer, clientX: 90 });
    canvas.dispatch(active, pointer);
    expect(events).toEqual([move]);
    controller.detach();
    canvas.dispatch(active, pointer);
    expect(events).toEqual([move, reset]);
    expect(canvas.removeEventListener).toHaveBeenCalledWith(active, expect.any(Function));
  });

  it("sends an idle leading edge immediately and only the latest position every four milliseconds", () => {
    vi.useFakeTimers();
    const { canvas, events } = capture({}, "window");
    const send = (clientX: number) => canvas.dispatch("pointerrawupdate", { ...pointer, clientX });
    send(25);
    expect(events).toEqual([move]);
    for (let x = 26; x <= 45; x++) send(x);
    vi.advanceTimersByTime(3);
    send(50);
    expect(events).toEqual([move]);
    vi.advanceTimersByTime(1);
    expect(events).toEqual([move, { ...move, x: 0.5 }]);
    send(80);
    vi.advanceTimersByTime(4);
    expect(events.at(-1)).toEqual({ ...move, x: 0.8 });
    vi.advanceTimersByTime(50);
    send(105);
    expect(events).toEqual([move, { ...move, x: 0.5 }, { ...move, x: 0.8 }, { ...move, x: 1 }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("flushes the last move synchronously ahead of down, up and wheel without a delayed duplicate", () => {
    vi.useFakeTimers();
    const { canvas, events } = capture();
    canvas.dispatch("pointermove", pointer);
    canvas.dispatch("pointermove", { ...pointer, clientX: 35 });
    canvas.dispatch("pointermove", { ...pointer, clientX: 40 });
    canvas.dispatch("pointerdown", { ...pointer, clientX: 40 });
    canvas.dispatch("pointermove", { ...pointer, clientX: 60, buttons: 1 });
    canvas.dispatch("pointerup", { ...pointer, clientX: 60 });
    canvas.dispatch("pointermove", { ...pointer, clientX: 85 });
    canvas.dispatch("wheel", wheel);
    expect(events).toEqual([
      move, { ...move, x: 0.4 }, { ...click(true), x: 0.4 },
      { ...move, x: 0.6 }, { ...click(false), x: 0.6 }, { ...move, x: 0.85 }, scroll,
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tracks position-only shifts on moves and synchronously for both button edges", () => {
    vi.useFakeTimers();
    const { canvas, events, controller } = capture();
    let left = 0;
    canvas.getBoundingClientRect = () => ({ left, top: 0, width: 100, height: 100 });
    const event = { ...pointer, clientX: 50 };
    canvas.dispatch("pointermove", event);
    left = 10;
    vi.advanceTimersByTime(4);
    canvas.dispatch("pointermove", event);
    left = 25;
    canvas.dispatch("pointerdown", event);
    left = 30;
    canvas.dispatch("pointerup", event);
    expect(events).toEqual([
      { ...move, x: 0.5 }, { ...move, x: 0.4 }, click(true), { ...click(false), x: 0.2 },
    ]);
    controller.detach();
  });

  it("caches move geometry within a burst and invalidates on layout events and canvas replacement", () => {
    vi.useFakeTimers();
    const disconnect = vi.fn();
    const observe = vi.fn();
    let notify!: () => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: () => void) { notify = cb; }
      observe = observe;
      disconnect = disconnect;
    });
    const { win, doc, canvas, controller, events } = capture();
    const measure = vi.spyOn(canvas, "getBoundingClientRect");
    expect(observe).toHaveBeenCalledWith(canvas);
    expect(win.addEventListener).toHaveBeenCalledWith("scroll", expect.any(Function), true);
    for (let i = 0; i < 100; i++) canvas.dispatch("pointermove", pointer);
    expect(measure).toHaveBeenCalledTimes(1);
    let calls = 1;
    for (const invalidate of [
      () => win.dispatch("resize"), () => win.dispatch("scroll"),
      () => doc.dispatch("fullscreenchange"), () => notify(),
    ]) {
      invalidate();
      measure.mockReturnValue({ left: 5, top: 10, width: 40, height: 50 });
      canvas.dispatch("pointermove", pointer);
      canvas.dispatch("pointerdown", pointer);
      canvas.dispatch("pointerup", pointer);
      calls += 3;
      expect(measure).toHaveBeenCalledTimes(calls);
      expect(events.at(-1)).toEqual({ ...click(false), x: 0.5, y: 0.8 });
    }
    const next = makeTarget();
    controller.rebindCanvas(next as unknown as HTMLCanvasElement);
    expect(disconnect).toHaveBeenCalledOnce();
    expect(observe).toHaveBeenLastCalledWith(next);
    next.dispatch("pointermove", pointer);
    expect(events.at(-1)).toEqual(move);
    controller.detach();
    expect(disconnect).toHaveBeenCalledTimes(2);
    expect(win.removeEventListener).toHaveBeenCalledWith("resize", expect.any(Function));
    expect(win.removeEventListener).toHaveBeenCalledWith("scroll", expect.any(Function), true);
    expect(doc.removeEventListener).toHaveBeenCalledWith("fullscreenchange", expect.any(Function));
  });

  it("holds one move under pressure and preserves keys, forced positions, buttons and wheel", () => {
    vi.useFakeTimers();
    let busy = true;
    const { canvas, events, down, up } = capture({ isMoveBackpressured: () => busy });
    for (let x = 0; x <= 25; x++) canvas.dispatch("pointermove", { ...pointer, clientX: x });
    vi.advanceTimersByTime(40);
    expect(events).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
    down("KeyA");
    up("KeyA");
    expect(events).toEqual([press("KeyA"), release("KeyA")]);
    canvas.dispatch("pointerdown", pointer);
    canvas.dispatch("pointermove", { ...pointer, buttons: 1 });
    canvas.dispatch("pointerup", pointer);
    canvas.dispatch("pointermove", pointer);
    canvas.dispatch("wheel", wheel);
    expect(events.slice(2)).toEqual([move, click(true), move, click(false), move, scroll]);
    canvas.dispatch("pointermove", pointer);
    vi.advanceTimersByTime(10);
    canvas.dispatch("pointermove", { ...pointer, clientX: 90 });
    busy = false;
    vi.advanceTimersByTime(20);
    expect(events.slice(8)).toEqual([{ ...move, x: 0.9 }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps only the latest adjacent move while a paste holds the FIFO", async () => {
    vi.useFakeTimers();
    const paste = deferredPaste();
    const { canvas, events, down } = capture({ onBeforePaste: () => paste.promise });
    down("MetaLeft", meta);
    down("KeyV", meta);
    for (let x = 1; x <= 25; x++) {
      canvas.dispatch("pointermove", { ...pointer, ...meta, clientX: x });
      vi.advanceTimersByTime(5);
    }
    canvas.dispatch("pointerdown", { ...pointer, ...meta });
    expect(events).toEqual([press("MetaLeft")]);
    paste.resolve(true);
    await paste.promise;
    expect(events).toEqual([press("MetaLeft"), press("KeyV"), move, click(true)]);
  });

  it.each(["blur", "detach", "rebind", "pause"])("discards a pending move on %s", (reason) => {
    vi.useFakeTimers();
    let paused = false;
    const { canvas, controller, events, win } = capture({ isPaused: () => paused });
    canvas.dispatch("pointermove", pointer);
    canvas.dispatch("pointermove", { ...pointer, clientX: 90 });
    if (reason === "blur") win.dispatch("blur");
    if (reason === "detach") controller.detach();
    if (reason === "rebind") controller.rebindCanvas(makeTarget() as unknown as HTMLCanvasElement);
    if (reason === "pause") paused = true;
    vi.advanceTimersByTime(20);
    expect(events.filter((e) => e.type === "mouse_move")).toEqual([move]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("InputCaptureController pointer lifecycle", () => {
  it("switches from a left drag to a right drag through chorded pointer moves", () => {
    const { canvas, events } = capture();
    canvas.dispatch("pointerdown", { ...pointer, buttons: 1 });
    canvas.dispatch("pointermove", { ...pointer, button: 2, buttons: 3 });
    canvas.dispatch("pointermove", { ...pointer, button: -1, buttons: 3 });
    canvas.dispatch("pointermove", { ...pointer, button: 0, buttons: 2 });
    canvas.dispatch("pointerup", { ...pointer, button: 2, buttons: 0 });
    expect(events).toEqual([
      click(true), click(true, 2), move, move, click(false), move, click(false, 2),
    ]);
  });

  it.each(["pointercancel", "lostpointercapture", "rebind"])("releases every chorded button once on %s", (reason) => {
    const { canvas, controller, events } = capture();
    canvas.dispatch("pointerdown", { ...pointer, buttons: 1 });
    canvas.dispatch("pointermove", { ...pointer, buttons: 5, button: 1 });
    if (reason === "rebind") controller.rebindCanvas(makeTarget() as unknown as HTMLCanvasElement);
    else canvas.dispatch(reason, pointer);
    canvas.dispatch("lostpointercapture", pointer);
    canvas.dispatch("pointerup", pointer);
    expect(events).toEqual([click(true), click(true, 1), move, click(false), click(false, 1)]);
  });

  it.each(["pointercancel", "lostpointercapture"])("balances an active drag exactly once on %s", (cancel) => {
    const { canvas, events } = capture();
    canvas.dispatch("pointerdown", { ...pointer, clientX: 320.4, clientY: 240.6, button: 2 });
    canvas.dispatch("pointermove", { ...pointer, buttons: 2 });
    canvas.dispatch(cancel, { pointerId: 1 });
    canvas.dispatch("lostpointercapture", { pointerId: 1 });
    canvas.dispatch("pointerup", pointer);
    expect(events).toEqual([
      { type: "mouse_button", button: 2, pressed: true, x: 1, y: 1 },
      move, click(false, 2),
    ]);
  });

  it("releases buttons on rebind, removes old listeners and keeps keyboard and new canvas active", () => {
    const { canvas, down, up, controller, events } = capture();
    const next = {
      ...makeTarget(),
      tabIndex: 0,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 100 }),
    };
    canvas.dispatch("pointerdown", pointer);
    canvas.dispatch("pointerdown", { ...pointer, pointerId: 2, button: 1 });
    controller.rebindCanvas(next as unknown as HTMLCanvasElement);
    canvas.dispatch("pointermove", pointer);
    canvas.dispatch("pointerdown", pointer);
    next.dispatch("pointerdown", { ...pointer, clientX: 50 });
    canvas.dispatch("pointercancel", pointer);
    next.dispatch("lostpointercapture", pointer);
    expectOwnership(down("KeyA", { target: canvas }), false);
    expectOwnership(down("KeyA", { target: next }), true);
    expectOwnership(up("KeyA", { target: next }), true);
    expect(events).toEqual([
      click(true), click(true, 1), click(false), click(false, 1),
      click(true), click(false), press("KeyA"), release("KeyA"),
    ]);
  });
});

describe("profile shortcut delivery", () => {
  function mapped(target: ShortcutTarget, options: Partial<InputCaptureOptions> = {}) {
    const keyboard = defaultKeyboard("Win32");
    keyboard.profiles.everyday.rules.push({
      source: { key: "KeyJ", modifiers: ["ControlLeft"] }, target, enabled: true,
    });
    return capture({ getKeyboard: () => keyboard, ...options });
  }

  it("reconciles a previously sent Command, repeats the target and restores Command for the next key", () => {
    vi.useFakeTimers();
    const { down, up, events } = mapped(mac("ArrowLeft", "AltLeft"));
    down("ControlLeft", ctrl);
    vi.advanceTimersByTime(50);
    down("KeyJ", ctrl);
    down("KeyJ", { ...ctrl, repeat: true });
    up("KeyJ", ctrl);
    down("KeyC", ctrl);
    up("KeyC", ctrl);
    up("ControlLeft");
    expect(events).toEqual([
      press("MetaLeft"), release("MetaLeft"), press("AltLeft"), press("ArrowLeft"), press("ArrowLeft"),
      release("ArrowLeft"), release("AltLeft"), press("MetaLeft"), press("KeyC"), release("KeyC"), release("MetaLeft"),
    ]);
  });

  it("closes the mapped chord on early modifier release and suppresses a late source up", () => {
    const { down, up, events } = mapped(mac("KeyZ", "ShiftLeft", "MetaLeft"));
    down("ControlLeft", ctrl);
    down("KeyJ", ctrl);
    up("ControlLeft");
    expectOwnership(up("KeyJ"), true);
    expect(events).toEqual([
      press("MetaLeft"), press("ShiftLeft"), press("KeyZ"), release("KeyZ"), release("ShiftLeft"), release("MetaLeft"),
    ]);
  });

  it("keeps a physical modifier shared with a shortcut target pressed", () => {
    const { down, up, events } = mapped(mac("KeyZ", "MetaLeft"));
    down("ControlLeft", ctrl);
    down("KeyJ", ctrl);
    up("KeyJ", ctrl);
    down("KeyJ", ctrl);
    up("KeyJ", ctrl);
    up("ControlLeft");
    expect(events).toEqual([
      press("MetaLeft"), press("KeyZ"), release("KeyZ"), press("KeyZ"), release("KeyZ"), release("MetaLeft"),
    ]);
  });

  it("does not add a stray Command tap when Ctrl+Space switches input source", () => {
    const keyboard = defaultKeyboard("Win32");
    const { down, up, events } = capture({ getKeyboard: () => keyboard });
    down("ControlLeft", ctrl);
    down("Space", ctrl);
    up("Space", ctrl);
    up("ControlLeft");
    expect(events).toEqual([press("ControlLeft"), press("Space"), release("Space"), release("ControlLeft")]);
  });

  it("matches observed sides and the exact set of modifiers", () => {
    const { down, up, events } = mapped(mac("KeyZ", "MetaLeft"));
    down("ControlRight", ctrl);
    down("KeyJ", ctrl);
    up("KeyJ", ctrl);
    up("ControlRight");
    down("KeyJ", { ...ctrl, altKey: true });
    expect(events).toEqual([
      press("ControlRight"), press("KeyJ"), release("KeyJ"), release("ControlRight"),
      press("MetaLeft"), press("AltLeft"), press("KeyJ"),
    ]);
  });

  it("leaves the browser its keydown, repeats and release and resumes held Ctrl", () => {
    const { down, up, events } = mapped({ kind: "local" });
    down("ControlLeft", ctrl);
    expectOwnership(down("KeyJ", ctrl), false);
    expectOwnership(down("KeyJ", { ...ctrl, repeat: true }), false);
    expectOwnership(up("KeyJ", ctrl), false);
    expect(events).toEqual([]);
    down("KeyC", ctrl);
    up("ControlLeft");
    expect(events).toEqual([press("MetaLeft"), press("KeyC"), release("KeyC"), release("MetaLeft")]);
  });

  it("runs a Mirror action once, with held input cleared", () => {
    const action = vi.fn();
    const { down, up, events } = mapped({ kind: "mirror", action: "profile" }, { onMirrorAction: action });
    down("ControlLeft", ctrl);
    expectOwnership(down("KeyJ", ctrl), true);
    down("KeyJ", { ...ctrl, repeat: true });
    up("KeyJ", ctrl);
    up("ControlLeft");
    expect(action).toHaveBeenCalledExactlyOnceWith("profile");
    expect(events).toEqual([reset]);
  });

  it.each([true, false])("orders a custom paste, key release and subsequent input when ready=%s", async (ready) => {
    const paste = deferredPaste();
    const { down, up, events } = mapped(mac("KeyV", "MetaLeft"), { onBeforePaste: () => paste.promise });
    down("ControlLeft", ctrl);
    down("KeyJ", ctrl);
    up("KeyJ", ctrl);
    up("ControlLeft");
    down("KeyQ");
    expect(events).toEqual([press("MetaLeft")]);
    paste.resolve(ready);
    await paste.promise;
    expect(events).toEqual([
      press("MetaLeft"), ...(ready ? [press("KeyV"), release("KeyV")] : []), release("MetaLeft"), press("KeyQ"),
    ]);
  });

  it("cancels a mapped terminal paste on blur, including queued modifier restoration", async () => {
    const paste = deferredPaste();
    const keyboard = defaultKeyboard("Linux");
    keyboard.active = "terminal";
    const { down, up, events, win } = capture({ getKeyboard: () => keyboard, onBeforePaste: () => paste.promise });
    down("ControlLeft", ctrl);
    const flags = { ...ctrl, shiftKey: true };
    down("ShiftRight", flags);
    down("KeyV", flags);
    up("KeyV", flags);
    win.dispatch("blur");
    paste.resolve(true);
    await paste.promise;
    expect(events).toEqual([
      press("ControlLeft"), press("ShiftRight"), release("ControlLeft"), release("ShiftRight"), press("MetaLeft"), reset,
    ]);
  });

  it("does not treat AltGr text or paused tester input as shortcuts", () => {
    let paused = false;
    const { down, up, events } = mapped(mac("ArrowLeft", "AltLeft"), { isPaused: () => paused });
    down("ControlLeft", ctrl);
    down("KeyJ", { ...ctrl, altKey: true, key: "ŋ", getModifierState: () => true });
    up("KeyJ");
    paused = true;
    expectOwnership(down("KeyJ", ctrl), false);
    expect(events).toEqual([text("ŋ")]);
  });

  it.each(["MetaRight", "AltLeft", "ShiftRight"] as const)("does not tap %s for a synthetic AltGr prefix", (mapped) => {
    const keyboard = defaultKeyboard("Win32");
    keyboard.profiles.everyday.modifiers.ControlLeft = mapped;
    const { down, up, events } = capture({ getKeyboard: () => keyboard });
    const altGr = { ...ctrl, altKey: true, getModifierState: () => true };
    down("ControlLeft", ctrl);
    down("AltRight", { ...altGr, key: "AltGraph" });
    down("KeyE", { ...altGr, key: "€" });
    up("KeyE", altGr);
    up("AltRight");
    expect(events).toEqual([text("€")]);
  });

  it("uses the same profile for modifier clicks and ends a mapped key before a pointer event", () => {
    const { down, up, events, canvas } = mapped(mac("KeyX", "AltLeft"));
    down("ControlLeft", ctrl);
    down("KeyJ", ctrl);
    canvas.dispatch("pointerdown", { ...pointer, ...ctrl });
    up("KeyJ", ctrl);
    up("ControlLeft");
    expect(events).toEqual([
      press("AltLeft"), press("KeyX"), release("KeyX"), release("AltLeft"), press("MetaLeft"), click(true),
      release("MetaLeft"),
    ]);
  });
});
