import { MirrorVideoDecoder } from "./decoder";
import { InputCaptureController } from "./input";
import {
  decodeServerMessage,
  encodeDecodeAck,
  encodeHeartbeatPing,
  encodeHeartbeatPong,
  encodeInputEvent,
  encodeKeyFrameRequest,
  encodeSetQualityPreset,
  type QualityPresetWire,
  type StreamInfoPacket,
} from "./protocol";

export interface ClientStatsSnapshot {
  fps: number;
  bitrateKbps: number;
  rttMs: number;
  droppedFrames: number;
  width: number;
  height: number;
  codec: string;
}

export interface MirrorClientOptions {
  canvas: HTMLCanvasElement;
  wsUrl?: string;
  isInputPaused: () => boolean;
  onConnected?: () => void;
  onDisconnected?: (reason: string) => void;
  onStats?: (stats: ClientStatsSnapshot) => void;
  onStreamInfo?: (info: StreamInfoPacket) => void;
}

const STATS_INTERVAL_MS = 500;
const HEARTBEAT_PING_INTERVAL_MS = 5_000;

/**
 * Framework-free streaming session client driving Binary WSS, WebCodecs decode, and raw input.
 */
export class MirrorClient {
  private readonly options: MirrorClientOptions;
  private readonly decoder: MirrorVideoDecoder;
  private readonly inputCapture: InputCaptureController;
  private ws: WebSocket | null = null;
  private statsTimer: number | null = null;
  private pingTimer: number | null = null;
  private closed = false;

  private framesInWindow = 0;
  private bytesInWindow = 0;
  private droppedFrames = 0;
  private rttMs = 0;
  private width = 0;
  private height = 0;
  private codecString = "avc1.640033";
  private lastStatsAt = 0;

  constructor(options: MirrorClientOptions) {
    this.options = options;
    this.decoder = new MirrorVideoDecoder(options.canvas, {
      onFrameRendered: (width, height) => {
        this.framesInWindow += 1;
        this.width = width;
        this.height = height;
      },
      onError: () => {
        this.droppedFrames += 1;
        this.decoder.reconfigure();
        this.requestKeyframe();
      },
    });
    this.inputCapture = new InputCaptureController({
      canvas: options.canvas,
      isPaused: options.isInputPaused,
      onEvent: (event) => {
        this.sendBinary(encodeInputEvent(event));
      },
    });
  }

  connect(): void {
    this.closed = false;
    const url = this.options.wsUrl ?? defaultWebSocketUrl();
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onopen = () => {
      this.lastStatsAt = performance.now();
      this.inputCapture.attach();
      this.startTimers();
      this.options.onConnected?.();
    };

    ws.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) {
        this.handleBinaryMessage(event.data);
      }
    };

    ws.onerror = () => {
      // onclose fires immediately after onerror.
    };

    ws.onclose = (event) => {
      this.stopTimers();
      this.inputCapture.detach();
      this.decoder.close();
      if (!this.closed) {
        this.options.onDisconnected?.(event.reason || `closed (${event.code})`);
      }
    };
  }

  setQualityPreset(preset: QualityPresetWire): void {
    this.sendBinary(encodeSetQualityPreset(preset));
  }

  requestKeyframe(): void {
    this.sendBinary(encodeKeyFrameRequest());
  }

  disconnect(): void {
    this.closed = true;
    this.stopTimers();
    this.inputCapture.detach();
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      this.ws.close(1000, "client disconnect");
    }
    this.ws = null;
    this.decoder.close();
  }

  private handleBinaryMessage(buffer: ArrayBuffer): void {
    let msg;
    try {
      msg = decodeServerMessage(buffer);
    } catch (err) {
      console.warn("[mirror-engine] dropping malformed server packet:", err);
      return;
    }

    switch (msg.type) {
      case "stream_info": {
        const info = msg.info;
        this.width = info.width;
        this.height = info.height;
        this.codecString = info.codecString || "avc1.640033";
        this.decoder.configure({
          codec: this.codecString,
          codedWidth: info.width,
          codedHeight: info.height,
          optimizeForLatency: true,
          hardwareAcceleration: "prefer-hardware",
        });
        this.options.onStreamInfo?.(info);
        break;
      }

      case "video_frame": {
        const pkt = msg.packet;
        this.bytesInWindow += pkt.payload.byteLength;
        const chunk = new EncodedVideoChunk({
          type: pkt.keyframe ? "key" : "delta",
          timestamp: Number(pkt.timestampUs),
          data: pkt.payload,
        });
        const decoded = this.decoder.decode(chunk);
        if (!decoded) {
          this.droppedFrames += 1;
          if (!pkt.keyframe) {
            this.requestKeyframe();
          }
        }
        this.sendBinary(encodeDecodeAck(pkt.seq, pkt.timestampUs));
        break;
      }

      case "heartbeat_ping": {
        this.sendBinary(encodeHeartbeatPong(msg.timestampMs));
        break;
      }

      case "heartbeat_pong": {
        const nowMs = BigInt(Date.now());
        if (nowMs >= msg.timestampMs) {
          this.rttMs = Number(nowMs - msg.timestampMs);
        }
        break;
      }
    }
  }

  private sendBinary(buf: ArrayBuffer): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(buf);
    }
  }

  private startTimers(): void {
    this.stopTimers();
    this.statsTimer = window.setInterval(() => {
      const now = performance.now();
      const elapsedSec = Math.max(0.001, (now - this.lastStatsAt) / 1000);
      const fps = Math.round(this.framesInWindow / elapsedSec);
      const bitrateKbps = Math.round((this.bytesInWindow * 8) / elapsedSec / 1000);
      this.framesInWindow = 0;
      this.bytesInWindow = 0;
      this.lastStatsAt = now;

      this.options.onStats?.({
        fps,
        bitrateKbps,
        rttMs: this.rttMs,
        droppedFrames: this.droppedFrames,
        width: this.width,
        height: this.height,
        codec: this.codecString,
      });
    }, STATS_INTERVAL_MS);

    this.pingTimer = window.setInterval(() => {
      this.sendBinary(encodeHeartbeatPing(BigInt(Date.now())));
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
  }
}

function defaultWebSocketUrl(): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/ws`;
}
