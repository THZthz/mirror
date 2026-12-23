import {
  isRemoteCommandCode,
  remapKeyboardCode,
  type EffectiveModifierMode,
} from "./keymap";
import type { ClientInputEvent } from "./protocol";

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
  onBeforePaste?: () => Promise<void>;
  onFocusSyncClipboard?: () => void;
}

/**
 * Framework-free DOM input listener for mouse, wheel, remapped keyboard, IME composition,
 * paste-triggered clipboard sync, and blur/visibility modifier reset.
 */
export class InputCaptureController {
  private readonly canvas: HTMLCanvasElement;
  private readonly imeInput: HTMLTextAreaElement | null;
  private readonly onEvent: (event: ClientInputEvent) => void;
  private readonly isPaused: () => boolean;
  private readonly getModifierMode: () => EffectiveModifierMode;
  private readonly onBeforePaste?: () => Promise<void>;
  private readonly onFocusSyncClipboard?: () => void;
  private readonly activeRemappedKeys = new Map<string, string>();
  private readonly pendingPasteKeys = new Map<string, { mapped: string; releaseQueued: boolean }>();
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
    window.removeEventListener("keydown", this.handleKeyDown);
    window.removeEventListener("keyup", this.handleKeyUp);
    window.removeEventListener("compositionstart", this.handleCompositionStart);
    window.removeEventListener("compositionend", this.handleCompositionEnd);
    window.removeEventListener("blur", this.handleBlur);
    window.removeEventListener("focus", this.handleFocus);
    document.removeEventListener("visibilitychange", this.handleVisibilityChange);
  }

  releaseAll(): void {
    this.activeRemappedKeys.clear();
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
    // Allow OS IME composition to run inside the hidden textarea without forwarding raw keys.
    if (this.composing || e.isComposing || e.key === "Process" || e.keyCode === 229) {
      return;
    }

    const mode = this.getModifierMode();
    const mapped = remapKeyboardCode(e.code, mode);
    e.preventDefault();

    // Sync browser clipboard to macOS immediately before forwarding Cmd+V, while keeping
    // KeyV keydown/keyup strictly ordered even if the user releases V during the async sync.
    if (!e.repeat && mapped === "KeyV" && this.isRemoteCommandHeld() && this.onBeforePaste) {
      this.activeRemappedKeys.set(e.code, mapped);
      this.pendingPasteKeys.set(e.code, { mapped, releaseQueued: false });
      console.debug("[mirror-input] deferring Cmd+V keydown until clipboard sync completes");
      void this.onBeforePaste().finally(() => {
        const pending = this.pendingPasteKeys.get(e.code);
        if (!pending) {
          console.debug("[mirror-input] skipping deferred Cmd+V keydown after releaseAll");
          return;
        }
        this.pendingPasteKeys.delete(e.code);
        this.onEvent({ type: "key", code: pending.mapped, pressed: true });
        if (pending.releaseQueued) {
          console.debug("[mirror-input] flushing queued Cmd+V keyup after delayed keydown");
          this.onEvent({ type: "key", code: pending.mapped, pressed: false });
        }
      });
      return;
    }

    this.activeRemappedKeys.set(e.code, mapped);
    this.onEvent({ type: "key", code: mapped, pressed: true });
  };

  private handleKeyUp = (e: KeyboardEvent): void => {
    if (this.isPaused()) return;
    if (this.composing || e.isComposing || e.key === "Process" || e.keyCode === 229) {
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
    this.activeRemappedKeys.delete(e.code);
    e.preventDefault();
    this.onEvent({ type: "key", code: mapped, pressed: false });
  };

  private handleCompositionStart = (): void => {
    this.composing = true;
  };

  private handleCompositionEnd = (e: CompositionEvent): void => {
    this.composing = false;
    if (this.imeInput) {
      this.imeInput.value = "";
    }
    if (this.isPaused()) return;
    if (e.data) {
      this.onEvent({ type: "unicode_text", text: e.data });
    }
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
