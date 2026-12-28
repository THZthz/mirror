import { encodeAttachVideoChannel } from "../protocol";
import { shouldAutoReconnect, type Transport, type TransportEvents, type WebSocketMode } from "./types";

const VIDEO_DEADLINES_MS = {
  offer: 6_000,
  attach: 5_000,
  // Content discovery plus startup attempts for the available capture pixel formats.
  firstFrame: 60_000,
} as const;
const CONTROL_CLOSE_GRACE_MS = 500;

interface WebSocketEvents extends TransportEvents {
  onAttachSent(bytes: number): void;
  onVideoAttached(): void;
  onFallback(): void;
}

export class WebSocketTransport implements Transport {
  private readonly control: WebSocket;
  private video: WebSocket | null = null;
  private videoTimer: number | null = null;
  private videoDeadline: keyof typeof VIDEO_DEADLINES_MS | null = null;
  private offerRevoked = false;
  private closed = false;

  constructor(
    mode: WebSocketMode,
    url: string,
    private readonly events: WebSocketEvents,
  ) {
    const dual = mode === "dual-ws";
    const control = new WebSocket(url);
    this.control = control;
    control.binaryType = "arraybuffer";
    let opened = false;
    control.onopen = () => {
      if (this.closed) return;
      opened = true;
      events.onRegistered();
      if (dual) this.waitForVideo("offer");
      events.onOpen();
    };
    control.onmessage = ({ data }) => {
      if (this.closed || !(data instanceof ArrayBuffer)) return;
      const message = events.onMessage(data, dual ? "control" : "single");
      if (dual && message?.type === "video_channel_offer") this.attachVideo(message.token);
    };
    control.onclose = ({ code, reason }) => {
      if (this.closed) return;
      if (this.offerRevoked && code !== 1000) {
        events.onClose(1008, "Video offer revoked");
      } else if (dual && (!opened || this.videoDeadline === "attach") &&
                 shouldAutoReconnect(code, reason, this.closed)) {
        events.onFallback();
      } else {
        events.onClose(code, reason);
      }
    };
  }

  get isOpen(): boolean {
    return !this.closed && this.control.readyState === WebSocket.OPEN;
  }

  get bufferedAmount(): number {
    return this.control.bufferedAmount;
  }

  send(packet: ArrayBuffer): boolean {
    if (!this.isOpen) return false;
    try {
      this.control.send(packet);
      return true;
    } catch (err) {
      console.warn("[mirror-engine] WebSocket send failed", err);
      return false;
    }
  }

  private waitForVideo(deadline: keyof typeof VIDEO_DEADLINES_MS): void {
    this.clearVideoTimer();
    this.videoDeadline = deadline;
    const timer = window.setTimeout(() => {
      if (this.videoTimer !== timer) return;
      if (deadline === "firstFrame") {
        this.events.onClose(1011, "Timed out waiting for the first frame");
      } else {
        this.events.onFallback();
      }
    }, VIDEO_DEADLINES_MS[deadline]);
    this.videoTimer = timer;
  }

  private videoFailed(code: number, reason: string): void {
    const attaching = this.videoDeadline === "attach";
    this.offerRevoked = code === 1008 && /revoked|superseded|video attachment rejected/i.test(reason);
    // Give the control socket a chance to report takeover before replacing the session.
    this.clearVideoTimer();
    if (attaching) this.videoDeadline = "attach";
    const timer = window.setTimeout(() => {
      if (this.videoTimer !== timer) return;
      if (attaching && !this.offerRevoked && (code === 1008 || shouldAutoReconnect(code, reason, this.closed))) {
        this.events.onFallback();
      } else {
        this.events.onClose(code, reason);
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
    if (this.closed || this.video || this.videoDeadline !== "offer") return;
    this.waitForVideo("attach");
    let video: WebSocket;
    try {
      const url = new URL(this.control.url);
      url.pathname = url.pathname.replace(/\/control$/, "/video");
      url.search = "";
      video = new WebSocket(url.href);
    } catch {
      this.videoFailed(1006, "Video socket unavailable");
      return;
    }
    video.binaryType = "arraybuffer";
    this.video = video;
    video.onopen = () => {
      if (this.video !== video) return;
      video.onopen = null;
      const packet = encodeAttachVideoChannel(token);
      try {
        video.send(packet);
        this.events.onAttachSent(packet.byteLength);
      } catch {
        this.videoFailed(1006, "Video attachment failed");
      }
    };
    video.onmessage = ({ data }) => {
      if (this.video !== video || !(data instanceof ArrayBuffer)) return;
      const message = this.events.onMessage(data, "video");
      if (!message || this.video !== video) return;
      if (this.videoDeadline === "attach") {
        this.waitForVideo("firstFrame");
        this.events.onVideoAttached();
      }
      if (message.type === "video_frame") this.clearVideoTimer();
    };
    video.onclose = ({ code, reason }) => {
      if (this.video !== video) return;
      this.video = null;
      if (code === 1000) this.events.onClose(code, reason);
      else this.videoFailed(code, reason);
    };
  }

  close(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.clearVideoTimer();
    const sockets = [this.control, this.video];
    this.video = null;
    for (const socket of sockets) {
      if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
        socket.close(1000, reason);
      }
    }
  }
}
