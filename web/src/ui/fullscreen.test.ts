import { afterEach, describe, expect, it, vi } from "vitest";
import { observeFullscreen } from "./fullscreen";

function fullscreenSession() {
  const doc = Object.assign(new EventTarget(), { fullscreenElement: null as object | null });
  const displayMode = Object.assign(new EventTarget(), { matches: false });
  const attempts: { resolve: () => void; reject: () => void }[] = [];
  const lock = vi.fn(() => new Promise<void>((resolve, reject) => {
    attempts.push({ resolve, reject });
  }));
  const unlock = vi.fn();
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { matchMedia: () => displayMode });
  vi.stubGlobal("navigator", { keyboard: { lock, unlock } });

  const onChange = vi.fn();
  const onLockChange = vi.fn();
  const onExit = vi.fn();
  const observer = observeFullscreen({ onChange, onLockChange, onExit });
  function page(active: boolean) {
    doc.fullscreenElement = active ? {} : null;
    doc.dispatchEvent(new Event("fullscreenchange"));
  }
  function display(active: boolean) {
    displayMode.matches = active;
    displayMode.dispatchEvent(new Event("change"));
  }
  return { ...observer, page, display, attempts, lock, unlock, onChange, onLockChange, onExit };
}

afterEach(() => vi.unstubAllGlobals());

describe("fullscreen keyboard capture", () => {
  it("locks once on page entry and releases once on exit when display-mode clears first", async () => {
    const session = fullscreenSession();
    session.page(true);
    session.display(true);
    await session.tryLockKeyboard();
    expect(session.lock).toHaveBeenCalledTimes(1);
    expect(session.onExit).not.toHaveBeenCalled();
    session.attempts[0].resolve();
    await Promise.resolve();
    expect(session.onLockChange).toHaveBeenLastCalledWith("locked");
    session.display(false);
    expect(session.unlock).not.toHaveBeenCalled();
    expect(session.onExit).not.toHaveBeenCalled();
    session.page(false);
    session.page(false);
    expect(session.onChange.mock.calls).toEqual([[true, true], [false, false]]);
    expect(session.onLockChange).toHaveBeenLastCalledWith("inactive");
    expect(session.unlock).toHaveBeenCalledTimes(1);
    expect(session.onExit).toHaveBeenCalledTimes(1);
  });

  it("waits for windowed mode to release when the page exits before display-mode clears", async () => {
    const session = fullscreenSession();
    session.page(true);
    session.display(true);
    session.page(false);
    expect(session.onExit).not.toHaveBeenCalled();
    expect(session.unlock).toHaveBeenCalledTimes(1);
    expect(session.onChange).toHaveBeenLastCalledWith(true, false);
    session.attempts[0].resolve();
    await Promise.resolve();
    expect(session.onLockChange).not.toHaveBeenCalledWith("locked");
    session.display(false);
    session.page(false);
    expect(session.onExit).toHaveBeenCalledTimes(1);
    expect(session.lock).toHaveBeenCalledTimes(1);
  });

  it("never locks in browser fullscreen and preserves keys when entering page fullscreen", async () => {
    const session = fullscreenSession();
    session.display(true);
    await session.tryLockKeyboard();
    expect(session.lock).not.toHaveBeenCalled();
    session.page(true);
    expect(session.onChange.mock.calls).toEqual([[true, false], [true, true]]);
    expect(session.onExit).not.toHaveBeenCalled();
    expect(session.lock).toHaveBeenCalledTimes(1);
    session.attempts[0].reject();
    await Promise.resolve();
    expect(session.onLockChange).toHaveBeenLastCalledWith("failed");
    const retry = session.tryLockKeyboard();
    session.attempts[1].resolve();
    await retry;
    expect(session.onLockChange).toHaveBeenLastCalledWith("locked");
  });

  it("ignores late lock results across reentry and disposal", async () => {
    const session = fullscreenSession();
    session.page(true);
    session.page(false);
    session.page(true);
    session.attempts[0].reject();
    await Promise.resolve();
    expect(session.onLockChange).not.toHaveBeenCalledWith("failed");
    session.dispose();
    session.attempts[1].resolve();
    await Promise.resolve();
    session.display(true);
    session.page(false);
    expect(session.onLockChange).not.toHaveBeenCalledWith("locked");
    expect(session.onExit).toHaveBeenCalledTimes(1);
    expect(session.lock).toHaveBeenCalledTimes(2);
  });
});
