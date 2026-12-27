import type { KeyboardLockState } from "../store/useMirrorStore";

interface KeyboardLockNavigator extends Navigator {
  keyboard?: {
    lock?: () => Promise<void>;
    unlock?: () => void;
  };
}

interface FullscreenHandlers {
  onChange: (fullscreen: boolean, pageFullscreen: boolean) => void;
  onLockChange: (state: KeyboardLockState) => void;
  onExit: () => void;
}

/** The Fullscreen API and display-mode query can report the same transition in either order. */
export function observeFullscreen({ onChange, onLockChange, onExit }: FullscreenHandlers) {
  const displayMode = window.matchMedia("(display-mode: fullscreen)");
  let wasFullscreen = false;
  let wasPageFullscreen = false;
  // Identifies the pending or granted lock for this page fullscreen session.
  let lock: symbol | null = null;

  async function tryLockKeyboard() {
    if (!wasPageFullscreen || !document.fullscreenElement || lock) return;
    const { keyboard } = navigator as KeyboardLockNavigator;
    if (!keyboard?.lock) {
      onLockChange("unsupported");
      return;
    }

    const attempt = Symbol();
    lock = attempt;
    onLockChange("inactive");
    try {
      await keyboard.lock();
      if (lock === attempt && document.fullscreenElement) onLockChange("locked");
    } catch {
      if (lock !== attempt) return;
      lock = null;
      if (document.fullscreenElement) onLockChange("failed");
    }
  }

  function unlockKeyboard() {
    if (lock) {
      lock = null;
      (navigator as KeyboardLockNavigator).keyboard?.unlock?.();
    }
    onLockChange("inactive");
  }

  function update() {
    const pageFullscreen = Boolean(document.fullscreenElement);
    const browserFullscreen = !pageFullscreen && displayMode.matches;
    const fullscreen = pageFullscreen || browserFullscreen;
    if (fullscreen === wasFullscreen && pageFullscreen === wasPageFullscreen) return;

    const exited = wasFullscreen && !fullscreen;
    if (wasPageFullscreen && !pageFullscreen) unlockKeyboard();
    wasPageFullscreen = pageFullscreen;
    wasFullscreen = fullscreen;
    onChange(fullscreen, pageFullscreen);
    if (pageFullscreen) void tryLockKeyboard();
    if (exited) onExit();
  }

  document.addEventListener("fullscreenchange", update);
  displayMode.addEventListener("change", update);
  update();
  return {
    tryLockKeyboard,
    dispose() {
      document.removeEventListener("fullscreenchange", update);
      displayMode.removeEventListener("change", update);
      if (wasPageFullscreen) unlockKeyboard();
      wasPageFullscreen = false;
    },
  };
}
