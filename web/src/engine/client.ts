import { MirrorVideoDecoder, type ProbedVideoCapabilities } from "./decoder";
import { InputCaptureController } from "./input";
import type { EffectiveModifierMode } from "./keymap";
import {
  COMMON_HEADER_LEN,
  CSS_CURSORS,
  CURSOR_CACHE_SIZE,
  decodeServerMessage,
  encodeAttachVideoChannel,
  encodeClientCapabilities,
  encodeClipboardText,
  encodeDecodeAck,
  encodeHeartbeatPing,
  encodeHeartbeatPong,
  encodeInputEvent,
  encodeKeyFrameRequest,
  encodeSelectDisplay,
  encodeSetConnectionProfile,
  encodeSetCursorMode,
  encodeSetTargetFps,
  encodeSetQualityPreset,
  encodeSetResolutionScale,
  type CodecPreferenceWire,
  type ConnectionProfile,
  type CursorMode,
  type CursorShape,
  type TargetFps,
  type DisplayListPacket,
  type QualityPresetWire,
  type ResolutionScaleWire,
  type StreamInfoPacket,
  type VideoCodecWire,
} from "./protocol";
import {
  Canvas2DVideoRenderer,
  DEFAULT_RENDERER_OPTIONS,
  renderDiagnosticsEqual,
  WebGpuVideoRenderer,
  type RenderDiagnostics,
  type RendererOptions,
  type VideoRenderer,
} from "./renderer";

export type TransportMode = "dual-ws" | "single-ws";

export interface PipelineStats {
  transportMode: TransportMode | null;
  connectionProfile: ConnectionProfile;
  targetFps: number;
  capturePixelFormat: string;
  activeBitrateKbps: number;
  activeMaxBitrateKbps: number;
  encodeMs: number;
  queueMs: number;
  decodeMs: number;
  renderMs: number;
  skippedPresentations: number;
}

export const DEFAULT_PIPELINE_STATS: Readonly<PipelineStats> = {
  transportMode: null,
  connectionProfile: "tunnel",
  targetFps: 60,
  capturePixelFormat: "pending",
  activeBitrateKbps: 9000,
  activeMaxBitrateKbps: 17000,
  encodeMs: 0,
  queueMs: 0,
  decodeMs: 0,
  renderMs: 0,
  skippedPresentations: 0,
};

export interface ClientStatsSnapshot extends PipelineStats {
  fps: number;
  bitrateKbps: number;
  targetBitrateKbps: number;
  rxKbps: number;
  txKbps: number;
  totalRxBytes: number;
  totalTxBytes: number;
  rttMs: number;
  droppedFrames: number;
  width: number;
  height: number;
  codec: string;
  videoCodec: VideoCodecWire;
}

export type ClientCapabilitiesSnapshot = ProbedVideoCapabilities;

export interface MirrorClientOptions {
  canvas: HTMLCanvasElement;
  imeInput?: HTMLTextAreaElement | null;
  wsUrl?: string;
  initialCodecPreference?: CodecPreferenceWire;
  initialCursorMode?: CursorMode;
  onCursorChange?: (cursor: string) => void;
  initialRendererOptions?: Partial<RendererOptions>;
  isInputPaused: () => boolean;
  getModifierMode?: () => EffectiveModifierMode;
  onToggleKeyboardMenu?: () => void;
  onConnected?: () => void;
  onReconnecting?: (attempt: number, delayMs: number, reason: string) => void;
  onDisconnected?: (reason: string) => void;
  onStats?: (stats: ClientStatsSnapshot) => void;
  onPipelineMetrics?: (stats: PipelineStats) => void;
  onStreamInfo?: (info: StreamInfoPacket) => void;
  onDisplayList?: (list: DisplayListPacket) => void;
  onCapabilitiesProbed?: (caps: ClientCapabilitiesSnapshot) => void;
  onRenderDiagnostics?: (diagnostics: RenderDiagnostics) => void;
  onCanvasFallbackRequired?: (reason: string) => void;
  onRemoteClipboard?: (text: string) => void;
  onRemoteClipboardImage?: (info: { imageId: string; byteLen: number }) => void;
}

type ClipboardSyncResult = "sent" | "skipped" | "failed";

const STATS_INTERVAL_MS = 500;
const HEARTBEAT_PING_INTERVAL_MS = 2_000;
const VIDEO_DEADLINES_MS = {
  offer: 6_000,
  attach: 5_000,
  // Content discovery plus startup attempts for the available capture pixel formats.
  firstFrame: 60_000,
} as const;
const CONTROL_CLOSE_GRACE_MS = 500;
const MOVE_BACKPRESSURE_BYTES = 64 * 1024;

const PASTE_SYNC_TIMEOUT_MS = 1500;
const MAX_CLIPBOARD_TEXT_BYTES = 1024 * 1024;
const MAX_CLIPBOARD_IMAGE_BYTES = 16 * 1024 * 1024;
const HEVC422_BACKPRESSURE_WINDOW_MS = 15_000;
const HEVC422_BACKPRESSURE_THRESHOLD = 3;
const IDLE_REFRESH_DELAY_MS = 150;

export const RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000] as const;

function cursorCss({ pngBytes, hotspotX, hotspotY }: CursorShape): string {
  let binary = "";
  for (let i = 0; i < pngBytes.length; i += 8192) {
    binary += String.fromCharCode(...pngBytes.subarray(i, i + 8192));
  }
  return `url("data:image/png;base64,${btoa(binary)}") ${hotspotX} ${hotspotY}, default`;
}

// The responder echoes the opaque heartbeat value. Local pings use monotonic microseconds.
function heartbeatTimestampUs(): bigint {
  return BigInt(Math.round(performance.now() * 1000));
}

// Individual render submissions can be shorter than a browser timer tick.
function smoothDuration(previous: number, sample: number): number {
  return previous > 0 ? previous + (sample - previous) / 8 : sample;
}

// Level-only refinements can be applied at the next decoder reset. Keep all profile
// and constraint bytes, including the HEVC chroma and bit-depth constraints.
function codecFormat(codec: string): string {
  return codec.toLowerCase()
    .replace(/^(hvc1\.[^.]+\.[^.]+\.[lh])\d+/, "$1")
    .replace(/^(avc1\.[\da-f]{4})[\da-f]{2}$/, "$1");
}

export function shouldAutoReconnect(code: number, reason: string, userClosed: boolean): boolean {
  if (userClosed || code === 1000) return false;
  const lower = reason.toLowerCase();
  if (
    code === 1008 ||
    code === 4001 ||
    code === 4003 ||
    lower.includes("auth") ||
    lower.includes("unauthorized") ||
    lower.includes("forbidden") ||
    lower.includes("permission") ||
    lower.includes("declined") ||
    lower.includes("screen recording")
  ) {
    return false;
  }
  return true;
}

/**
 * Framework-free streaming session client driving binary WSS, WebCodecs video decoding,
 * WebGPU/Canvas2D rendering with physical-pixel alignment, capability negotiation,
 * clipboard sync, and raw input/IME capture.
 */
export class MirrorClient {
  private readonly options: MirrorClientOptions;
  private canvas: HTMLCanvasElement;
  private renderer: VideoRenderer;
  private rendererOptions: RendererOptions;
  private rendererReady = false;
  private rendererInitPromise: Promise<void> | null = null;
  private pendingStreamInfo: StreamInfoPacket | null = null;
  private lastEmittedDiagnostics: RenderDiagnostics | null = null;

  private readonly decoder: MirrorVideoDecoder;
  private readonly inputCapture: InputCaptureController;
  // All client traffic except the video attachment uses the control (or shared) socket.
  private ws: WebSocket | null = null;
  private videoWs: WebSocket | null = null;
  private videoTimer: number | null = null;
  private videoDeadline: keyof typeof VIDEO_DEADLINES_MS | null = null;
  private offerRevoked = false;
  private previousViewer: string | null = null;
  private cursorMode: CursorMode;
  private activeCursor = "default";
  private lastVisibleCursor = "default";
  private readonly cursorShapes = new Map<bigint, string>();
  // Async clipboard and codec work belongs to one viewer registration.
  private connection = new AbortController();
  private viewerId = "";
  private statsTimer: number | null = null;
  private pingTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private idleRefreshTimer: number | null = null;
  private reconnectAttempt = 0;
  private closed = false;

  private containerResizeObserver: ResizeObserver | null = null;
  private canvasPixelResizeObserver: ResizeObserver | null = null;
  private dprMediaQuery: MediaQueryList | null = null;
  private dprChangeListener: (() => void) | null = null;
  private hasObservedDevicePixels = false;
  private lastPhysicalWidth = 0;
  private lastPhysicalHeight = 0;

  private framesInWindow = 0;
  private bytesInWindow = 0;
  private rxBytesInWindow = 0;
  private txBytesInWindow = 0;
  private totalRxBytes = 0;
  private totalTxBytes = 0;
  private droppedFrames = 0;
  private rttMs = 0;
  private width = 0;
  private height = 0;
  private pipeline = { ...DEFAULT_PIPELINE_STATS };
  private codecString = "avc1.640033";
  private videoCodec: VideoCodecWire = "h264";
  private lastStatsAt = 0;

  private probedCaps: ClientCapabilitiesSnapshot = {
    h264: true,
    hevc420: false,
    hevc422: false,
    hevcMain10: false,
    hevc444TenBit: false,
    hevc444EightBit: false,
  };
  private hasAnnouncedCapabilities = false;
  private readonly videoProbeCache = new Map<string, Promise<ProbedVideoCapabilities>>();
  private lastProbedResolutionKey: string | null = null;
  private probeGeneration = 0;
  private readonly permanentlyDisabledCodecs = new Set<keyof ProbedVideoCapabilities>();
  private hevc422BackpressureTimestamps: number[] = [];
  private preferredCodec: CodecPreferenceWire;
  private consecutiveDecodeErrors = 0;
  private h264HardwareAcceleration: HardwareAcceleration = "prefer-hardware";
  private lastConfirmedBrowserText: string | null = null;
  private lastConfirmedBrowserImage: string | null = null;
  private lastSyncedToHostText: string | null = null;
  private lastSyncedImageFingerprint: string | null = null;
  private remoteAuthoritative = false;
  private announcedClipboardText: string | null = null;
  private clipboardRevision = 0;
  private clipboardSyncOpId = 0;
  private clipboardSync: AbortController | null = null;
  private readonly pendingAckSeqs = new Map<number, { seq: number; timestampUs: bigint; submittedAt: number }>();

  constructor(options: MirrorClientOptions) {
    this.options = options;
    this.canvas = options.canvas;
    this.preferredCodec = options.initialCodecPreference ?? "auto";
    this.cursorMode = options.initialCursorMode ?? "local";
    this.rendererOptions = {
      ...DEFAULT_RENDERER_OPTIONS,
      ...options.initialRendererOptions,
    };

    this.renderer = this.createRenderer(WebGpuVideoRenderer.isSupported());
    this.decoder = new MirrorVideoDecoder(this.renderer, {
      onQueueReset: (keyframeTimestamp) => this.retirePendingFrames(keyframeTimestamp),
      onFrameSkipped: (timestampUs, decodedAt) => {
        this.consecutiveDecodeErrors = 0;
        this.pipeline.skippedPresentations++;
        this.acknowledgeFrame(timestampUs, decodedAt, true);
        this.scheduleIdleRefresh();
      },
      onFrameRendered: (width, height, timestampUs, decodedAt, renderMs, pressure) => {
        this.consecutiveDecodeErrors = 0;
        this.framesInWindow += 1;
        this.clearIdleRefreshTimer();
        const sizeChanged = this.width !== width || this.height !== height;
        this.width = width;
        this.height = height;
        if (sizeChanged) {
          this.syncCanvasLayout();
        }
        this.emitDiagnosticsIfChanged();
        this.acknowledgeFrame(timestampUs, decodedAt, pressure, renderMs);
      },
      onError: () => {
        this.retirePendingFrames();
        this.droppedFrames += 1;
        this.consecutiveDecodeErrors += 1;
        if (this.videoCodec === "hevc_444" ||
            (this.consecutiveDecodeErrors >= 3 && this.videoCodec !== "h264")) {
          this.downgradeCodec(this.videoCodec);
          return;
        }
        // On software-only browsers (e.g. --disable-gpu), hardware H.264 fails immediately;
        // retry once with "no-preference" so software H.264 decoding can proceed.
        if (this.videoCodec === "h264" && this.h264HardwareAcceleration === "prefer-hardware") {
          console.warn(
            "[mirror-engine] H.264 prefer-hardware decode failed; retrying with no-preference",
          );
          this.h264HardwareAcceleration = "no-preference";
          this.configureDecoderWithFallback({
            codec: this.videoCodec,
            scaleFactor: 1,
            width: this.width,
            height: this.height,
            fps: this.pipeline.targetFps,
            bitrateKbps: this.pipeline.activeBitrateKbps,
            maxBitrateKbps: this.pipeline.activeMaxBitrateKbps,
            codecString: this.codecString,
          });
          this.requestKeyframe();
          return;
        }
        // Prevent an infinite synchronous reconfigure loop if the browser cannot decode at all.
        if (this.consecutiveDecodeErrors >= 6) {
          return;
        }
        this.decoder.reconfigure();
        this.requestKeyframe();
      },
    });

    this.inputCapture = new InputCaptureController({
      canvas: this.canvas,
      imeInput: options.imeInput,
      isPaused: options.isInputPaused,
      isMoveBackpressured: () => (this.ws?.bufferedAmount ?? 0) > MOVE_BACKPRESSURE_BYTES,
      onCursorActivity: () => this.restoreLocalCursor(),
      getModifierMode: options.getModifierMode,
      onToggleKeyboardMenu: options.onToggleKeyboardMenu,
      onEvent: (event) => {
        if (event.type === "release_all_modifiers") this.cancelClipboardSync();
        this.sendBinary(encodeInputEvent(event));
      },
      onBeforePaste: () => this.prepareForPaste(),
      onFocusSyncClipboard: () => {
        void this.syncClipboardFromBrowser();
      },
    });

    if (!this.rendererReady) {
      void this.ensureRendererInitialized();
    }
  }

  private createRenderer(useGpu: boolean): VideoRenderer {
    this.rendererReady = !useGpu;
    this.rendererInitPromise = useGpu ? null : Promise.resolve();
    if (!useGpu) return new Canvas2DVideoRenderer(this.canvas, this.rendererOptions);

    const renderer = new WebGpuVideoRenderer(this.canvas, {
      initialOptions: this.rendererOptions,
      onDeviceRecovered: () => {
        if (this.closed || this.renderer !== renderer) return;
        this.restoreLocalCursor();
        this.syncCanvasLayout();
        this.emitDiagnosticsIfChanged();
        this.clearIdleRefreshTimer();
        this.requestKeyframe();
      },
      onFatalLoss: (reason) => {
        if (this.renderer === renderer) this.handleWebGpuFatalLoss(reason);
      },
    });
    return renderer;
  }

  connect(): void {
    if (this.closed) {
      this.renderer = this.createRenderer(this.renderer.backend === "webgpu");
      this.decoder.setRenderer(this.renderer);
    }
    this.previousViewer = null;
    this.openSession("dual-ws");
  }

  private endpoint(channel: "control" | "video" | "single"): string {
    const url = new URL(this.options.wsUrl ?? defaultWebSocketUrl(), globalThis.location?.href);
    const base = url.pathname.replace(/\/control\/?$/, "").replace(/\/$/, "");
    url.pathname = channel === "single" ? base : `${base}/${channel}`;
    if (channel === "video") url.search = "";
    else {
      url.searchParams.set("viewer", this.viewerId);
      if (this.previousViewer) url.searchParams.set("previous", this.previousViewer);
    }
    return url.href;
  }

  private openSession(mode: TransportMode): void {
    this.clearReconnectTimer();
    this.abortConnection();
    if (this.ws) {
      this.stopTimers();
      this.inputCapture.detach();
      this.closeSockets("client reconnect");
      this.decoder.close();
      this.pendingStreamInfo = null;
    }
    this.connection = new AbortController();
    this.viewerId = crypto.randomUUID();
    this.offerRevoked = false;
    this.closed = false;
    if (!this.rendererReady) {
      void this.ensureRendererInitialized();
    }
    this.attachCanvasObservers();
    this.syncCanvasLayout();

    const dual = mode === "dual-ws";
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.endpoint(dual ? "control" : "single"));
    } catch {
      if (dual) return this.openSession("single-ws");
      this.sessionClosed(1006, "WebSocket unavailable");
      return;
    }
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    let opened = false;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      opened = true;
      this.previousViewer = this.viewerId;
      console.info("[mirror-engine] WebSocket connected", { mode });
      this.clearReconnectTimer();
      this.hasAnnouncedCapabilities = false;
      this.lastProbedResolutionKey = null;
      this.pendingStreamInfo = null;
      this.hevc422BackpressureTimestamps = [];
      this.framesInWindow = 0;
      this.bytesInWindow = 0;
      this.rxBytesInWindow = 0;
      this.txBytesInWindow = 0;
      this.rttMs = 0;
      this.pendingAckSeqs.clear();
      this.pipeline = { ...DEFAULT_PIPELINE_STATS, transportMode: dual ? null : mode };
      this.decoder.setConnectionProfile(this.pipeline.connectionProfile);
      this.lastStatsAt = performance.now();
      this.sendBinary(encodeSetCursorMode(this.cursorMode));
      this.inputCapture.attach();
      this.startTimers();
      void this.ensureCapabilitiesProbedForResolution(this.width, this.height);
      this.emitDiagnosticsIfChanged();
      if (dual) this.waitForVideo("offer");
      this.options.onPipelineMetrics?.({ ...this.pipeline });
      this.options.onConnected?.();
    };

    ws.onmessage = (event) => {
      if (this.ws === ws && event.data instanceof ArrayBuffer) {
        this.handleBinaryMessage(event.data, dual ? "control" : "single");
      }
    };

    ws.onclose = (event) => {
      if (this.ws !== ws) return;
      // Browsers hide HTTP upgrade status and report a failed handshake as an abnormal close.
      if (this.offerRevoked && event.code !== 1000) {
        this.sessionClosed(1008, "Video offer revoked");
        return;
      }
      if (dual && (!opened || this.videoDeadline === "attach") &&
          shouldAutoReconnect(event.code, event.reason, this.closed)) {
        this.openSession("single-ws");
        return;
      }
      this.sessionClosed(event.code, event.reason);
    };
  }

  private waitForVideo(deadline: keyof typeof VIDEO_DEADLINES_MS): void {
    this.clearVideoTimer();
    this.videoDeadline = deadline;
    const control = this.ws;
    const timer = window.setTimeout(() => {
      if (this.ws !== control || this.videoTimer !== timer) return;
      if (deadline === "firstFrame") {
        this.sessionClosed(1011, "Timed out waiting for the first frame");
      } else {
        this.openSession("single-ws");
      }
    }, VIDEO_DEADLINES_MS[deadline]);
    this.videoTimer = timer;
  }

  private videoFailed(code: number, reason: string): void {
    const control = this.ws;
    if (!control) return;
    const attaching = this.videoDeadline === "attach";
    this.offerRevoked = code === 1008 && /revoked|superseded|video attachment rejected/i.test(reason);
    // Keep the control handler installed while the supervisor reports ownership or failure.
    this.clearVideoTimer();
    if (attaching) this.videoDeadline = "attach";
    const timer = window.setTimeout(() => {
      if (this.ws !== control || this.videoTimer !== timer) return;
      if (attaching && !this.offerRevoked && (code === 1008 || shouldAutoReconnect(code, reason, this.closed))) {
        this.openSession("single-ws");
      } else {
        this.sessionClosed(code, reason);
      }
    }, CONTROL_CLOSE_GRACE_MS);
    this.videoTimer = timer;
  }

  private clearVideoTimer(): void {
    this.videoDeadline = null;
    if (this.videoTimer !== null) {
      window.clearTimeout(this.videoTimer);
      this.videoTimer = null;
    }
  }

  private attachVideo(token: Uint8Array): void {
    if (!this.ws || this.videoWs || this.videoDeadline !== "offer") return;
    this.waitForVideo("attach");
    let video: WebSocket;
    try {
      video = new WebSocket(this.endpoint("video"));
    } catch {
      this.videoFailed(1006, "Video socket unavailable");
      return;
    }
    video.binaryType = "arraybuffer";
    this.videoWs = video;
    video.onopen = () => {
      if (this.videoWs !== video) return;
      video.onopen = null;
      const packet = encodeAttachVideoChannel(token);
      try {
        video.send(packet);
        this.txBytesInWindow += packet.byteLength;
        this.totalTxBytes += packet.byteLength;
      } catch {
        this.videoFailed(1006, "Video attachment failed");
      }
    };
    video.onmessage = (event) => {
      if (this.videoWs === video && event.data instanceof ArrayBuffer) {
        this.handleBinaryMessage(event.data, "video");
      }
    };
    video.onclose = (event) => {
      if (this.videoWs !== video) return;
      this.videoWs = null;
      if (event.code === 1000) {
        this.sessionClosed(event.code, event.reason);
      } else {
        this.videoFailed(event.code, event.reason);
      }
    };
  }

  private closeSockets(reason: string): void {
    this.clearVideoTimer();
    const sockets = [this.ws, this.videoWs];
    this.ws = null;
    this.videoWs = null;
    for (const socket of sockets) {
      if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
        socket.close(1000, reason);
      }
    }
  }

  private sessionClosed(code: number, reason: string): void {
    this.closeSockets("peer disconnected");
    this.abortConnection();
    this.stopTimers();
    this.detachCanvasObservers();
    this.inputCapture.detach();
    this.decoder.close();
    this.pendingStreamInfo = null;
    if (this.closed) return;
    const displayReason = reason ? `${reason} (code ${code})` : `closed (code ${code})`;
    if (shouldAutoReconnect(code, reason, this.closed) && this.reconnectAttempt < RECONNECT_BACKOFF_MS.length) {
      const delayMs = RECONNECT_BACKOFF_MS[this.reconnectAttempt++];
      this.clearReconnectTimer();
      this.reconnectTimer = window.setTimeout(() => {
        this.reconnectTimer = null;
        if (!this.closed) this.openSession("dual-ws");
      }, delayMs);
      this.options.onReconnecting?.(this.reconnectAttempt, delayMs, displayReason);
      return;
    }
    this.options.onDisconnected?.(displayReason);
  }

  setCursorMode(mode: CursorMode): void {
    if (mode === this.cursorMode) return;
    this.cursorMode = mode;
    this.updateCursor("default");
    this.sendBinary(encodeSetCursorMode(mode));
  }

  private updateCursor(cursor: string): void {
    if (this.activeCursor === cursor) return;
    this.activeCursor = cursor;
    if (cursor !== "none") this.lastVisibleCursor = cursor;
    this.options.onCursorChange?.(cursor);
  }

  // An unchanged host snapshot won't be sent again, even after a stream restart.
  private restoreLocalCursor(): void {
    if (this.cursorMode === "local" && this.activeCursor === "none") {
      this.updateCursor(this.lastVisibleCursor);
    }
  }

  private cacheCursor(id: bigint, css: string): void {
    this.cursorShapes.delete(id);
    this.cursorShapes.set(id, css);
    if (this.cursorShapes.size > CURSOR_CACHE_SIZE) {
      const oldest = this.cursorShapes.keys().next().value;
      if (oldest !== undefined) this.cursorShapes.delete(oldest);
    }
  }

  setConnectionProfile(profile: ConnectionProfile): void {
    this.decoder.setConnectionProfile(profile);
    this.sendBinary(encodeSetConnectionProfile(profile));
  }

  setTargetFps(fps: TargetFps): void {
    this.sendBinary(encodeSetTargetFps(fps));
  }

  setQualityPreset(preset: QualityPresetWire): void {
    this.sendBinary(encodeSetQualityPreset(preset));
  }

  setResolutionScale(scale: ResolutionScaleWire): void {
    this.sendBinary(encodeSetResolutionScale(scale));
  }

  setCodecPreference(pref: CodecPreferenceWire): void {
    this.preferredCodec = pref;
    this.sendCapabilities();
  }

  selectDisplay(displayId: number): void {
    this.sendBinary(encodeSelectDisplay(displayId));
  }

  setRendererOptions(opts: Partial<RendererOptions>): void {
    const prevScalingMode = this.rendererOptions.scalingMode;
    const enableCas = this.rendererOptions.casSharpness === 0 &&
      this.renderer.getDiagnostics().mode === "webgpu-direct";
    let scalingModeChanged = false;
    if (opts.scalingMode !== undefined) {
      scalingModeChanged = opts.scalingMode !== prevScalingMode;
      this.rendererOptions.scalingMode = opts.scalingMode;
    }
    if (opts.casSharpness !== undefined && Number.isFinite(opts.casSharpness)) {
      this.rendererOptions.casSharpness = Math.min(1, Math.max(0, opts.casSharpness));
    }
    this.renderer.setOptions(this.rendererOptions);
    this.renderer.rerenderLastFrame();
    this.emitDiagnosticsIfChanged();

    // Direct draws have no retained resampled texture for sharpening a stationary desktop.
    if (
      (scalingModeChanged || (enableCas && this.rendererOptions.casSharpness > 0)) &&
      this.renderer.backend === "webgpu" &&
      this.rendererReady &&
      !this.closed &&
      this.ws &&
      this.ws.readyState === WebSocket.OPEN
    ) {
      this.requestKeyframe();
    }
  }

  rerenderLastFrame(): boolean {
    return this.renderer.rerenderLastFrame();
  }

  getRenderDiagnostics(): RenderDiagnostics {
    return this.renderer.getDiagnostics();
  }

  /**
   * Rebinds the rendering pipeline, ResizeObserver, and input listeners to a fresh <canvas>
   * (using Canvas2D fallback) without tearing down the active WebSocket session.
   */
  rebindCanvas(nextCanvas: HTMLCanvasElement): void {
    if (this.closed) return;
    this.detachCanvasObservers();
    this.renderer.dispose();

    this.canvas = nextCanvas;
    this.hasObservedDevicePixels = false;
    this.lastPhysicalWidth = 0;
    this.lastPhysicalHeight = 0;

    this.renderer = this.createRenderer(false);
    this.decoder.setRenderer(this.renderer);
    this.inputCapture.rebindCanvas(nextCanvas);
    this.restoreLocalCursor();

    this.attachCanvasObservers();
    this.syncCanvasLayout();
    this.emitDiagnosticsIfChanged();

    if (this.pendingStreamInfo) {
      this.flushPendingStreamInfo();
    } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.requestKeyframe();
    }
  }

  private abortConnection(): void {
    this.connection.abort();
    this.cursorShapes.clear();
    this.updateCursor("default");
    this.cancelClipboardSync();
    this.clipboardRevision++;
    this.lastConfirmedBrowserText = null;
    this.lastConfirmedBrowserImage = null;
    this.invalidateHostClipboardCache();
    this.remoteAuthoritative = false;
  }

  private invalidateHostClipboardCache(): void {
    this.lastSyncedToHostText = null;
    this.lastSyncedImageFingerprint = null;
    this.announcedClipboardText = null;
  }

  private announceRemoteClipboard(text: string | null): void {
    this.cancelClipboardSync("use-host");
    this.clipboardRevision++;
    this.invalidateHostClipboardCache();
    this.announcedClipboardText = text;
    this.remoteAuthoritative = true;
  }

  private observeBrowserClipboard(text: string | null, image: string | null): void {
    // With no browser baseline, the first read cannot prove the user copied locally
    // after the remote announcement. Remember it for comparison with the next read.
    const known = this.lastConfirmedBrowserText !== null || this.lastConfirmedBrowserImage !== null;
    const changed = text !== this.lastConfirmedBrowserText || image !== this.lastConfirmedBrowserImage;
    this.lastConfirmedBrowserText = text;
    this.lastConfirmedBrowserImage = image;
    if (known && changed) {
      this.clipboardRevision++;
      this.remoteAuthoritative = false;
    }
  }

  private recordHostSend(text: string | null, imageFingerprint: string | null = null): void {
    this.clipboardRevision++;
    this.announcedClipboardText = null;
    this.remoteAuthoritative = false;
    this.lastSyncedToHostText = text;
    this.lastSyncedImageFingerprint = imageFingerprint;
  }

  sendClipboardText(text: string): boolean {
    if (!text || text.length > MAX_CLIPBOARD_TEXT_BYTES) return false;
    const packet = encodeClipboardText(text);
    if (packet.byteLength - COMMON_HEADER_LEN > MAX_CLIPBOARD_TEXT_BYTES) return false;
    if (!this.sendBinary(packet)) return false;
    this.recordHostSend(text);
    return true;
  }

  private syncBrowserText(text: string, signal: AbortSignal, force: boolean): ClipboardSyncResult {
    if (signal.aborted) return "failed";
    this.observeBrowserClipboard(text, null);
    if (!text) return "skipped";
    if (
      !force &&
      (this.remoteAuthoritative || text === this.lastSyncedToHostText || text === this.announcedClipboardText)
    ) {
      return "skipped";
    }
    return this.sendClipboardText(text) ? "sent" : "failed";
  }

  async uploadClipboardImage(pngBytes: Uint8Array, fingerprint?: string): Promise<boolean> {
    const result = await this.runClipboardSync((signal) =>
      this.syncImage(pngBytes, signal, fingerprint),
    );
    return result === "sent";
  }

  private async syncImage(
    pngBytes: Uint8Array,
    signal: AbortSignal,
    fingerprint?: string,
    force = false,
  ): Promise<ClipboardSyncResult> {
    const endpoint = this.viewerId
      ? `/api/clipboard/image?viewer=${this.viewerId}`
      : "/api/clipboard/image";
    if (signal.aborted || pngBytes.byteLength === 0) {
      return "failed";
    }
    if (pngBytes.byteLength > MAX_CLIPBOARD_IMAGE_BYTES) {
      console.warn(
        `[mirror-engine] skipped clipboard image upload: ${pngBytes.byteLength} bytes exceeds ${MAX_CLIPBOARD_IMAGE_BYTES}-byte limit`,
      );
      return "failed";
    }
    const fp = fingerprint ?? (await fingerprintBytes(pngBytes));
    if (signal.aborted) return "failed";
    if (!force && fp === this.lastSyncedImageFingerprint) return "skipped";
    // Once dispatched, the host may commit the image even if we abort before the response.
    this.invalidateHostClipboardCache();
    try {
      const resp = await fetch(endpoint, {
        signal,
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "image/png" },
        body: toArrayBuffer(pngBytes),
      });
      if (signal.aborted) return "failed";
      if (!resp.ok) {
        console.warn(`[mirror-engine] clipboard image upload failed with HTTP ${resp.status}`);
        return "failed";
      }
      this.recordHostSend(null, fp);
      return "sent";
    } catch (err) {
      if (!signal.aborted) console.warn("[mirror-engine] clipboard image upload failed", err);
      return "failed";
    }
  }

  private confirmBrowserWrite(
    signal: AbortSignal,
    revision: number,
    text: string | null,
    image: string | null,
  ): boolean {
    if (signal.aborted) return false;
    // A late write still changed the browser. Remember that value so it cannot
    // look like a local copy, even if the newer write also succeeded.
    this.lastConfirmedBrowserText = text;
    this.lastConfirmedBrowserImage = image;
    if (revision !== this.clipboardRevision) {
      this.remoteAuthoritative = true;
      return false;
    }
    this.cancelClipboardSync("use-host");
    if (image) this.lastSyncedImageFingerprint = image;
    this.remoteAuthoritative = false;
    return true;
  }

  async copyRemoteClipboardText(text: string): Promise<boolean> {
    const { signal } = this.connection;
    const revision = this.clipboardRevision;
    if (
      signal.aborted ||
      typeof navigator === "undefined" ||
      !navigator.clipboard?.writeText
    ) {
      return false;
    }
    try {
      await navigator.clipboard.writeText(text);
      return this.confirmBrowserWrite(signal, revision, text, null);
    } catch {
      // An explicit copy from the HUD can retry with a user gesture.
      return false;
    }
  }

  async copyRemoteClipboardImage(imageId: string): Promise<boolean> {
    const { signal } = this.connection;
    const revision = this.clipboardRevision;
    if (signal.aborted) return false;
    if (
      typeof navigator === "undefined" ||
      typeof ClipboardItem === "undefined" ||
      !navigator.clipboard?.write
    ) {
      console.warn("[mirror-engine] browser does not support writing clipboard images");
      return false;
    }
    try {
      let fingerprint = "";
      const imagePromise = fetch(
        `/api/clipboard/image?id=${encodeURIComponent(imageId)}`,
        { signal, credentials: "same-origin", cache: "no-store" },
      ).then(async (resp) => {
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}`);
        }
        const buf = await resp.arrayBuffer();
        fingerprint = await fingerprintBytes(new Uint8Array(buf));
        signal.throwIfAborted();
        return new Blob([buf], { type: "image/png" });
      });
      const item = new ClipboardItem({ "image/png": imagePromise });
      await Promise.all([navigator.clipboard.write([item]), imagePromise]);
      return this.confirmBrowserWrite(signal, revision, null, fingerprint);
    } catch (err) {
      if (!signal.aborted) console.warn("[mirror-engine] failed to copy remote clipboard image", err);
      return false;
    }
  }

  private cancelClipboardSync(reason?: "use-host"): void {
    this.clipboardSyncOpId++;
    this.clipboardSync?.abort(reason);
    this.clipboardSync = null;
  }

  private async runClipboardSync(
    sync: (signal: AbortSignal) => Promise<ClipboardSyncResult>,
    timeoutMs?: number,
  ): Promise<ClipboardSyncResult> {
    if (this.connection.signal.aborted) return "failed";
    this.cancelClipboardSync();
    const opId = this.clipboardSyncOpId;
    const controller = new AbortController();
    this.clipboardSync = controller;
    const { signal } = controller;
    // Clipboard reads cannot be aborted by the browser. Settle the caller immediately
    // and check the same signal before every send or update after an await.
    const cancelled = new Promise<ClipboardSyncResult>((resolve) => {
      signal.addEventListener("abort", () => resolve("failed"), { once: true });
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        // At the deadline, use the current Mac clipboard and unblock the input queue.
        if (opId === this.clipboardSyncOpId) this.cancelClipboardSync("use-host");
      }, timeoutMs);
    }
    try {
      const result = await Promise.race([sync(signal), cancelled]);
      if (opId !== this.clipboardSyncOpId) {
        return signal.reason === "use-host" ? "skipped" : "failed";
      }
      return result;
    } finally {
      clearTimeout(timer);
      if (opId === this.clipboardSyncOpId) this.clipboardSync = null;
    }
  }

  async syncClipboardFromBrowser({ force = false }: { force?: boolean } = {}): Promise<boolean> {
    const result = await this.runClipboardSync((signal) => this.syncBrowserClipboard(signal, force));
    return result === "sent";
  }

  private async prepareForPaste(): Promise<boolean> {
    const result = await this.runClipboardSync(
      (signal) => this.syncBrowserClipboard(signal),
      PASTE_SYNC_TIMEOUT_MS,
    );
    return result !== "failed";
  }

  private async syncBrowserClipboard(signal: AbortSignal, force = false): Promise<ClipboardSyncResult> {
    if (signal.aborted) return "failed";
    if (typeof navigator === "undefined" || !navigator.clipboard) {
      return "skipped";
    }

    if (typeof navigator.clipboard.read === "function") {
      try {
        const items = await navigator.clipboard.read();
        if (signal.aborted) return "failed";
        for (const item of items) {
          const pngBlob = await extractPngFromClipboardItem(item);
          if (signal.aborted) return "failed";
          if (pngBlob) {
            if (pngBlob.size > MAX_CLIPBOARD_IMAGE_BYTES) {
              console.warn(
                `[mirror-engine] skipped browser clipboard image: ${pngBlob.size} bytes exceeds ${MAX_CLIPBOARD_IMAGE_BYTES}-byte limit`,
              );
              return "failed";
            }
            const bytes = new Uint8Array(await pngBlob.arrayBuffer());
            if (signal.aborted) return "failed";
            const fingerprint = await fingerprintBytes(bytes);
            if (signal.aborted) return "failed";
            this.observeBrowserClipboard(null, fingerprint);
            if (!force && this.remoteAuthoritative) return "skipped";
            return this.syncImage(bytes, signal, fingerprint, force);
          }
        }
        for (const item of items) {
          if (item.types.includes("text/plain")) {
            const blob = await item.getType("text/plain");
            if (signal.aborted) return "failed";
            return this.syncBrowserText(await blob.text(), signal, force);
          }
        }
        return "skipped";
      } catch {
        // Fall through to readText if rich clipboard read is denied or unsupported.
      }
    }

    if (signal.aborted) return "failed";
    if (!navigator.clipboard.readText) return "skipped";
    try {
      return this.syncBrowserText(await navigator.clipboard.readText(), signal, force);
    } catch {
      // Clipboard read permission may not be granted yet.
    }
    return "skipped";
  }

  releaseAllModifiers(): void {
    this.inputCapture.releaseAll();
  }

  /** Send macOS codes directly, independent of the viewer's physical keyboard layout. */
  sendRemoteShortcut(modifiers: readonly string[], key: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.inputCapture.releaseIfActive();
    const chord = [...modifiers, key];
    for (const pressed of [true, false]) {
      if (!pressed) chord.reverse();
      for (const code of chord) {
        if (!this.sendBinary(encodeInputEvent({ type: "key", code, pressed }))) {
          this.releaseAllModifiers();
          return;
        }
      }
    }
  }

  focusInput(): void {
    this.restoreLocalCursor();
    this.inputCapture.focusInputTarget();
  }

  requestKeyframe(): void {
    this.sendBinary(encodeKeyFrameRequest());
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearIdleRefreshTimer(): void {
    if (this.idleRefreshTimer !== null) {
      window.clearTimeout(this.idleRefreshTimer);
      this.idleRefreshTimer = null;
    }
  }

  disconnect(): void {
    if (this.closed) return;
    this.closed = true;
    this.abortConnection();
    this.clearReconnectTimer();
    this.clearIdleRefreshTimer();
    this.reconnectAttempt = 0;
    this.stopTimers();
    this.detachCanvasObservers();
    this.inputCapture.detach();
    this.closeSockets("client disconnect");
    this.pendingStreamInfo = null;
    this.framesInWindow = 0;
    this.bytesInWindow = 0;
    this.rxBytesInWindow = 0;
    this.txBytesInWindow = 0;
    this.totalRxBytes = 0;
    this.totalTxBytes = 0;
    this.decoder.close();
    this.pendingAckSeqs.clear();
    this.renderer.dispose();
    this.rendererReady = false;
    this.rendererInitPromise = null;
    this.lastEmittedDiagnostics = null;
    this.hasObservedDevicePixels = false;
    this.lastPhysicalWidth = 0;
    this.lastPhysicalHeight = 0;
    this.width = 0;
    this.height = 0;
  }

  private ensureRendererInitialized(): Promise<void> {
    if (this.rendererInitPromise) {
      return this.rendererInitPromise;
    }
    const renderer = this.renderer;
    this.rendererInitPromise = renderer
      .init()
      .then(() => {
        if (this.closed || this.renderer !== renderer) return;
        this.rendererReady = true;
        this.syncCanvasLayout();
        this.emitDiagnosticsIfChanged();
        this.flushPendingStreamInfo();
      })
      .catch((err) => {
        if (this.closed || this.renderer !== renderer) return;
        console.warn("[mirror-engine] WebGPU initialization failed; falling back to Canvas2D:", err);
        const claimedCanvas =
          this.renderer instanceof WebGpuVideoRenderer && this.renderer.hasClaimedCanvasContext();
        this.renderer.dispose();
        if (!claimedCanvas) {
          this.renderer = new Canvas2DVideoRenderer(this.canvas, this.rendererOptions);
          this.decoder.setRenderer(this.renderer);
          this.rendererReady = true;
          this.restoreLocalCursor();
          this.syncCanvasLayout();
          this.emitDiagnosticsIfChanged();
          this.flushPendingStreamInfo();
        } else {
          this.rendererReady = false;
          this.options.onCanvasFallbackRequired?.(
            err instanceof Error ? err.message : String(err),
          );
        }
      });
    return this.rendererInitPromise;
  }

  private handleWebGpuFatalLoss(reason: string): void {
    if (this.closed) return;
    console.warn("[mirror-engine] WebGPU device unrecoverable; requesting Canvas2D fallback:", reason);
    this.rendererReady = false;
    this.options.onCanvasFallbackRequired?.(reason);
  }

  private flushPendingStreamInfo(): void {
    if (!this.pendingStreamInfo || this.closed || !this.rendererReady) {
      return;
    }
    const info = this.pendingStreamInfo;
    this.pendingStreamInfo = null;
    this.consecutiveDecodeErrors = 0;
    this.hevc422BackpressureTimestamps = [];
    this.configureDecoderWithFallback(info);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.requestKeyframe();
    }
  }

  private attachCanvasObservers(): void {
    this.detachCanvasObservers();
    if (!this.canvas) return;

    if (typeof ResizeObserver !== "undefined") {
      const parent = this.canvas.parentElement;
      if (parent) {
        this.containerResizeObserver = new ResizeObserver(() => {
          this.syncCanvasLayout();
        });
        this.containerResizeObserver.observe(parent);
      }

      try {
        const pixelObserver = new ResizeObserver((entries) => {
          for (const entry of entries) {
            const box = entry.devicePixelContentBoxSize?.[0];
            if (box && box.inlineSize > 0 && box.blockSize > 0) {
              this.hasObservedDevicePixels = true;
              this.applyPhysicalSize(Math.round(box.inlineSize), Math.round(box.blockSize));
            }
          }
        });
        pixelObserver.observe(this.canvas, { box: "device-pixel-content-box" });
        this.canvasPixelResizeObserver = pixelObserver;
      } catch {
        // Fallback to CSS size * devicePixelRatio on browsers without device-pixel-content-box.
        this.canvasPixelResizeObserver = null;
      }
    }

    this.watchDevicePixelRatio();
  }

  private detachCanvasObservers(): void {
    if (this.containerResizeObserver) {
      this.containerResizeObserver.disconnect();
      this.containerResizeObserver = null;
    }
    if (this.canvasPixelResizeObserver) {
      this.canvasPixelResizeObserver.disconnect();
      this.canvasPixelResizeObserver = null;
    }
    if (this.dprMediaQuery && this.dprChangeListener) {
      this.dprMediaQuery.removeEventListener?.("change", this.dprChangeListener);
    }
    this.dprMediaQuery = null;
    this.dprChangeListener = null;
  }

  private watchDevicePixelRatio(): void {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    if (this.dprMediaQuery && this.dprChangeListener) {
      this.dprMediaQuery.removeEventListener?.("change", this.dprChangeListener);
    }
    const dpr = window.devicePixelRatio || 1;
    const mq = window.matchMedia(`(resolution: ${dpr}dppx)`);
    const onChange = () => {
      this.hasObservedDevicePixels = false;
      this.watchDevicePixelRatio();
      this.syncCanvasLayout();
    };
    this.dprMediaQuery = mq;
    this.dprChangeListener = onChange;
    mq.addEventListener?.("change", onChange, { once: true });
  }

  private syncCanvasLayout(): void {
    if (!this.canvas || !this.canvas.style) {
      return;
    }
    const parent = this.canvas.parentElement;
    if (!parent) {
      return;
    }
    const rect = parent.getBoundingClientRect?.();
    const containerW = rect ? rect.width : parent.clientWidth;
    const containerH = rect ? rect.height : parent.clientHeight;
    if (!Number.isFinite(containerW) || !Number.isFinite(containerH) || containerW <= 0 || containerH <= 0) {
      return;
    }

    const srcW = this.width > 0 ? this.width : 16;
    const srcH = this.height > 0 ? this.height : 9;
    const scale = Math.min(containerW / srcW, containerH / srcH);
    const cssW = Math.max(1, Math.round(srcW * scale));
    const cssH = Math.max(1, Math.round(srcH * scale));

    const widthPx = `${cssW}px`;
    const heightPx = `${cssH}px`;
    if (this.canvas.style.width !== widthPx) {
      this.canvas.style.width = widthPx;
    }
    if (this.canvas.style.height !== heightPx) {
      this.canvas.style.height = heightPx;
    }

    if (!this.hasObservedDevicePixels) {
      const dpr =
        typeof window !== "undefined" &&
        typeof window.devicePixelRatio === "number" &&
        window.devicePixelRatio > 0
          ? window.devicePixelRatio
          : 1;
      this.applyPhysicalSize(
        Math.max(1, Math.round(cssW * dpr)),
        Math.max(1, Math.round(cssH * dpr)),
      );
    }
  }

  private applyPhysicalSize(physicalW: number, physicalH: number): void {
    if (physicalW <= 0 || physicalH <= 0) return;
    if (physicalW === this.lastPhysicalWidth && physicalH === this.lastPhysicalHeight) {
      return;
    }
    this.lastPhysicalWidth = physicalW;
    this.lastPhysicalHeight = physicalH;
    this.renderer.resize(physicalW, physicalH);
    this.emitDiagnosticsIfChanged();

    this.scheduleIdleRefresh();
  }

  // Get a fresh still if a resize or a skipped presentation was the last desktop update.
  private scheduleIdleRefresh(): void {
    this.clearIdleRefreshTimer();
    if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
      this.idleRefreshTimer = window.setTimeout(() => {
        this.idleRefreshTimer = null;
        if (
          !this.closed &&
          this.rendererReady &&
          this.ws &&
          this.ws.readyState === WebSocket.OPEN
        ) {
          this.requestKeyframe();
        }
      }, IDLE_REFRESH_DELAY_MS);
    }
  }

  private emitDiagnosticsIfChanged(): void {
    if (!this.options.onRenderDiagnostics) return;
    const next = this.renderer.getDiagnostics();
    if (!renderDiagnosticsEqual(this.lastEmittedDiagnostics, next)) {
      this.lastEmittedDiagnostics = next;
      this.options.onRenderDiagnostics(next);
    }
  }

  private async ensureCapabilitiesProbedForResolution(
    width: number,
    height: number,
  ): Promise<void> {
    const safeWidth = width > 0 ? width : 1920;
    const safeHeight = height > 0 ? height : 1080;
    const key = `${safeWidth}x${safeHeight}`;
    if (this.hasAnnouncedCapabilities && this.lastProbedResolutionKey === key) {
      return;
    }

    const generation = ++this.probeGeneration;
    const { signal } = this.connection;
    let videoPromise = this.videoProbeCache.get(key);
    if (!videoPromise) {
      videoPromise = MirrorVideoDecoder.probeVideoCapabilities(safeWidth, safeHeight);
      this.videoProbeCache.set(key, videoPromise);
    }

    const video = await videoPromise;
    if (signal.aborted || generation !== this.probeGeneration) {
      return;
    }

    const nextCaps: ClientCapabilitiesSnapshot = {
      h264: video.h264,
      hevc420: video.hevc420 && !this.permanentlyDisabledCodecs.has("hevc420"),
      hevc422: video.hevc422 && !this.permanentlyDisabledCodecs.has("hevc422"),
      hevcMain10: video.hevcMain10 && !this.permanentlyDisabledCodecs.has("hevcMain10"),
      hevc444TenBit: video.hevc444TenBit && !this.permanentlyDisabledCodecs.has("hevc444TenBit"),
      hevc444EightBit: video.hevc444EightBit && !this.permanentlyDisabledCodecs.has("hevc444EightBit"),
    };
    const changed =
      !this.hasAnnouncedCapabilities ||
      nextCaps.h264 !== this.probedCaps.h264 ||
      nextCaps.hevc420 !== this.probedCaps.hevc420 ||
      nextCaps.hevc422 !== this.probedCaps.hevc422 ||
      nextCaps.hevcMain10 !== this.probedCaps.hevcMain10 ||
      nextCaps.hevc444TenBit !== this.probedCaps.hevc444TenBit ||
      nextCaps.hevc444EightBit !== this.probedCaps.hevc444EightBit;

    this.lastProbedResolutionKey = key;
    if (changed) {
      this.probedCaps = nextCaps;
      this.hasAnnouncedCapabilities = true;
      this.options.onCapabilitiesProbed?.(this.probedCaps);
      this.sendCapabilities();
    }
  }

  private sendCapabilities(): void {
    this.sendBinary(
      encodeClientCapabilities({
        ...this.probedCaps,
        preferredCodec: this.preferredCodec,
      }),
    );
  }

  private handleBinaryMessage(
    buffer: ArrayBuffer,
    source: "control" | "video" | "single" = "single",
  ): void {
    this.rxBytesInWindow += buffer.byteLength;
    this.totalRxBytes += buffer.byteLength;
    let msg;
    try {
      msg = decodeServerMessage(buffer);
    } catch (err) {
      console.warn("[mirror-engine] dropping malformed server packet:", err);
      return;
    }

    const video = msg.type === "stream_info" || msg.type === "video_frame" ||
      msg.type === "video_channel_attached";
    if (source !== "single" && video !== (source === "video")) return;
    if (source === "video" && this.videoDeadline === "attach") {
      this.waitForVideo("firstFrame");
      this.pipeline.transportMode = "dual-ws";
      this.options.onPipelineMetrics?.({ ...this.pipeline });
    }
    switch (msg.type) {
      case "video_channel_attached":
        break;

      case "video_channel_offer":
        if (source === "control") this.attachVideo(msg.token);
        break;

      case "cursor_shape":
        this.cacheCursor(msg.shapeId, cursorCss(msg));
        break;

      case "cursor_state": {
        // Mirror the host's LRU order even for hidden cursors and in-flight mode changes.
        const custom = this.cursorShapes.get(msg.shapeId);
        if (custom) this.cacheCursor(msg.shapeId, custom);
        if (this.cursorMode === "local") {
          const css = msg.shapeId === 0n ? CSS_CURSORS[msg.cssKind] : custom ?? "default";
          this.updateCursor(msg.visible ? css : "none");
        }
        break;
      }

      case "stream_info": {
        this.restoreLocalCursor();
        this.reconnectAttempt = 0;
        const info = msg.info;
        const nextCodecString = info.codecString || "avc1.640033";
        const sameFormat =
          this.width === info.width &&
          this.height === info.height &&
          this.videoCodec === info.codec;
        const codecStringChanged = this.codecString !== nextCodecString;
        const materialChange = codecStringChanged &&
          (this.consecutiveDecodeErrors > 0 || codecFormat(this.codecString) !== codecFormat(nextCodecString));

        this.width = info.width;
        this.height = info.height;
        this.pipeline.activeBitrateKbps = info.bitrateKbps;
        this.pipeline.activeMaxBitrateKbps = info.maxBitrateKbps;
        this.pipeline.targetFps = info.fps;
        this.videoCodec = info.codec;
        this.codecString = nextCodecString;

        this.syncCanvasLayout();
        // Probe capabilities immediately at actual stream resolution without waiting for renderer.init().
        void this.ensureCapabilitiesProbedForResolution(info.width, info.height);
        this.options.onStreamInfo?.(info);

        if (!this.rendererReady) {
          this.pendingStreamInfo = info;
          break;
        }

        if (!sameFormat || materialChange || !this.decoder.isConfigured()) {
          this.consecutiveDecodeErrors = 0;
          this.hevc422BackpressureTimestamps = [];
          this.configureDecoderWithFallback(info);
        } else if (codecStringChanged) {
          this.decoder.refineCodecString(nextCodecString);
        }
        break;
      }

      case "pipeline_metrics": {
        const m = msg.metrics;
        this.decoder.setConnectionProfile(m.profile);
        this.pipeline = {
          ...this.pipeline,
          connectionProfile: m.profile,
          targetFps: m.targetFps,
          capturePixelFormat: m.capturePixelFormat,
          activeBitrateKbps: m.avgBitrateKbps,
          activeMaxBitrateKbps: m.maxBitrateKbps,
          encodeMs: m.encodeUs / 1000,
          queueMs: m.queueUs / 1000,
        };
        this.options.onPipelineMetrics?.({ ...this.pipeline });
        break;
      }

      case "display_list": {
        this.options.onDisplayList?.(msg.list);
        break;
      }

      case "clipboard_text": {
        this.announceRemoteClipboard(msg.text);
        this.options.onRemoteClipboard?.(msg.text);
        if (typeof document !== "undefined" && document.hasFocus?.()) {
          void this.copyRemoteClipboardText(msg.text);
        }
        break;
      }

      case "clipboard_image_ready": {
        this.announceRemoteClipboard(null);
        this.options.onRemoteClipboardImage?.({
          imageId: msg.imageId.toString(),
          byteLen: msg.byteLen,
        });
        break;
      }

      case "video_frame": {
        if (source === "video") this.clearVideoTimer();
        const pkt = msg.packet;
        this.bytesInWindow += pkt.payload.byteLength;
        if (!this.rendererReady || !this.decoder.isConfigured()) {
          this.sendBinary(encodeDecodeAck(pkt.seq, pkt.timestampUs, true));
          this.droppedFrames++;
          break;
        }
        const tsNum = Number(pkt.timestampUs);
        const chunk = new EncodedVideoChunk({
          type: pkt.keyframe ? "key" : "delta",
          timestamp: tsNum,
          data: pkt.payload,
        });
        if (this.pendingAckSeqs.size >= 64) {
          const oldestKey = this.pendingAckSeqs.keys().next().value;
          if (oldestKey !== undefined) this.retireFrame(oldestKey);
        }
        this.pendingAckSeqs.set(tsNum, {
          seq: pkt.seq, timestampUs: pkt.timestampUs, submittedAt: performance.now(),
        });
        const result = this.decoder.decode(chunk);
        if (result !== "decoded") {
          this.retireFrame(tsNum);
          this.droppedFrames += 1;
          if (result === "dropped_backpressure") {
            this.requestKeyframe();
            this.recordBackpressureDrop();
          }
        }
        break;
      }

      case "heartbeat_ping": {
        this.sendBinary(encodeHeartbeatPong(msg.timestampMs));
        break;
      }

      case "heartbeat_pong": {
        const elapsedUs = heartbeatTimestampUs() - msg.timestampMs;
        if (elapsedUs >= 0n) {
          this.rttMs = Number(elapsedUs) / 1000;
        }
        break;
      }
    }
  }

  private retireFrame(timestamp: number): void {
    const ack = this.pendingAckSeqs.get(timestamp);
    if (!ack) return;
    this.pendingAckSeqs.delete(timestamp);
    this.sendBinary(encodeDecodeAck(ack.seq, ack.timestampUs, true));
  }

  private retirePendingFrames(except?: number): void {
    for (const timestamp of this.pendingAckSeqs.keys()) {
      if (timestamp !== except) this.retireFrame(timestamp);
    }
  }

  private acknowledgeFrame(timestampUs: number, decodedAt: number, pressure: boolean, renderMs?: number): void {
    const ack = this.pendingAckSeqs.get(timestampUs);
    if (!ack) return;
    this.pendingAckSeqs.delete(timestampUs);
    this.pipeline.decodeMs = smoothDuration(this.pipeline.decodeMs, Math.max(0, decodedAt - ack.submittedAt));
    if (renderMs !== undefined) {
      this.pipeline.renderMs = smoothDuration(this.pipeline.renderMs, renderMs);
    }
    this.sendBinary(encodeDecodeAck(ack.seq, ack.timestampUs, pressure));
  }

  private configureDecoderWithFallback(info: StreamInfoPacket): void {
    const codec = info.codecString || "avc1.640033";
    const config: VideoDecoderConfig = {
      codec,
      codedWidth: info.width,
      codedHeight: info.height,
      optimizeForLatency: true,
      hardwareAcceleration:
        info.codec === "h264" ? this.h264HardwareAcceleration : "prefer-hardware",
    };

    try {
      this.retirePendingFrames();
      this.pipeline.decodeMs = 0;
      this.pipeline.renderMs = 0;
      this.decoder.configure(config);
    } catch (err) {
      console.warn(`[mirror-engine] synchronous configure failed for ${codec}:`, err);
      this.downgradeCodec(info.codec);
      return;
    }

    if (info.codec !== "h264") {
      const { signal } = this.connection;
      void MirrorVideoDecoder.isCodecSupported(codec, info.width, info.height).then((supported) => {
        if (!signal.aborted && !supported && this.videoCodec === info.codec &&
            this.codecString === codec && this.width === info.width && this.height === info.height) {
          console.warn(
            `[mirror-engine] VideoDecoder rejected ${codec}; requesting fallback codec`,
          );
          this.downgradeCodec(info.codec);
        }
      });
    }
  }

  private recordBackpressureDrop(): void {
    if (this.videoCodec !== "hevc_422" || this.preferredCodec !== "auto") {
      return;
    }
    const now = performance.now();
    this.hevc422BackpressureTimestamps = this.hevc422BackpressureTimestamps.filter(
      (ts) => now - ts <= HEVC422_BACKPRESSURE_WINDOW_MS,
    );
    this.hevc422BackpressureTimestamps.push(now);
    if (this.hevc422BackpressureTimestamps.length >= HEVC422_BACKPRESSURE_THRESHOLD) {
      console.warn(
        "[mirror-engine] sustained decode backpressure on hevc_422 in auto mode; requesting fallback codec",
      );
      this.downgradeCodec("hevc_422");
    }
  }

  private downgradeCodec(failed: VideoCodecWire): void {
    if (failed === "h264") return;
    const key = ({
      hevc_420: "hevc420",
      hevc_422: "hevc422",
      hevc_main10: "hevcMain10",
      hevc_444: (parseInt(this.codecString.split(".")[4], 16) & 0x02) !== 0
        ? "hevc444EightBit" : "hevc444TenBit",
    } as const)[failed];
    if (this.permanentlyDisabledCodecs.has(key)) return;
    this.permanentlyDisabledCodecs.add(key);
    this.probedCaps = { ...this.probedCaps, [key]: false };
    this.hevc422BackpressureTimestamps = [];
    this.options.onCapabilitiesProbed?.(this.probedCaps);
    this.sendCapabilities();
  }

  private sendBinary(buf: ArrayBuffer): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(buf);
    } catch (err) {
      console.warn("[mirror-engine] WebSocket send failed", err);
      return false;
    }
    this.txBytesInWindow += buf.byteLength;
    this.totalTxBytes += buf.byteLength;
    return true;
  }

  private startTimers(): void {
    this.stopTimers();
    this.statsTimer = window.setInterval(() => {
      const now = performance.now();
      const elapsedSec = Math.max(0.001, (now - this.lastStatsAt) / 1000);
      const fps = Math.round(this.framesInWindow / elapsedSec);
      const bitrateKbps = Math.round((this.bytesInWindow * 8) / elapsedSec / 1000);
      const rxKbps = Math.round((this.rxBytesInWindow * 8) / elapsedSec / 1000);
      const txKbps = Math.round((this.txBytesInWindow * 8) / elapsedSec / 1000);
      this.framesInWindow = 0;
      this.bytesInWindow = 0;
      this.rxBytesInWindow = 0;
      this.txBytesInWindow = 0;
      this.lastStatsAt = now;

      this.options.onStats?.({
        ...this.pipeline,
        fps,
        bitrateKbps,
        targetBitrateKbps: this.pipeline.activeBitrateKbps,
        rxKbps,
        txKbps,
        totalRxBytes: this.totalRxBytes,
        totalTxBytes: this.totalTxBytes,
        rttMs: this.rttMs,
        droppedFrames: this.droppedFrames,
        width: this.width,
        height: this.height,
        codec: this.codecString,
        videoCodec: this.videoCodec,
      });
    }, STATS_INTERVAL_MS);

    this.pingTimer = window.setInterval(() => {
      this.sendBinary(encodeHeartbeatPing(heartbeatTimestampUs()));
    }, HEARTBEAT_PING_INTERVAL_MS);
  }

  private stopTimers(): void {
    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.clearIdleRefreshTimer();
  }
}

function defaultWebSocketUrl(): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/ws`;
}

async function extractPngFromClipboardItem(item: ClipboardItem): Promise<Blob | null> {
  if (item.types.includes("image/png")) {
    return await item.getType("image/png");
  }
  const otherImageType = item.types.find((t) => t.startsWith("image/"));
  if (!otherImageType) {
    return null;
  }
  const rawBlob = await item.getType(otherImageType);
  return await convertBlobToPng(rawBlob);
}

async function convertBlobToPng(blob: Blob): Promise<Blob | null> {
  if (typeof createImageBitmap !== "function") {
    return null;
  }
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(blob);
    if (typeof OffscreenCanvas !== "undefined") {
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0);
      return await canvas.convertToBlob({ type: "image/png" });
    }
    if (typeof document !== "undefined") {
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0);
      return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    }
    return null;
  } catch (err) {
    console.warn("[mirror-engine] failed to convert clipboard image to PNG", err);
    return null;
  } finally {
    bitmap?.close();
  }
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  return bytes.slice().buffer;
}

async function fingerprintBytes(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle?.digest) {
    const digest = await crypto.subtle.digest("SHA-256", toArrayBuffer(bytes));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  let hash = 2166136261;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 16777619);
  }
  return `${bytes.byteLength}:${hash >>> 0}`;
}
