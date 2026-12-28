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

// Indexed by PointerEvent.button. The buttons mask puts right before middle.
const BUTTON_MASKS = [1, 4, 2, 8, 16, 32];
const MOVE_INTERVAL_MS = 4;
const MOVE_RETRY_MS = 16;

// Windows may identify a synthetic Left Ctrl only on the following AltGraph event.
const ALTGR_PREFIX_WAIT_MS = 30;

const META_CODES = ["MetaLeft", "MetaRight", "OSLeft", "OSRight"];
const MODIFIERS = [
  { flag: "ctrlKey", codes: ["ControlLeft", "ControlRight"] },
  { flag: "altKey", codes: ["AltLeft", "AltRight"] },
  { flag: "metaKey", codes: META_CODES },
  { flag: "shiftKey", codes: ["ShiftLeft", "ShiftRight"] },
] as const;

function modifierGroup(code: string) {
  return MODIFIERS.find(({ codes }) => codes.some((candidate) => code === candidate));
}

function consume(e: KeyboardEvent): void {
  e.preventDefault();
  e.stopImmediatePropagation();
}

interface HeldKey {
  physical: string;
  mapped: string;
  inferred: boolean;
}

type InputOperation =
  | Exclude<ClientInputEvent, { type: "key" | "release_all_modifiers" }>
  | { type: "key"; key: HeldKey; action: "press" | "repeat" | "release" | "paste" | "recover" };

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
  isMoveBackpressured?: () => boolean;
  onCursorActivity?: () => void;
  getModifierMode?: () => EffectiveModifierMode;
  /** Reserve Ctrl+Alt+Shift+K for the local keyboard menu. */
  onToggleKeyboardMenu?: () => void;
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
  private readonly isMoveBackpressured: () => boolean;
  private readonly onCursorActivity: () => void;
  private readonly getModifierMode: () => EffectiveModifierMode;
  private readonly onToggleKeyboardMenu?: () => void;
  private readonly onBeforePaste?: () => Promise<boolean | void>;
  private readonly onFocusSyncClipboard?: () => void;
  // Local dialogs release remote keys but do not interrupt observation of physical sides.
  private readonly observedPhysicalModifiers = new Set<string>();
  // Remote key ownership advances at capture time, even while delivery is waiting for a paste.
  private readonly activeKeys = new Map<string, HeldKey>();
  private pendingControl: { key: HeldKey; timer: ReturnType<typeof setTimeout> } | null = null;
  // Several physical keys can hold the same remote key, including Right Ctrl and Right Win.
  private readonly transmittedKeys = new Map<string, Set<string>>();
  private readonly commandChordKeys = new Set<HeldKey>();
  private readonly suppressedKeyUps = new Set<string>();
  private readonly activePointers = new Map<number, { buttons: number; point: NormalizedPoint }>();
  private moveEvent: "pointerrawupdate" | "pointermove" = "pointermove";
  private canvasRect: DOMRect | null = null;
  private measuredAt = -Infinity;
  private rectObserver: ResizeObserver | null = null;
  private pendingMove: NormalizedPoint | null = null;
  private moveTimer: ReturnType<typeof setTimeout> | null = null;
  private lastMoveAt = -Infinity;
  private readonly queue: InputOperation[] = [];
  private queueGeneration = 0;
  private composing = false;
  private trailingCommit: { text: string } | null = null;
  private attached = false;

  constructor(options: InputCaptureOptions) {
    this.canvas = options.canvas;
    this.imeInput = options.imeInput ?? null;
    this.onEvent = options.onEvent;
    this.isPaused = options.isPaused;
    this.isMoveBackpressured = options.isMoveBackpressured ?? (() => false);
    this.onCursorActivity = options.onCursorActivity ?? (() => {});
    this.getModifierMode = options.getModifierMode ?? (() => "passthrough");
    this.onToggleKeyboardMenu = options.onToggleKeyboardMenu;
    this.onBeforePaste = options.onBeforePaste;
    this.onFocusSyncClipboard = options.onFocusSyncClipboard;
  }

  attach(): void {
    if (this.attached) return;
    this.attached = true;

    this.attachCanvas();
    window.addEventListener("resize", this.invalidateCanvasRect);
    window.addEventListener("scroll", this.invalidateCanvasRect, true);
    document.addEventListener("fullscreenchange", this.invalidateCanvasRect);
    this.imeInput?.addEventListener("input", this.handleImeInput);
    window.addEventListener("keydown", this.handleKeyDown, true);
    window.addEventListener("keyup", this.handleKeyUp, true);
    window.addEventListener("compositionstart", this.handleCompositionStart);
    window.addEventListener("compositionend", this.handleCompositionEnd);
    window.addEventListener("blur", this.loseKeyboardOwnership);
    window.addEventListener("focus", this.handleFocus);
    document.addEventListener("visibilitychange", this.handleVisibilityChange);
    this.focusInputTarget();
  }

  detach(): void {
    if (!this.attached) return;
    this.attached = false;

    this.loseKeyboardOwnership();
    this.detachCanvas();
    window.removeEventListener("resize", this.invalidateCanvasRect);
    window.removeEventListener("scroll", this.invalidateCanvasRect, true);
    document.removeEventListener("fullscreenchange", this.invalidateCanvasRect);
    this.imeInput?.removeEventListener("input", this.handleImeInput);
    window.removeEventListener("keydown", this.handleKeyDown, true);
    window.removeEventListener("keyup", this.handleKeyUp, true);
    window.removeEventListener("compositionstart", this.handleCompositionStart);
    window.removeEventListener("compositionend", this.handleCompositionEnd);
    window.removeEventListener("blur", this.loseKeyboardOwnership);
    window.removeEventListener("focus", this.handleFocus);
    document.removeEventListener("visibilitychange", this.handleVisibilityChange);
  }

  private attachCanvas(): void {
    this.moveEvent = "onpointerrawupdate" in window || "onpointerrawupdate" in this.canvas
      ? "pointerrawupdate" : "pointermove";
    this.canvas.addEventListener(this.moveEvent, this.handlePointerMove);
    this.canvas.addEventListener("pointerenter", this.onCursorActivity);
    this.canvas.addEventListener("mouseenter", this.onCursorActivity);
    if (typeof ResizeObserver !== "undefined") {
      this.rectObserver = new ResizeObserver(this.invalidateCanvasRect);
      this.rectObserver.observe(this.canvas);
    }
    this.canvas.addEventListener("pointerdown", this.handlePointerDown);
    this.canvas.addEventListener("pointerup", this.handlePointerUp);
    this.canvas.addEventListener("pointercancel", this.handlePointerCancel);
    this.canvas.addEventListener("lostpointercapture", this.handlePointerCancel);
    this.canvas.addEventListener("wheel", this.handleWheel, { passive: false });
    this.canvas.addEventListener("contextmenu", this.handleContextMenu);
  }

  private detachCanvas(): void {
    this.cancelMove();
    this.rectObserver?.disconnect();
    this.rectObserver = null;
    this.invalidateCanvasRect();
    this.canvas.removeEventListener(this.moveEvent, this.handlePointerMove);
    this.canvas.removeEventListener("pointerenter", this.onCursorActivity);
    this.canvas.removeEventListener("mouseenter", this.onCursorActivity);
    this.canvas.removeEventListener("pointerdown", this.handlePointerDown);
    this.canvas.removeEventListener("pointerup", this.handlePointerUp);
    this.canvas.removeEventListener("pointercancel", this.handlePointerCancel);
    this.canvas.removeEventListener("lostpointercapture", this.handlePointerCancel);
    this.canvas.removeEventListener("wheel", this.handleWheel);
    this.canvas.removeEventListener("contextmenu", this.handleContextMenu);
  }

  rebindCanvas(nextCanvas: HTMLCanvasElement): void {
    if (nextCanvas === this.canvas) return;
    if (this.attached) {
      for (const id of this.activePointers.keys()) this.releasePointer(id);
      this.detachCanvas();
    }
    this.canvas = nextCanvas;
    if (this.attached) {
      this.attachCanvas();
      this.focusInputTarget();
    }
  }

  releaseAll(): void {
    this.cancelMove();
    this.queueGeneration++;
    this.queue.length = 0;
    this.cancelControlPrefix();
    this.activeKeys.clear();
    this.transmittedKeys.clear();
    this.commandChordKeys.clear();
    this.suppressedKeyUps.clear();
    this.activePointers.clear();
    this.composing = false;
    this.trailingCommit = null;
    if (this.imeInput) {
      this.imeInput.value = "";
    }
    this.onEvent({ type: "release_all_modifiers" });
  }

  releaseIfActive(): void {
    this.cancelMove();
    if (this.queue.length || this.activeKeys.size || this.activePointers.size || this.composing) {
      this.releaseAll();
    }
  }

  private paused(): boolean {
    if (!this.isPaused()) return false;
    this.releaseIfActive();
    return true;
  }

  focusInputTarget(): void {
    if (!this.attached || this.paused()) return;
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

  private invalidateCanvasRect = (): void => {
    this.canvasRect = null;
  };

  private getPoint(e: PointerEvent, buttonEvent = false): NormalizedPoint {
    const now = performance.now();
    if (buttonEvent || !this.canvasRect || now - this.measuredAt >= MOVE_INTERVAL_MS) {
      this.canvasRect = this.canvas.getBoundingClientRect();
      this.measuredAt = now;
    }
    return normalizeClientPoint(e.clientX, e.clientY, this.canvasRect);
  }

  private cancelMove(): void {
    if (this.moveTimer !== null) clearTimeout(this.moveTimer);
    this.moveTimer = null;
    this.pendingMove = null;
    this.lastMoveAt = -Infinity;
  }

  // A button or scroll makes the preceding position mandatory, even on a busy socket.
  private flushMove(): void {
    const point = this.pendingMove;
    if (!point) return;
    this.cancelMove();
    this.lastMoveAt = performance.now();
    this.enqueue({ type: "mouse_move", ...point });
  }

  private dispatchMove = (): void => {
    this.moveTimer = null;
    if (!this.attached || !this.pendingMove || this.paused()) return;
    const remaining = MOVE_INTERVAL_MS - (performance.now() - this.lastMoveAt);
    if (remaining > 0) {
      this.moveTimer = setTimeout(this.dispatchMove, Math.ceil(remaining));
    } else if (this.isMoveBackpressured()) {
      this.moveTimer = setTimeout(this.dispatchMove, MOVE_RETRY_MS);
    } else {
      this.flushMove();
    }
  };

  private cancelControlPrefix(): void {
    if (!this.pendingControl) return;
    clearTimeout(this.pendingControl.timer);
    this.pendingControl = null;
  }

  private flushControlPrefix(): void {
    if (!this.pendingControl) return;
    const { key } = this.pendingControl;
    this.cancelControlPrefix();
    this.queueOrTransmit({ type: "key", key, action: "press" });
  }

  private enqueue(op: InputOperation): void {
    // A real chord or a quick Ctrl tap must retain its order without waiting for the timer.
    this.flushControlPrefix();
    this.queueOrTransmit(op);
  }

  private queueOrTransmit(op: InputOperation): void {
    if (this.queue.length) {
      // Keep only the newest adjacent position behind an asynchronous clipboard transfer.
      if (op.type === "mouse_move" && this.queue.at(-1)?.type === "mouse_move") {
        this.queue[this.queue.length - 1] = op;
      } else {
        this.queue.push(op);
      }
    } else if (op.type === "key" && op.action === "paste") {
      this.queue.push(op);
      void this.drainQueue(this.queueGeneration);
    } else {
      this.transmit(op);
    }
  }

  private async drainQueue(generation: number): Promise<void> {
    // Keep the barrier in the queue while awaiting it. New events append to this same FIFO.
    for (const op of this.queue) {
      if (op.type === "key" && op.action === "paste") {
        let ready: boolean | void;
        try {
          ready = await this.onBeforePaste!();
        } catch {
          ready = false;
        }
        if (generation !== this.queueGeneration || !this.attached || this.paused()) return;
        if (ready === false) continue;
      }
      this.transmit(op);
    }
    this.queue.length = 0;
  }

  private transmit(op: InputOperation): void {
    if (op.type !== "key") {
      this.onEvent(op);
      return;
    }
    const { physical, mapped } = op.key;
    if (op.action === "recover") {
      // A real release may already be queued behind Command. Only recover a press
      // that is still physically outstanding when we reach the end of the chord.
      if (this.activeKeys.get(physical) !== op.key) return;
      this.activeKeys.delete(physical);
      this.suppressedKeyUps.add(physical);
    }
    const pressed = op.action !== "release" && op.action !== "recover";
    // A rejected paste owns its physical press but has no remote repeats or release.
    const owners = this.transmittedKeys.get(mapped);
    if (!pressed) {
      if (!owners?.delete(physical) || owners.size) return;
      this.transmittedKeys.delete(mapped);
    } else if (op.action === "repeat") {
      if (!owners?.has(physical)) return;
    } else if (owners) {
      owners.add(physical);
      return;
    } else {
      this.transmittedKeys.set(mapped, new Set([physical]));
    }
    this.onEvent({ type: "key", code: mapped, pressed });
  }

  private isRemoteCommandHeld(): boolean {
    for (const key of this.activeKeys.values()) {
      if (isRemoteCommandCode(key.mapped)) return true;
    }
    return false;
  }

  private isCommandChordHeld(): boolean {
    // Browsers can omit keyups under physical Meta even when it maps to another key.
    return this.isRemoteCommandHeld() || META_CODES.some((code) => this.activeKeys.has(code));
  }

  private pressKey(physical: string, inferred = false): void {
    const mapped = remapKeyboardCode(physical, this.getModifierMode());
    const key = { physical, mapped, inferred };
    this.suppressedKeyUps.delete(physical);
    this.activeKeys.set(physical, key);
    if (!inferred && physical === "ControlLeft" && mapped === "MetaLeft") {
      const timer = setTimeout(() => {
        if (!this.paused()) this.flushControlPrefix();
      }, ALTGR_PREFIX_WAIT_MS);
      this.pendingControl = { key, timer };
      return;
    }
    if (!modifierGroup(physical) && this.isCommandChordHeld()) {
      this.commandChordKeys.add(key);
    }
    const paste = mapped === "KeyV" && this.isRemoteCommandHeld() && this.onBeforePaste;
    this.enqueue({ type: "key", key, action: paste ? "paste" : "press" });
  }

  private releaseKey(physical: string, synthetic = false): void {
    const key = this.activeKeys.get(physical);
    if (!key) return;
    this.activeKeys.delete(physical);
    this.commandChordKeys.delete(key);
    if (synthetic) {
      this.suppressedKeyUps.add(physical);
      if (this.pendingControl?.key === key) {
        this.cancelControlPrefix();
        return;
      }
    }
    if (this.commandChordKeys.size && !this.isCommandChordHeld()) {
      for (const ordinary of this.commandChordKeys) {
        this.enqueue({ type: "key", key: ordinary, action: "recover" });
      }
      this.commandChordKeys.clear();
    }
    this.enqueue({ type: "key", key, action: "release" });
  }

  private reconcileModifiers(
    e: KeyboardEvent | MouseEvent,
    options: { altGraph?: boolean; inferCtrl?: boolean } = {},
  ): void {
    const { altGraph = e.getModifierState?.("AltGraph"), inferCtrl = true } = options;
    // Never infer Cmd or Option from AltGraph's synthetic Ctrl and Alt flags.
    for (const { flag, codes } of MODIFIERS) {
      if (e[flag] === false || (altGraph && (flag === "ctrlKey" || flag === "altKey"))) {
        for (const code of codes) {
          if (e[flag] === false) this.observedPhysicalModifiers.delete(code);
          this.releaseKey(code, true);
        }
      }
    }
    for (const { flag, codes } of MODIFIERS) {
      if (!inferCtrl && flag === "ctrlKey") continue;
      if (altGraph && (flag === "ctrlKey" || flag === "altKey")) continue;
      if (e[flag] && !codes.some((code) => this.activeKeys.has(code))) {
        const observed = codes.find((code) => this.observedPhysicalModifiers.has(code));
        this.pressKey(observed ?? codes[0], !observed);
      }
    }
  }

  private handlePointerMove = (event: Event): void => {
    this.onCursorActivity();
    if (this.paused()) return;
    const e = event as PointerEvent;
    const pointer = this.activePointers.get(e.pointerId);
    const buttonChange = pointer !== undefined && e.buttons !== undefined && e.buttons !== pointer.buttons;
    const point = this.getPoint(e, buttonChange);
    if (pointer) {
      pointer.point = point;
      if (buttonChange) {
        this.flushMove();
        this.reconcileModifiers(e);
        this.setPointerButtons(e.pointerId, e.buttons, point);
      }
    }
    this.pendingMove = point;
    if (this.moveTimer === null) this.dispatchMove();
  };

  private handlePointerDown = (e: PointerEvent): void => {
    if (this.paused()) return;
    e.preventDefault();
    this.flushMove();
    this.positionImeInput(e.clientX, e.clientY);
    this.focusInputTarget();
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events without active pointer IDs.
    }
    this.reconcileModifiers(e);
    this.setPointerButtons(e.pointerId, e.buttons || BUTTON_MASKS[e.button], this.getPoint(e, true));
  };

  private setPointerButtons(pointerId: number, buttons: number, point: NormalizedPoint): void {
    const previous = this.activePointers.get(pointerId)?.buttons ?? 0;
    const changed = previous ^ buttons;
    if (buttons) this.activePointers.set(pointerId, { buttons, point });
    else this.activePointers.delete(pointerId);
    for (const [button, mask] of BUTTON_MASKS.entries()) {
      if (changed & mask) {
        this.enqueue({ type: "mouse_button", button, pressed: !!(buttons & mask), ...point });
      }
    }
  }

  private releasePointer(pointerId: number, point?: NormalizedPoint): void {
    const held = this.activePointers.get(pointerId);
    if (held) {
      this.flushMove();
      this.setPointerButtons(pointerId, 0, point ?? held.point);
    }
  }

  private handlePointerUp = (e: PointerEvent): void => {
    if (this.paused() || !this.activePointers.has(e.pointerId)) return;
    e.preventDefault();
    this.flushMove();
    this.reconcileModifiers(e);
    this.releasePointer(e.pointerId, this.getPoint(e, true));
  };

  private handlePointerCancel = (e: PointerEvent): void => {
    if (!this.paused()) this.releasePointer(e.pointerId);
  };

  private handleWheel = (e: WheelEvent): void => {
    if (this.paused()) return;
    e.preventDefault();
    this.flushMove();
    // A trackpad pinch reports ctrlKey without a physical Ctrl press or release.
    this.reconcileModifiers(e, { inferCtrl: false });
    const factor = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 120 : 1;
    this.enqueue({ type: "mouse_wheel", dx: e.deltaX * factor, dy: e.deltaY * factor });
  };

  private handleContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
  };

  private isLocalTarget(target: EventTarget | null): boolean {
    if (
      !target ||
      target === this.canvas ||
      target === this.imeInput ||
      target === document.body ||
      target === document.documentElement
    ) return false;
    const element = target as HTMLElement;
    return (
      element.isContentEditable ||
      element.tabIndex >= 0 ||
      /^(BUTTON|INPUT|TEXTAREA|SELECT|OPTION|A|SUMMARY)$/i.test(element.tagName) ||
      !!element.closest?.("button, input, textarea, select, a[href], [contenteditable], [tabindex], [role]")
    );
  }

  private handleKeyDown = (e: KeyboardEvent): void => {
    const modifier = modifierGroup(e.code);
    const altGraph = e.key === "AltGraph" || !!e.getModifierState?.("AltGraph");
    if (modifier) this.observedPhysicalModifiers.add(e.code);
    // The synthetic Left Ctrl prefix may have no matching physical keyup.
    if (altGraph) this.observedPhysicalModifiers.delete("ControlLeft");
    if (this.paused()) return;
    if (e.defaultPrevented || this.isLocalTarget(e.target)) {
      if (!e.repeat) this.suppressedKeyUps.delete(e.code);
      return;
    }
    if (
      LOCAL_IME_SWITCH_CODES.has(e.code) ||
      this.composing ||
      e.isComposing ||
      e.key === "Process" ||
      e.key === "Dead" ||
      e.keyCode === 229
    ) return;

    consume(e);
    const held = this.activeKeys.get(e.code);
    // Once focus returns to the hidden textarea, a repeat from a local control
    // would otherwise insert text (for example Enter after closing Settings).
    if (e.repeat && !held && !this.suppressedKeyUps.has(e.code)) return;
    this.trailingCommit = null;
    this.suppressedKeyUps.delete(e.code);

    if (
      this.onToggleKeyboardMenu && !e.repeat && e.code === "KeyK" &&
      e.ctrlKey && e.altKey && e.shiftKey && !e.metaKey && !altGraph
    ) {
      this.onToggleKeyboardMenu();
      // Opening the menu may already have synchronously released the remote input.
      this.releaseIfActive();
      return;
    }
    const altGraphModifier = altGraph && (modifier?.flag === "ctrlKey" || modifier?.flag === "altKey");
    if (!modifier || altGraphModifier) this.reconcileModifiers(e, { altGraph });
    if (altGraphModifier) {
      this.suppressedKeyUps.add(e.code);
      return;
    }

    const printableAltGr = altGraph && e.key && Array.from(e.key).length === 1;
    const plainText = !e.ctrlKey && !e.altKey && !e.metaKey && !this.isRemoteCommandHeld();
    if (printableAltGr || ((altGraph || plainText) && isDirectUnicodeKey(e.key))) {
      if (held) this.releaseKey(e.code);
      this.suppressedKeyUps.add(e.code);
      if (this.imeInput) this.imeInput.value = "";
      this.enqueue({ type: "unicode_text", text: e.key });
      return;
    }

    if (e.repeat) {
      if (held && this.activeKeys.has(e.code)) {
        this.enqueue({ type: "key", key: held, action: "repeat" });
      }
      return;
    }
    if (held) {
      if (modifier) {
        held.inferred = false;
        return;
      }
      this.releaseKey(e.code);
    }
    this.pressKey(e.code);
  };

  private handleKeyUp = (e: KeyboardEvent): void => {
    this.observedPhysicalModifiers.delete(e.code);
    if (this.paused()) return;
    const modifier = modifierGroup(e.code);
    // Only the inferred side is ambiguous. Observed sides own their individual keyups.
    const inferred = modifier && e[modifier.flag] === false
      ? modifier.codes.find((code) => this.activeKeys.get(code)?.inferred)
      : undefined;
    if (!this.activeKeys.has(e.code) && !inferred) {
      if (this.suppressedKeyUps.delete(e.code)) consume(e);
      return;
    }

    // The matching press owns this release even if focus moved or composition started.
    consume(e);
    if (!modifier && !this.composing && !e.isComposing && !this.isLocalTarget(e.target)) {
      this.reconcileModifiers(e);
    }
    this.releaseKey(e.code);
    if (inferred && inferred !== e.code) this.releaseKey(inferred);
    this.suppressedKeyUps.delete(e.code);
  };

  private acceptsImeInput(): boolean {
    return !this.paused() && !document.hidden && document.hasFocus?.() !== false;
  }

  private handleCompositionStart = (e: CompositionEvent): void => {
    if (!this.acceptsImeInput() || this.isLocalTarget(e.target)) return;
    this.trailingCommit = null;
    this.composing = true;
  };

  private handleCompositionEnd = (e: CompositionEvent): void => {
    const started = this.composing;
    this.composing = false;
    if (this.isLocalTarget(e.target)) return;
    const text = typeof e.data === "string" ? e.data : (this.imeInput?.value ?? "");
    if (this.imeInput) this.imeInput.value = "";
    if (!text) return;
    // Some IMEs refill the textarea and dispatch input in the same commit task.
    const commit = { text };
    this.trailingCommit = commit;
    setTimeout(() => {
      if (this.trailingCommit === commit) this.trailingCommit = null;
    }, 0);
    if (started && this.acceptsImeInput()) this.enqueue({ type: "unicode_text", text });
  };

  private handleImeInput = (e: Event): void => {
    if (this.composing || !this.imeInput) return;
    const text = this.imeInput.value;
    this.imeInput.value = "";
    if ("isComposing" in e && e.isComposing) return;
    const duplicate = text === this.trailingCommit?.text;
    this.trailingCommit = null;
    if (!this.acceptsImeInput() || !text || duplicate) return;
    this.enqueue({ type: "unicode_text", text });
  };

  private loseKeyboardOwnership = (): void => {
    this.observedPhysicalModifiers.clear();
    this.releaseAll();
  };

  private handleFocus = (): void => {
    this.onCursorActivity();
    if (!this.paused()) {
      this.focusInputTarget();
      this.onFocusSyncClipboard?.();
    }
  };

  private handleVisibilityChange = (): void => {
    if (document.hidden) this.loseKeyboardOwnership();
    else this.onCursorActivity();
  };
}
