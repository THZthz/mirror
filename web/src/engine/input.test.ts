import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InputCaptureController } from "./input";
import type { ClientInputEvent } from "./protocol";

function makeTarget() {
  const listeners = new Map<string, Set<EventListener>>();
  return {
    addEventListener: (type: string, fn: EventListener) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn);
    },
    dispatch: (type: string, event: Record<string, unknown>) => {
      for (const fn of listeners.get(type) ?? []) {
        fn(event as unknown as Event);
      }
    },
    focus: vi.fn(),
    setPointerCapture: vi.fn(),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
  };
}

describe("InputCaptureController Cmd+V async paste ordering", () => {
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  let winTarget: ReturnType<typeof makeTarget>;
  let docTarget: ReturnType<typeof makeTarget> & { hidden: boolean };

  beforeEach(() => {
    winTarget = makeTarget();
    docTarget = { ...makeTarget(), hidden: false };
    vi.stubGlobal("window", winTarget);
    vi.stubGlobal("document", docTarget);
  });

  afterEach(() => {
    vi.stubGlobal("window", origWindow);
    vi.stubGlobal("document", origDocument);
  });

  it("delivers KeyV keydown before keyup even when V is released during clipboard sync", async () => {
    const events: ClientInputEvent[] = [];
    let resolvePaste!: () => void;
    const onBeforePaste = () =>
      new Promise<void>((resolve) => {
        resolvePaste = resolve;
      });

    const canvas = makeTarget() as unknown as HTMLCanvasElement;
    const controller = new InputCaptureController({
      canvas,
      onEvent: (e) => events.push(e),
      isPaused: () => false,
      onBeforePaste,
    });
    controller.attach();

    winTarget.dispatch("keydown", {
      code: "MetaLeft",
      key: "Meta",
      repeat: false,
      isComposing: false,
      keyCode: 91,
      preventDefault: vi.fn(),
    });
    winTarget.dispatch("keydown", {
      code: "KeyV",
      key: "v",
      repeat: false,
      isComposing: false,
      keyCode: 86,
      preventDefault: vi.fn(),
    });
    // Release V before onBeforePaste resolves.
    winTarget.dispatch("keyup", {
      code: "KeyV",
      key: "v",
      isComposing: false,
      keyCode: 86,
      preventDefault: vi.fn(),
    });

    // Only MetaLeft down should have been emitted so far.
    expect(events).toEqual([{ type: "key", code: "MetaLeft", pressed: true }]);

    resolvePaste();
    await Promise.resolve();
    await Promise.resolve();

    expect(events).toEqual([
      { type: "key", code: "MetaLeft", pressed: true },
      { type: "key", code: "KeyV", pressed: true },
      { type: "key", code: "KeyV", pressed: false },
    ]);

    controller.detach();
  });

  it("cancels a failed paste and still forwards queued modifier releases", async () => {
    const events: ClientInputEvent[] = [];
    const controller = new InputCaptureController({
      canvas: makeTarget() as unknown as HTMLCanvasElement,
      onEvent: (event) => events.push(event),
      isPaused: () => false,
      onBeforePaste: async () => false,
    });
    controller.attach();
    const key = (code: string, repeat = false) => ({ code, key: code, repeat, preventDefault: vi.fn() });
    winTarget.dispatch("keydown", key("OSRight"));
    winTarget.dispatch("keydown", key("KeyV"));
    winTarget.dispatch("keydown", key("KeyV", true));
    winTarget.dispatch("keyup", key("OSRight"));
    await Promise.resolve();
    await Promise.resolve();
    winTarget.dispatch("keyup", key("KeyV"));
    expect(events).toEqual([
      { type: "key", code: "MetaRight", pressed: true },
      { type: "key", code: "MetaRight", pressed: false },
    ]);
    controller.detach();
  });

  it("cancels deferred KeyV keydown if releaseAll runs before sync resolves", async () => {
    const events: ClientInputEvent[] = [];
    let resolvePaste!: () => void;
    const onBeforePaste = () =>
      new Promise<void>((resolve) => {
        resolvePaste = resolve;
      });

    const canvas = makeTarget() as unknown as HTMLCanvasElement;
    const controller = new InputCaptureController({
      canvas,
      onEvent: (e) => events.push(e),
      isPaused: () => false,
      onBeforePaste,
    });
    controller.attach();

    winTarget.dispatch("keydown", {
      code: "MetaLeft",
      key: "Meta",
      repeat: false,
      isComposing: false,
      keyCode: 91,
      preventDefault: vi.fn(),
    });
    winTarget.dispatch("keydown", {
      code: "KeyV",
      key: "v",
      repeat: false,
      isComposing: false,
      keyCode: 86,
      preventDefault: vi.fn(),
    });

    controller.releaseAll();
    resolvePaste();
    await Promise.resolve();
    await Promise.resolve();

    expect(events).toEqual([
      { type: "key", code: "MetaLeft", pressed: true },
      { type: "release_all_modifiers" },
    ]);

    controller.detach();
  });
  it("ignores stale earlier paste token on rapid double Cmd+V and preserves latest paste ordering", async () => {
    const events: ClientInputEvent[] = [];
    const resolvers: Array<() => void> = [];
    const canvas = makeTarget() as unknown as HTMLCanvasElement;
    const controller = new InputCaptureController({
      canvas,
      onEvent: (e) => events.push(e),
      isPaused: () => false,
      onBeforePaste: () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    });
    controller.attach();

    winTarget.dispatch("keydown", {
      code: "MetaLeft",
      key: "Meta",
      repeat: false,
      preventDefault: vi.fn(),
    });
    // First Cmd+V
    winTarget.dispatch("keydown", {
      code: "KeyV",
      key: "v",
      metaKey: true,
      repeat: false,
      preventDefault: vi.fn(),
    });
    // Second rapid Cmd+V overrides pending token
    winTarget.dispatch("keydown", {
      code: "KeyV",
      key: "v",
      metaKey: true,
      repeat: false,
      preventDefault: vi.fn(),
    });
    winTarget.dispatch("keyup", {
      code: "KeyV",
      key: "v",
      preventDefault: vi.fn(),
    });
    winTarget.dispatch("keyup", {
      code: "MetaLeft",
      key: "Meta",
      preventDefault: vi.fn(),
    });

    // Stale first sync resolves — must not emit anything.
    resolvers[0]();
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual([{ type: "key", code: "MetaLeft", pressed: true }]);

    // Latest sync resolves — emits KeyV down, KeyV up, MetaLeft up in order.
    resolvers[1]();
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual([
      { type: "key", code: "MetaLeft", pressed: true },
      { type: "key", code: "KeyV", pressed: true },
      { type: "key", code: "KeyV", pressed: false },
      { type: "key", code: "MetaLeft", pressed: false },
    ]);

    controller.detach();
  });

  it("queues ShiftLeft alongside MetaLeft for Cmd+Shift+V and keeps activeRemappedKeys until flush", async () => {
    const events: ClientInputEvent[] = [];
    let resolveSync: (() => void) | null = null;
    const canvas = makeTarget() as unknown as HTMLCanvasElement;
    const controller = new InputCaptureController({
      canvas,
      onEvent: (e) => events.push(e),
      isPaused: () => false,
      onBeforePaste: () =>
        new Promise<void>((resolve) => {
          resolveSync = resolve;
        }),
    });
    controller.attach();

    const activeMap = (
      controller as unknown as { activeRemappedKeys: Map<string, string> }
    ).activeRemappedKeys;

    winTarget.dispatch("keydown", {
      code: "MetaLeft",
      key: "Meta",
      repeat: false,
      preventDefault: vi.fn(),
    });
    winTarget.dispatch("keydown", {
      code: "ShiftLeft",
      key: "Shift",
      metaKey: true,
      repeat: false,
      preventDefault: vi.fn(),
    });
    winTarget.dispatch("keydown", {
      code: "KeyV",
      key: "V",
      metaKey: true,
      shiftKey: true,
      repeat: false,
      preventDefault: vi.fn(),
    });

    // Release V, ShiftLeft, and MetaLeft before sync completes.
    winTarget.dispatch("keyup", { code: "KeyV", key: "V", preventDefault: vi.fn() });
    winTarget.dispatch("keyup", { code: "ShiftLeft", key: "Shift", preventDefault: vi.fn() });
    winTarget.dispatch("keyup", { code: "MetaLeft", key: "Meta", preventDefault: vi.fn() });

    // Queued modifier entries stay tracked until flushed.
    expect(activeMap.has("ShiftLeft")).toBe(true);
    expect(activeMap.has("MetaLeft")).toBe(true);

    resolveSync!();
    await Promise.resolve();
    await Promise.resolve();

    expect(activeMap.has("ShiftLeft")).toBe(false);
    expect(activeMap.has("MetaLeft")).toBe(false);
    expect(events).toEqual([
      { type: "key", code: "MetaLeft", pressed: true },
      { type: "key", code: "ShiftLeft", pressed: true },
      { type: "key", code: "KeyV", pressed: true },
      { type: "key", code: "KeyV", pressed: false },
      { type: "key", code: "ShiftLeft", pressed: false },
      { type: "key", code: "MetaLeft", pressed: false },
    ]);

    controller.detach();
  });

});

describe("InputCaptureController client-side IME handling", () => {
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  let winTarget: ReturnType<typeof makeTarget> & { innerWidth: number; innerHeight: number };
  let docTarget: ReturnType<typeof makeTarget> & { hidden: boolean };

  beforeEach(() => {
    winTarget = { ...makeTarget(), innerWidth: 1280, innerHeight: 800 };
    docTarget = { ...makeTarget(), hidden: false };
    vi.stubGlobal("window", winTarget);
    vi.stubGlobal("document", docTarget);
  });

  afterEach(() => {
    vi.stubGlobal("window", origWindow);
    vi.stubGlobal("document", origDocument);
  });

  it("does not forward or prevent local IME toggle keys such as CapsLock and Lang1", () => {
    const events: ClientInputEvent[] = [];
    const canvas = makeTarget() as unknown as HTMLCanvasElement;
    const controller = new InputCaptureController({
      canvas,
      onEvent: (e) => events.push(e),
      isPaused: () => false,
    });
    controller.attach();

    const preventCaps = vi.fn();
    const preventLang = vi.fn();
    winTarget.dispatch("keydown", {
      code: "CapsLock",
      key: "CapsLock",
      repeat: false,
      isComposing: false,
      keyCode: 20,
      preventDefault: preventCaps,
    });
    winTarget.dispatch("keyup", {
      code: "CapsLock",
      key: "CapsLock",
      isComposing: false,
      keyCode: 20,
      preventDefault: preventCaps,
    });
    winTarget.dispatch("keydown", {
      code: "Lang1",
      key: "HangulMode",
      repeat: false,
      isComposing: false,
      keyCode: 21,
      preventDefault: preventLang,
    });

    expect(preventCaps).not.toHaveBeenCalled();
    expect(preventLang).not.toHaveBeenCalled();
    expect(events).toEqual([]);

    controller.detach();
  });

  it("forwards non-ASCII punctuation as unicode_text and suppresses its matching keyup", () => {
    const events: ClientInputEvent[] = [];
    const canvas = makeTarget() as unknown as HTMLCanvasElement;
    const imeInput = { ...makeTarget(), value: "", style: { left: "0px", top: "0px" } };
    const controller = new InputCaptureController({
      canvas,
      imeInput: imeInput as unknown as HTMLTextAreaElement,
      onEvent: (e) => events.push(e),
      isPaused: () => false,
    });
    controller.attach();

    const preventDown = vi.fn();
    const preventUp = vi.fn();
    winTarget.dispatch("keydown", {
      code: "Comma",
      key: "，",
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      repeat: false,
      isComposing: false,
      keyCode: 188,
      preventDefault: preventDown,
    });
    winTarget.dispatch("keyup", {
      code: "Comma",
      key: "，",
      isComposing: false,
      keyCode: 188,
      preventDefault: preventUp,
    });

    expect(preventDown).toHaveBeenCalledTimes(1);
    expect(preventUp).toHaveBeenCalledTimes(1);
    expect(events).toEqual([{ type: "unicode_text", text: "，" }]);

    controller.detach();
  });

  it("sends composed text once on compositionend and falls back to input events outside composition", () => {
    const events: ClientInputEvent[] = [];
    const canvas = makeTarget() as unknown as HTMLCanvasElement;
    const imeInput = { ...makeTarget(), value: "", style: { left: "0px", top: "0px" } };
    const controller = new InputCaptureController({
      canvas,
      imeInput: imeInput as unknown as HTMLTextAreaElement,
      onEvent: (e) => events.push(e),
      isPaused: () => false,
    });
    controller.attach();

    // Composition flow followed by trailing input event should not duplicate.
    winTarget.dispatch("compositionstart", {});
    imeInput.value = "你好";
    imeInput.dispatch("input", {});
    winTarget.dispatch("compositionend", { data: "你好" });
    imeInput.dispatch("input", {});

    // Direct non-composition IME commit into textarea.
    imeInput.value = "世界";
    imeInput.dispatch("input", {});

    expect(events).toEqual([
      { type: "unicode_text", text: "你好" },
      { type: "unicode_text", text: "世界" },
    ]);
    expect(imeInput.value).toBe("");

    controller.detach();
  });

  it("repositions the hidden IME textarea near pointerdown coordinates", () => {
    const events: ClientInputEvent[] = [];
    const canvas = makeTarget();
    const imeInput = { ...makeTarget(), value: "", style: { left: "0px", top: "0px" } };
    const controller = new InputCaptureController({
      canvas: canvas as unknown as HTMLCanvasElement,
      imeInput: imeInput as unknown as HTMLTextAreaElement,
      onEvent: (e) => events.push(e),
      isPaused: () => false,
    });
    controller.attach();

    canvas.dispatch("pointerdown", {
      button: 0,
      clientX: 320.4,
      clientY: 240.6,
      pointerId: 1,
      preventDefault: vi.fn(),
    });

    expect(imeInput.style.left).toBe("320px");
    expect(imeInput.style.top).toBe("241px");

    controller.detach();
  });

  it("forwards multi-codepoint non-ASCII punctuation such as …… and —— as unicode_text", () => {
    const events: ClientInputEvent[] = [];
    const canvas = makeTarget() as unknown as HTMLCanvasElement;
    const imeInput = { ...makeTarget(), value: "", style: { left: "0px", top: "0px" } };
    const controller = new InputCaptureController({
      canvas,
      imeInput: imeInput as unknown as HTMLTextAreaElement,
      onEvent: (e) => events.push(e),
      isPaused: () => false,
    });
    controller.attach();

    const preventDown = vi.fn();
    const preventUp = vi.fn();
    winTarget.dispatch("keydown", {
      code: "Digit6",
      key: "……",
      shiftKey: true,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      repeat: false,
      isComposing: false,
      keyCode: 54,
      preventDefault: preventDown,
    });
    winTarget.dispatch("keyup", {
      code: "Digit6",
      key: "……",
      isComposing: false,
      keyCode: 54,
      preventDefault: preventUp,
    });
    winTarget.dispatch("keydown", {
      code: "Minus",
      key: "——",
      shiftKey: true,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      repeat: false,
      isComposing: false,
      keyCode: 189,
      preventDefault: preventDown,
    });
    winTarget.dispatch("keyup", {
      code: "Minus",
      key: "——",
      isComposing: false,
      keyCode: 189,
      preventDefault: preventUp,
    });

    expect(preventDown).toHaveBeenCalledTimes(2);
    expect(preventUp).toHaveBeenCalledTimes(2);
    expect(events).toEqual([
      { type: "unicode_text", text: "……" },
      { type: "unicode_text", text: "——" },
    ]);

    controller.detach();
  });

  it("does not emit cancelled preedit text when compositionend has empty data", () => {
    const events: ClientInputEvent[] = [];
    const canvas = makeTarget() as unknown as HTMLCanvasElement;
    const imeInput = { ...makeTarget(), value: "", style: { left: "0px", top: "0px" } };
    const controller = new InputCaptureController({
      canvas,
      imeInput: imeInput as unknown as HTMLTextAreaElement,
      onEvent: (e) => events.push(e),
      isPaused: () => false,
    });
    controller.attach();

    winTarget.dispatch("compositionstart", {});
    imeInput.value = "nihao";
    winTarget.dispatch("compositionend", { data: "" });

    expect(events).toEqual([]);
    expect(imeInput.value).toBe("");

    controller.detach();
  });

  it("rebinds pointer listeners to a new canvas while preserving window keyboard listeners", () => {
    const events: ClientInputEvent[] = [];
    const oldCanvasTarget = {
      ...makeTarget(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    };
    const newCanvasTarget = {
      ...makeTarget(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 100 }),
    };
    const controller = new InputCaptureController({
      canvas: oldCanvasTarget as unknown as HTMLCanvasElement,
      onEvent: (e) => events.push(e),
      isPaused: () => false,
    });
    controller.attach();

    controller.rebindCanvas(newCanvasTarget as unknown as HTMLCanvasElement);

    // Old canvas events must no longer be received.
    oldCanvasTarget.dispatch("pointermove", { clientX: 50, clientY: 50 });
    expect(events).toEqual([]);

    // New canvas events must normalize against the new canvas rect.
    newCanvasTarget.dispatch("pointermove", { clientX: 100, clientY: 50 });
    // Window keyboard events must remain active without re-attaching.
    winTarget.dispatch("keydown", {
      code: "KeyA",
      key: "a",
      isComposing: false,
      repeat: false,
      preventDefault: vi.fn(),
    });

    expect(events).toEqual([
      { type: "mouse_move", x: 0.5, y: 0.5 },
      { type: "key", code: "KeyA", pressed: true },
    ]);

    controller.detach();
  });
});
