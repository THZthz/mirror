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
});
