import { afterEach, describe, expect, it, vi } from "vitest";
import { InputCaptureController, type InputCaptureOptions } from "./input";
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
  const win = { ...makeTarget(), innerWidth: 1280, innerHeight: 800 };
  const doc = { ...makeTarget(), hidden: false, body: { tabIndex: 0 }, documentElement: { tabIndex: 0 } };
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  const canvas = { ...makeTarget(), tabIndex: 0 };
  if (raw) Object.assign(raw === "window" ? win : canvas, { onpointerrawupdate: null });
  const ime = { ...makeTarget(), tagName: "TEXTAREA", value: "", style: { left: "", top: "" } };
  const events: ClientInputEvent[] = [];
  const controller = new InputCaptureController({
    canvas: canvas as unknown as HTMLCanvasElement,
    imeInput: ime as unknown as HTMLTextAreaElement,
    onEvent: (event) => events.push(event),
    isPaused: () => false,
    ...options,
  });
  controller.attach();

  const key = (type: string, code: string, fields: Record<string, unknown> = {}) =>
    win.dispatch(type, { code, key: code, repeat: false, target: ime, ...noModifiers, ...fields });
  const down = (code: string, fields?: Record<string, unknown>) => key("keydown", code, fields);
  const up = (code: string, fields?: Record<string, unknown>) => key("keyup", code, fields);
  return { win, doc, canvas, ime, controller, events, down, up };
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
    const { win, doc, ime, canvas, controller, down, up, events } = capture();
    controller.attach();
    const localHandler = vi.fn();
    for (const type of ["keydown", "keyup"]) {
      expect(win.addEventListener).toHaveBeenCalledWith(type, expect.any(Function), true);
      win.addEventListener(type, localHandler);
    }

    for (const target of [canvas, ime, doc.body, doc.documentElement]) {
      expectOwnership(down("Enter", { target }), true);
      expectOwnership(up("Enter", { target }), true);
    }
    expect(localHandler).not.toHaveBeenCalled();
    expect(events).toEqual(Array(4).fill([press("Enter"), release("Enter")]).flat());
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
    const { down, up, controller, events, win, canvas, ime } = capture({
      isPaused: () => paused, onFocusSyncClipboard: sync,
    });
    down("ShiftLeft");
    canvas.dispatch("pointerdown", { ...pointer, shiftKey: true });
    controller.releaseAll();
    paused = true;
    ime.focus.mockClear();
    expectOwnership(down(code), false);
    expectOwnership(up("ShiftLeft"), false);
    controller.focusInputTarget();
    win.dispatch("focus");
    canvas.dispatch("pointerdown", pointer);
    canvas.dispatch("wheel", wheel);
    expect(ime.focus).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    paused = false;
    controller.focusInputTarget();
    expect(ime.focus).toHaveBeenCalledTimes(1);
    expectOwnership(down(code, { repeat: true, target: ime }), true);
    expectOwnership(up(code), false);
    canvas.dispatch("pointerup", pointer);
    down("KeyT");
    up("KeyT");
    expect(events).toEqual([press("ShiftLeft"), click(true), reset, press("KeyT"), release("KeyT")]);
  });
});

describe("InputCaptureController FIFO paste ordering", () => {
  it("serializes Ctrl+V, repeats, released Ctrl, W/Q, pointer, wheel and Unicode across the barrier", async () => {
    const paste = deferredPaste();
    const onBeforePaste = vi.fn(() => paste.promise);
    const { canvas, down, up, win, ime, events } = capture({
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
    win.dispatch("compositionstart");
    win.dispatch("compositionend", { data: "你好" });
    ime.value = "入力";
    ime.dispatch("input");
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
      text("，"), text("你好"), text("入力"), press("KeyQ"), release("KeyQ"),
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
    win.dispatch("compositionstart");
    win.dispatch("compositionend", { data: "失効" });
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
    const { down, up, win, events, ime } = capture({
      getModifierMode: () => "win_ctrl_to_cmd", onFocusSyncClipboard: sync,
    });
    down("ShiftRight");
    win.dispatch("blur");
    win.dispatch("focus");
    expect(ime.focus).toHaveBeenCalledTimes(2);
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

describe("InputCaptureController IME and Unicode", () => {
  it("leaves IME switches, dead keys, Process, composing events and local composition alone", () => {
    const { down, up, win, events } = capture();
    for (const code of ["CapsLock", "Lang1", "Convert"]) {
      expectOwnership(down(code), false);
      expectOwnership(up(code), false);
    }
    for (const fields of [{ key: "Dead" }, { key: "Process" }, { keyCode: 229 }, { isComposing: true }]) {
      expectOwnership(down("KeyA", fields), false);
      expectOwnership(up("KeyA", fields), false);
    }
    const target = { tagName: "INPUT" };
    win.dispatch("compositionstart", { target });
    win.dispatch("compositionend", { target, data: "local" });
    expect(events).toEqual([]);
  });

  it("always releases keys transmitted before composition even for Process/229 keyups", () => {
    const { down, up, win, ime, events } = capture();
    down("ControlRight");
    down("KeyA", ctrl);
    win.dispatch("compositionstart");
    expectOwnership(down("KeyN"), false);
    const composing = { isComposing: true, key: "Process", keyCode: 229 };
    expectOwnership(up("KeyN", composing), false);
    expectOwnership(up("KeyA", composing), true);
    expectOwnership(up("ControlRight", composing), true);
    ime.value = "nihao";
    ime.dispatch("input");
    win.dispatch("compositionend", { data: "你好" });
    expect(ime.value).toBe("");
    expect(events).toEqual([
      press("ControlRight"), press("KeyA"), release("KeyA"), release("ControlRight"), text("你好"),
    ]);
  });

  it("deduplicates only a trailing input with the same commit and permits a later identical input", () => {
    vi.useFakeTimers();
    const { win, ime, events } = capture();
    const input = (value: string) => {
      ime.value = value;
      ime.dispatch("input");
      expect(ime.value).toBe("");
    };
    win.dispatch("compositionstart");
    win.dispatch("compositionend", { data: "你好" });
    input("你好");
    input("你好");
    win.dispatch("compositionstart");
    win.dispatch("compositionend", { data: "世界" });
    input("好");
    win.dispatch("compositionstart");
    ime.value = "世界";
    win.dispatch("compositionend");
    vi.runAllTimers();
    input("世界");
    expect(events).toEqual([
      text("你好"), text("你好"), text("世界"), text("好"), text("世界"), text("世界"),
    ]);
  });

  it.each(["blur", "pause", "cancel"])("discards preedit text and late commits on %s", (action) => {
    let paused = false;
    const { win, ime, events, controller } = capture({ isPaused: () => paused });
    win.dispatch("compositionstart");
    ime.value = "nihao";
    ime.dispatch("input");
    if (action === "blur") win.dispatch("blur");
    if (action === "pause") {
      controller.releaseAll();
      paused = true;
    }
    win.dispatch("compositionend", { data: action === "cancel" ? "" : "你好" });
    expect(ime.value).toBe("");
    paused = false;
    if (action !== "cancel") {
      ime.value = "你好";
      ime.dispatch("input");
    }
    win.dispatch("compositionstart");
    win.dispatch("compositionend", { data: "好" });
    expect(events).toEqual(action === "cancel" ? [text("好")] : [reset, text("好")]);
  });

  it("rejects a commit during focus loss and late preedit input after blur", () => {
    const { win, doc, ime, events } = capture();
    let focused = true;
    Object.assign(doc, { hasFocus: () => focused });
    win.dispatch("compositionstart");
    focused = false;
    win.dispatch("compositionend", { data: "stale" });
    win.dispatch("blur");
    ime.value = "stale";
    ime.dispatch("input");
    focused = true;
    win.dispatch("focus");
    ime.value = "preedit";
    ime.dispatch("input", { isComposing: true });
    expect(ime.value).toBe("");
    ime.value = "fresh";
    ime.dispatch("input");
    expect(events).toEqual([reset, text("fresh")]);
  });

  it("sends single and multi-codepoint punctuation as text with owned but unsent keyups", () => {
    const { down, up, events } = capture();
    for (const [code, key] of [["Comma", "，"], ["Digit6", "……"], ["Minus", "——"]]) {
      expectOwnership(down(code, { key, shiftKey: code !== "Comma" }), true);
      expectOwnership(up(code), true);
    }
    up("ShiftLeft");
    down("Comma");
    up("Comma");
    expect(events).toEqual([
      text("，"), press("ShiftLeft"), text("……"), text("——"), release("ShiftLeft"),
      press("Comma"), release("Comma"),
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
    const { canvas, ime, events } = capture();
    canvas.dispatch("pointerdown", { ...pointer, clientX: 320.4, clientY: 240.6, button: 2 });
    expect(ime.style).toEqual({ left: "320px", top: "241px" });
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
    down("KeyA");
    up("KeyA");
    expect(events).toEqual([
      click(true), click(true, 1), click(false), click(false, 1),
      click(true), click(false), press("KeyA"), release("KeyA"),
    ]);
  });
});
