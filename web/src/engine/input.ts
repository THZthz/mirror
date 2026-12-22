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
  onEvent: (event: ClientInputEvent) => void;
  isPaused: () => boolean;
}

/**
 * Framework-free DOM input listener for mouse, wheel, keyboard, IME composition, and blur reset.
 */
export class InputCaptureController {
  private readonly canvas: HTMLCanvasElement;
  private readonly onEvent: (event: ClientInputEvent) => void;
  private readonly isPaused: () => boolean;
  private composing = false;
  private attached = false;

  constructor(options: InputCaptureOptions) {
    this.canvas = options.canvas;
    this.onEvent = options.onEvent;
    this.isPaused = options.isPaused;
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
    document.addEventListener("visibilitychange", this.handleVisibilityChange);
  }

  detach(): void {
    if (!this.attached) return;
    this.attached = false;

    this.onEvent({ type: "release_all_modifiers" });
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
    document.removeEventListener("visibilitychange", this.handleVisibilityChange);
  }

  private getPoint(e: PointerEvent): NormalizedPoint {
    return normalizeClientPoint(e.clientX, e.clientY, this.canvas.getBoundingClientRect());
  }

  private handlePointerMove = (e: PointerEvent): void => {
    if (this.isPaused()) return;
    const pt = this.getPoint(e);
    this.onEvent({ type: "mouse_move", x: pt.x, y: pt.y });
  };

  private handlePointerDown = (e: PointerEvent): void => {
    if (this.isPaused()) return;
    e.preventDefault();
    this.canvas.focus();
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
    if (this.isPaused() || this.composing || e.isComposing) return;
    e.preventDefault();
    this.onEvent({ type: "key", code: e.code, pressed: true });
  };

  private handleKeyUp = (e: KeyboardEvent): void => {
    if (this.isPaused() || this.composing || e.isComposing) return;
    e.preventDefault();
    this.onEvent({ type: "key", code: e.code, pressed: false });
  };

  private handleCompositionStart = (): void => {
    this.composing = true;
  };

  private handleCompositionEnd = (e: CompositionEvent): void => {
    this.composing = false;
    if (this.isPaused()) return;
    if (e.data) {
      this.onEvent({ type: "unicode_text", text: e.data });
    }
  };

  private handleBlur = (): void => {
    this.onEvent({ type: "release_all_modifiers" });
  };

  private handleVisibilityChange = (): void => {
    if (document.hidden) {
      this.onEvent({ type: "release_all_modifiers" });
    }
  };
}
