import {
  isRemoteCommandCode,
  remapKeyboardCode,
  type EffectiveModifierMode,
} from "./keymap";
import type { ClientInputEvent } from "./protocol";

// Kept strictly on the client so OS IME toggling does not also toggle host state.
// Note: CapsLock is intentionally included here for macOS CJK IME switching, so local
// CapsLock will not toggle remote Caps Lock.
const LOCAL_IME_SWITCH_CODES = new Set([
  "CapsLock",
  "Lang1",
  "Lang2",
  "Convert",
  "NonConvert",
  "KanaMode",
  "Alphanumeric",
  "Hiragana",
  "Katakana",
  "ZenkakuHankaku",
]);

function isDirectUnicodeKey(key: string): boolean {
  if (!key) return false;
  const chars = Array.from(key);
  return chars.length > 0 && chars.every((c) => (c.codePointAt(0) ?? 0) > 0x7f);
}

export interface NormalizedPoint {
  x: number;
  y: number;
}

export function normalizeClientPoint(
  clientX: number,
  clientY: number,
  rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
): NormalizedPoint {
  if (rect.width <= 0 || rect.height <= 0) {
    return { x: 0, y: 0 };
  }
  const x = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  const y = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
  return { x, y };
}

export interface InputCaptureOptions {
  canvas: HTMLCanvasElement;
  imeInput?: HTMLTextAreaElement | null;
  onEvent: (event: ClientInputEvent) => void;
  isPaused: () => boolean;
  getModifierMode?: () => EffectiveModifierMode;
  /** Return false to cancel the shortcut when clipboard transfer fails. */
  onBeforePaste?: () => Promise<boolean | void>;
  onFocusSyncClipboard?: () => void;
}

/**
 * Framework-free DOM input listener for mouse, wheel, remapped keyboard, client-side IME
 * composition and Unicode punctuation forwarding, paste-triggered clipboard sync, and
 * blur/visibility modifier reset.
 */
export class InputCaptureController {
  private canvas: HTMLCanvasElement;
  private readonly imeInput: HTMLTextAreaElement | null;
  private readonly onEvent: (event: ClientInputEvent) => void;
  private readonly isPaused: () => boolean;
  private readonly getModifierMode: () => EffectiveModifierMode;
  private readonly onBeforePaste?: () => Promise<boolean | void>;
  private readonly onFocusSyncClipboard?: () => void;
  private readonly activeRemappedKeys = new Map<string, string>();
  private readonly pendingPasteKeys = new Map<
    string,
    {
      mapped: string;
      token: number;
      releaseQueued: boolean;
      queuedModifierKeyUps: Array<{ rawCode: string; mapped: string }>;
    }
  >();
  private nextPasteToken = 1;
  private readonly suppressedKeyUps = new Set<string>();
  private composing = false;
  private attached = false;

  constructor(options: InputCaptureOptions) {
    this.canvas = options.canvas;
    this.imeInput = options.imeInput ?? null;
    this.onEvent = options.onEvent;
    this.isPaused = options.isPaused;
    this.getModifierMode = options.getModifierMode ?? (() => "passthrough");
    this.onBeforePaste = options.onBeforePaste;
    this.onFocusSyncClipboard = options.onFocusSyncClipboard;
  }

  attach(): void {
    if (this.attached) return;
    this.attached = true;

    this.canvas.addEventListener("pointermove", this.handlePointerMove);
    this.canvas.addEventListener("pointerdown", this.handlePointerDown);
    this.canvas.addEventListener("pointerup", this.handlePointerUp);
    this.canvas.addEventListener("wheel", this.handleWheel, { passive: false });
    this.canvas.addEventListener("contextmenu", this.handleContextMenu);
    this.imeInput?.addEventListener("input", this.handleImeInput);
    window.addEventListener("keydown", this.handleKeyDown);
    window.addEventListener("keyup", this.handleKeyUp);
    window.addEventListener("compositionstart", this.handleCompositionStart);
    window.addEventListener("compositionend", this.handleCompositionEnd);
    window.addEventListener("blur", this.handleBlur);
    window.addEventListener("focus", this.handleFocus);
    document.addEventListener("visibilitychange", this.handleVisibilityChange);
    this.focusInputTarget();
  }

  detach(): void {
    if (!this.attached) return;
    this.attached = false;

    this.releaseAll();
    this.canvas.removeEventListener("pointermove", this.handlePointerMove);
    this.canvas.removeEventListener("pointerdown", this.handlePointerDown);
    this.canvas.removeEventListener("pointerup", this.handlePointerUp);
    this.canvas.removeEventListener("wheel", this.handleWheel);
    this.canvas.removeEventListener("contextmenu", this.handleContextMenu);
    this.imeInput?.removeEventListener("input", this.handleImeInput);
    window.removeEventListener("keydown", this.handleKeyDown);
    window.removeEventListener("keyup", this.handleKeyUp);
    window.removeEventListener("compositionstart", this.handleCompositionStart);
    window.removeEventListener("compositionend", this.handleCompositionEnd);
    window.removeEventListener("blur", this.handleBlur);
    window.removeEventListener("focus", this.handleFocus);
    document.removeEventListener("visibilitychange", this.handleVisibilityChange);
  }

  rebindCanvas(nextCanvas: HTMLCanvasElement): void {
    if (nextCanvas === this.canvas) {
      return;
    }
    if (this.attached) {
      this.canvas.removeEventListener("pointermove", this.handlePointerMove);
      this.canvas.removeEventListener("pointerdown", this.handlePointerDown);
      this.canvas.removeEventListener("pointerup", this.handlePointerUp);
      this.canvas.removeEventListener("wheel", this.handleWheel);
      this.canvas.removeEventListener("contextmenu", this.handleContextMenu);
    }
    this.canvas = nextCanvas;
    if (this.attached) {
      this.canvas.addEventListener("pointermove", this.handlePointerMove);
      this.canvas.addEventListener("pointerdown", this.handlePointerDown);
      this.canvas.addEventListener("pointerup", this.handlePointerUp);
      this.canvas.addEventListener("wheel", this.handleWheel, { passive: false });
      this.canvas.addEventListener("contextmenu", this.handleContextMenu);
      this.focusInputTarget();
    }
  }

  releaseAll(): void {
    this.activeRemappedKeys.clear();
    this.suppressedKeyUps.clear();
    if (this.pendingPasteKeys.size > 0) {
      console.debug("[mirror-input] clearing pending paste keys on modifier release");
      this.pendingPasteKeys.clear();
    }
    this.composing = false;
    if (this.imeInput) {
      this.imeInput.value = "";
    }
    this.onEvent({ type: "release_all_modifiers" });
  }

  focusInputTarget(): void {
    if (this.imeInput) {
      this.imeInput.focus({ preventScroll: true });
    } else {
      this.canvas.focus({ preventScroll: true });
    }
  }

  private positionImeInput(clientX: number, clientY: number): void {
    if (!this.imeInput || !this.imeInput.style) return;
    const maxX =
      typeof window !== "undefined" && typeof window.innerWidth === "number"
        ? Math.max(0, window.innerWidth - 4)
        : clientX;
    const maxY =
      typeof window !== "undefined" && typeof window.innerHeight === "number"
        ? Math.max(0, window.innerHeight - 4)
        : clientY;
    const x = Math.min(maxX, Math.max(0, Math.round(clientX)));
    const y = Math.min(maxY, Math.max(0, Math.round(clientY)));
    this.imeInput.style.left = `${x}px`;
    this.imeInput.style.top = `${y}px`;
  }

  private getPoint(e: PointerEvent): NormalizedPoint {
    return normalizeClientPoint(e.clientX, e.clientY, this.canvas.getBoundingClientRect());
  }

  private isRemoteCommandHeld(): boolean {
    for (const mapped of this.activeRemappedKeys.values()) {
      if (isRemoteCommandCode(mapped)) {
        return true;
      }
    }
    return false;
  }

  private handlePointerMove = (e: PointerEvent): void => {
    if (this.isPaused()) return;
    const pt = this.getPoint(e);
    this.onEvent({ type: "mouse_move", x: pt.x, y: pt.y });
  };

  private handlePointerDown = (e: PointerEvent): void => {
    if (this.isPaused()) return;
    e.preventDefault();
    this.positionImeInput(e.clientX, e.clientY);
    this.focusInputTarget();
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events without active pointer IDs.
    }
    const pt = this.getPoint(e);
    this.onEvent({
      type: "mouse_button",
      button: e.button,
      pressed: true,
      x: pt.x,
      y: pt.y,
    });
  };

  private handlePointerUp = (e: PointerEvent): void => {
    if (this.isPaused()) return;
    e.preventDefault();
    const pt = this.getPoint(e);
    this.onEvent({
      type: "mouse_button",
      button: e.button,
      pressed: false,
      x: pt.x,
      y: pt.y,
    });
  };

  private handleWheel = (e: WheelEvent): void => {
    if (this.isPaused()) return;
    e.preventDefault();
    const factor = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 120 : 1;
    this.onEvent({
      type: "mouse_wheel",
      dx: e.deltaX * factor,
      dy: e.deltaY * factor,
    });
  };

  private handleContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
  };

  private handleKeyDown = (e: KeyboardEvent): void => {
    if (this.isPaused()) return;
    // Keep local IME toggle keys and active OS IME composition on the client.
    if (
      LOCAL_IME_SWITCH_CODES.has(e.code) ||
      this.composing ||
      e.isComposing ||
      e.key === "Process" ||
      e.key === "Dead" ||
      e.keyCode === 229
    ) {
      return;
    }

    // Forward direct non-ASCII characters (such as CJK punctuation emitted without composition)
    // as Unicode text so the host ASCII layout does not convert them into Latin keys.
    if (
      !e.ctrlKey &&
      !e.altKey &&
      !e.metaKey &&
      !this.isRemoteCommandHeld() &&
      isDirectUnicodeKey(e.key)
    ) {
      e.preventDefault();
      this.suppressedKeyUps.add(e.code);
      if (this.imeInput) {
        this.imeInput.value = "";
      }
      this.onEvent({ type: "unicode_text", text: e.key });
      return;
    }

    const mode = this.getModifierMode();
    const mapped = remapKeyboardCode(e.code, mode);
    e.preventDefault();

    if (e.repeat && (this.pendingPasteKeys.has(e.code) || this.suppressedKeyUps.has(e.code))) {
      return;
    }

    // Sync browser clipboard to macOS immediately before forwarding Cmd+V, while keeping
    // KeyV keydown/keyup strictly ordered even if the user releases V during the async sync.
    if (!e.repeat && mapped === "KeyV" && this.isRemoteCommandHeld() && this.onBeforePaste) {
      this.activeRemappedKeys.set(e.code, mapped);
      const token = this.nextPasteToken++;
      this.pendingPasteKeys.set(e.code, {
        mapped,
        token,
        releaseQueued: false,
        queuedModifierKeyUps: [],
      });
      console.debug("[mirror-input] deferring Cmd+V keydown until clipboard sync completes");
      void this.onBeforePaste().catch(() => false).then((ready) => {
        const pending = this.pendingPasteKeys.get(e.code);
        if (!pending || pending.token !== token) {
          console.debug("[mirror-input] skipping stale or cleared deferred Cmd+V keydown");
          return;
        }
        this.pendingPasteKeys.delete(e.code);
        if (ready === false) {
          this.activeRemappedKeys.delete(e.code);
          if (!pending.releaseQueued) this.suppressedKeyUps.add(e.code);
        } else {
          this.onEvent({ type: "key", code: pending.mapped, pressed: true });
          if (pending.releaseQueued) {
            this.onEvent({ type: "key", code: pending.mapped, pressed: false });
          }
        }
        for (const mod of pending.queuedModifierKeyUps) {
          console.debug("[mirror-input] flushing queued modifier keyup after delayed Cmd+V");
          this.activeRemappedKeys.delete(mod.rawCode);
          this.onEvent({ type: "key", code: mod.mapped, pressed: false });
        }
      });
      return;
    }

    this.activeRemappedKeys.set(e.code, mapped);
    this.onEvent({ type: "key", code: mapped, pressed: true });
  };

  private handleKeyUp = (e: KeyboardEvent): void => {
    if (this.isPaused()) return;
    if (
      LOCAL_IME_SWITCH_CODES.has(e.code) ||
      this.composing ||
      e.isComposing ||
      e.key === "Process" ||
      e.key === "Dead" ||
      e.keyCode === 229
    ) {
      return;
    }

    if (this.suppressedKeyUps.delete(e.code)) {
      e.preventDefault();
      return;
    }

    const pendingPaste = this.pendingPasteKeys.get(e.code);
    if (pendingPaste) {
      pendingPaste.releaseQueued = true;
      this.activeRemappedKeys.delete(e.code);
      e.preventDefault();
      console.debug("[mirror-input] queueing Cmd+V keyup behind deferred keydown");
      return;
    }

    const mapped =
      this.activeRemappedKeys.get(e.code) ?? remapKeyboardCode(e.code, this.getModifierMode());

    const isQueuedPasteModifier =
      isRemoteCommandCode(mapped) || mapped === "ShiftLeft" || mapped === "ShiftRight";
    if (this.pendingPasteKeys.size > 0 && isQueuedPasteModifier) {
      let latestPending:
        | {
            mapped: string;
            token: number;
            releaseQueued: boolean;
            queuedModifierKeyUps: Array<{ rawCode: string; mapped: string }>;
          }
        | undefined;
      for (const entry of this.pendingPasteKeys.values()) {
        if (!latestPending || entry.token > latestPending.token) {
          latestPending = entry;
        }
      }
      if (
        latestPending &&
        !latestPending.queuedModifierKeyUps.some((entry) => entry.mapped === mapped)
      ) {
        latestPending.queuedModifierKeyUps.push({ rawCode: e.code, mapped });
      }
      e.preventDefault();
      console.debug("[mirror-input] queueing modifier keyup behind deferred Cmd+V");
      return;
    }
    this.activeRemappedKeys.delete(e.code);
    e.preventDefault();
    this.onEvent({ type: "key", code: mapped, pressed: false });
  };

  private handleCompositionStart = (): void => {
    this.composing = true;
  };

  private handleCompositionEnd = (e: CompositionEvent): void => {
    this.composing = false;
    const text = typeof e.data === "string" ? e.data : (this.imeInput?.value ?? "");
    if (this.imeInput) {
      this.imeInput.value = "";
    }
    if (this.isPaused() || !text) return;
    this.onEvent({ type: "unicode_text", text });
  };

  private handleImeInput = (): void => {
    if (this.composing || !this.imeInput) {
      return;
    }
    const text = this.imeInput.value;
    this.imeInput.value = "";
    if (this.isPaused() || !text) {
      return;
    }
    this.onEvent({ type: "unicode_text", text });
  };

  private handleBlur = (): void => {
    this.releaseAll();
  };

  private handleFocus = (): void => {
    if (!this.isPaused()) {
      this.focusInputTarget();
      this.onFocusSyncClipboard?.();
    }
  };

  private handleVisibilityChange = (): void => {
    if (document.hidden) {
      this.releaseAll();
    }
  };
}
