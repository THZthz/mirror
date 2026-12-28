import { chunkMessage, ChunkReassembler } from "./chunk";
import type { IpFamily, Transport, TransportEvents } from "./types";

const CONTROL_LIMIT = 2 * 1024 * 1024;
const SIGNAL_CLOSE_GRACE_MS = 500;
const FIRST_FRAME_TIMEOUT_MS = 60_000;
const STATS_INTERVAL_MS = 5_000;

interface RtcEvents extends TransportEvents {
  onStats(family: IpFamily | null, rttMs: number | null): void;
  onHostWebrtcDisabled?(): void;
}

type Signal =
  | { type: "answer"; sdp: string }
  | { type: "ice_candidate"; candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null }
  | { type: "ice_complete" }
  | { type: "error"; message: string };

function candidateFamily(address?: string): IpFamily | null {
  if (address?.includes(":")) return "IPv6";
  if (address && /^\d+(\.\d+){3}$/.test(address)) return "IPv4";
  return null;
}

function selectedPair(report: RTCStatsReport): RTCIceCandidatePairStats | undefined {
  let nominated: RTCIceCandidatePairStats | undefined;
  for (const stat of report.values()) {
    if (stat.type === "transport" && stat.selectedCandidatePairId) {
      return report.get(stat.selectedCandidatePairId);
    }
    if (stat.type === "candidate-pair" && stat.state === "succeeded" && (stat.selected || stat.nominated)) {
      nominated = stat;
    }
  }
  return nominated;
}

export class RtcTransport implements Transport {
  private readonly peer = new RTCPeerConnection({ iceServers: [] });
  private readonly control: RTCDataChannel;
  private readonly video: RTCDataChannel;
  private readonly socket: WebSocket;
  private readonly lifetime = new AbortController();
  private deadline: number | null = null;
  private statsTimer: number | null = null;
  private stage: "signaling" | "offer" | "answer" | "ice" | "channels" | "open" = "signaling";
  private remoteCandidates = 0;
  private opened = false;
  private failing = false;
  private nextId = 0;

  constructor(url: string, private readonly events: RtcEvents, timeoutMs = 5_000) {
    try {
      this.control = this.createChannel("control");
      this.video = this.createChannel("video");
      this.socket = new WebSocket(url);
    } catch (error) {
      this.lifetime.abort();
      this.peer.close();
      throw error;
    }

    let registered = false;
    this.socket.onopen = () => {
      if (this.closed) return;
      registered = true;
      this.stage = "offer";
      events.onRegistered();
      void this.offer().catch(() => this.finish(1011, "WebRTC offer failed"));
    };
    // Keep trickled candidates behind the asynchronous remote description.
    let incoming = Promise.resolve();
    this.socket.onmessage = ({ data }) => {
      if (this.closed) return;
      incoming = incoming.then(() => this.receive(data))
        .catch(() => this.finish(1011, "WebRTC signaling failed"));
    };
    this.socket.onclose = ({ code, reason }) => {
      if (this.closed) return;
      if (!registered && code === 1006 && !reason) {
        void this.checkUpgrade();
      } else {
        this.finish(code, reason);
      }
    };
    const checkPeer = () => {
      const { connectionState, iceConnectionState } = this.peer;
      if (iceConnectionState === "connected" || iceConnectionState === "completed") {
        if (this.stage === "ice") this.stage = "channels";
      }
      if (iceConnectionState === "failed") {
        this.peerFailed("WebRTC ICE failed (no direct LAN/IPv6 UDP path)");
      } else if (connectionState === "failed" || connectionState === "closed" || iceConnectionState === "closed") {
        this.peerFailed("WebRTC connection failed");
      }
    };
    this.peer.onconnectionstatechange = checkPeer;
    this.peer.oniceconnectionstatechange = checkPeer;
    this.deadline = window.setTimeout(() => this.finish(1011, this.timeoutReason()), timeoutMs);
  }

  private get closed(): boolean {
    return this.lifetime.signal.aborted;
  }

  get isOpen(): boolean {
    return this.opened && !this.closed && !this.failing && this.control.readyState === "open" &&
      this.video.readyState === "open" && this.socket.readyState === WebSocket.OPEN;
  }

  get bufferedAmount(): number {
    return this.control.bufferedAmount;
  }

  send(packet: ArrayBuffer): boolean {
    if (!this.isOpen || packet.byteLength > CONTROL_LIMIT) return false;
    const chunks = chunkMessage(this.nextId, packet);
    if (!chunks.length) return false;
    try {
      for (const chunk of chunks) this.control.send(chunk);
      this.nextId = (this.nextId + 1) >>> 0;
      return true;
    } catch {
      // A partially sent message cannot be retried on an ordered channel.
      this.peerFailed("WebRTC control send failed");
      return false;
    }
  }

  private createChannel(label: "control" | "video"): RTCDataChannel {
    const channel = this.peer.createDataChannel(label, { ordered: true });
    channel.binaryType = "arraybuffer";
    const rx = new ChunkReassembler(label === "control" ? CONTROL_LIMIT : undefined);
    channel.onopen = () => {
      if (this.closed || this.failing || this.opened || this.socket.readyState !== WebSocket.OPEN ||
          this.control.readyState !== "open" || this.video.readyState !== "open") return;
      this.opened = true;
      this.stage = "open";
      this.clearDeadline();
      this.deadline = window.setTimeout(
        () => this.finish(1011, "Timed out waiting for the first frame"),
        FIRST_FRAME_TIMEOUT_MS,
      );
      this.events.onOpen();
      void this.sampleStats();
    };
    channel.onmessage = ({ data }) => {
      if (this.closed || this.failing) return;
      let packet;
      try {
        if (!(data instanceof ArrayBuffer)) throw new Error("Expected binary data");
        packet = rx.push(data);
      } catch {
        this.peerFailed(`Invalid WebRTC ${label} chunk`);
        return;
      }
      if (!packet) return;
      const message = this.events.onMessage(packet, label);
      if (label === "video" && message?.type === "video_frame") this.clearDeadline();
    };
    channel.onerror = channel.onclose = () => this.peerFailed(`WebRTC ${label} channel closed`);
    return channel;
  }

  private async offer(): Promise<void> {
    // Local gathering can start during setLocalDescription. The first signal must be the offer.
    let queued: string[] | null = [];
    let complete = false;
    this.peer.onicecandidate = ({ candidate }) => {
      if (this.closed || complete) return;
      if (candidate?.candidate) {
        if (candidate.type && candidate.type !== "host") return;
        if (candidate.protocol && candidate.protocol !== "udp") return;
      } else {
        complete = true;
      }
      const json = JSON.stringify(candidate?.candidate ? {
        type: "ice_candidate", candidate: candidate.candidate,
        sdpMid: candidate.sdpMid, sdpMLineIndex: candidate.sdpMLineIndex,
      } : { type: "ice_complete" });
      if (queued) queued.push(json);
      else this.sendSignal(json);
    };
    const offer = await this.peer.createOffer();
    if (this.closed || this.failing) return;
    await this.peer.setLocalDescription(offer);
    if (this.closed || this.failing) return;
    this.stage = "answer";
    this.sendSignal(JSON.stringify({ type: "offer", sdp: offer.sdp }));
    for (const json of queued) this.sendSignal(json);
    queued = null;
  }

  private sendSignal(json: string): void {
    if (this.closed || this.failing || this.socket.readyState !== WebSocket.OPEN) return;
    try {
      this.socket.send(json);
    } catch {
      this.peerFailed("WebRTC signaling send failed");
    }
  }

  private async receive(data: unknown): Promise<void> {
    if (this.closed) return;
    if (typeof data !== "string") throw new Error("Expected a signaling message");
    const signal: Signal = JSON.parse(data);
    if (this.failing && signal.type !== "error") return;
    switch (signal.type) {
      case "answer":
        this.stage = "ice";
        return this.peer.setRemoteDescription({ type: "answer", sdp: signal.sdp });
      case "ice_candidate":
        this.remoteCandidates += 1;
        return this.peer.addIceCandidate({
          candidate: signal.candidate,
          sdpMid: signal.sdpMid,
          // The offer has one application section. Browsers require at least one locator.
          sdpMLineIndex: signal.sdpMLineIndex ?? (signal.sdpMid == null ? 0 : null),
        });
      case "ice_complete":
        return this.peer.addIceCandidate(null);
      case "error":
        this.finish(1011, signal.message);
        return;
      default:
        throw new Error("Unexpected signaling message");
    }
  }

  // Browsers hide the HTTP status of a rejected WebSocket upgrade, including 401 and 404.
  private async checkUpgrade(): Promise<void> {
    try {
      const response = await fetch("/api/session", {
        credentials: "same-origin", cache: "no-store", signal: this.lifetime.signal,
      });
      if (response.status === 401 || response.status === 403) {
        this.finish(1008, "Authentication required");
        return;
      }
      if (response.ok) {
        const body = await response.json();
        if (body?.authenticated === false) {
          this.finish(1008, "Authentication required");
          return;
        }
        if (body?.webrtcEnabled === false) {
          this.events.onHostWebrtcDisabled?.();
          this.finish(1008, "WebRTC is disabled on this host");
          return;
        }
      }
    } catch {
      // An unreachable host is eligible for normal transport recovery.
    }
    this.finish(1006, "WebRTC signaling unavailable");
  }

  private async sampleStats(): Promise<void> {
    if (!this.isOpen || !this.peer.getStats) return;
    try {
      const report = await this.peer.getStats();
      if (!this.isOpen) return;
      const pair = selectedPair(report);
      if (pair) {
        const remote = report.get(pair.remoteCandidateId);
        const local = report.get(pair.localCandidateId);
        const family = candidateFamily(remote?.address ?? remote?.ip) ?? candidateFamily(local?.address ?? local?.ip);
        const rtt = pair.currentRoundTripTime;
        this.events.onStats(family, rtt != null && Number.isFinite(rtt) && rtt >= 0 ? rtt * 1000 : null);
      }
    } catch {
      // ICE statistics are optional and may be redacted.
    }
    if (this.isOpen) this.statsTimer = window.setTimeout(() => void this.sampleStats(), STATS_INTERVAL_MS);
  }

  private timeoutReason(): string {
    switch (this.stage) {
      case "signaling":
        return "WebRTC signaling timed out";
      case "offer":
      case "answer":
        return "WebRTC SDP negotiation timed out";
      case "ice":
        return this.remoteCandidates === 0
          ? "WebRTC ICE timed out (no host UDP candidates received)"
          : "WebRTC ICE timed out (no direct LAN/IPv6 UDP path)";
      case "channels":
        return "WebRTC data channels timed out";
      default:
        return "WebRTC connection timed out";
    }
  }

  private clearDeadline(): void {
    if (this.deadline !== null) window.clearTimeout(this.deadline);
    this.deadline = null;
  }

  private peerFailed(reason: string): void {
    if (this.closed || this.failing) return;
    this.failing = true;
    // The host can reset both SCTP streams before signaling a normal takeover.
    this.clearDeadline();
    this.deadline = window.setTimeout(() => this.finish(1011, reason), SIGNAL_CLOSE_GRACE_MS);
  }

  private finish(code: number, reason: string): void {
    if (this.closed) return;
    this.close("session ended");
    this.events.onClose(code, reason);
  }

  close(reason: string): void {
    if (this.closed) return;
    this.lifetime.abort();
    this.clearDeadline();
    if (this.statsTimer !== null) window.clearTimeout(this.statsTimer);
    this.control.close();
    this.video.close();
    this.peer.close();
    if (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) {
      this.socket.close(1000, reason);
    }
  }
}
