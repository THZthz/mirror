import type { AudioFramePacket } from "./protocol";

const TARGET_SAMPLE_RATE = 48_000;
const TARGET_CHANNELS = 2;
const INITIAL_BUFFER_SEC = 0.025;
const MAX_DRIFT_SEC = 0.12;

/**
 * Framework-free WebCodecs AudioDecoder + Web Audio API low-latency Opus player.
 * Guarantees AudioData.close() on every decoded frame to prevent decoder pipeline stalls.
 */
export class MirrorAudioPlayer {
  private context: AudioContext | null = null;
  private decoder: AudioDecoder | null = null;
  private nextPlayTime = 0;
  private enabled = false;

  static async probeOpusSupport(): Promise<boolean> {
    if (typeof AudioDecoder === "undefined") {
      return false;
    }
    try {
      const support = await AudioDecoder.isConfigSupported({
        codec: "opus",
        sampleRate: TARGET_SAMPLE_RATE,
        numberOfChannels: TARGET_CHANNELS,
      });
      return Boolean(support.supported);
    } catch {
      return false;
    }
  }

  async enable(): Promise<boolean> {
    if (typeof AudioDecoder === "undefined" || typeof AudioContext === "undefined") {
      return false;
    }
    if (!this.context) {
      this.context = new AudioContext({
        sampleRate: TARGET_SAMPLE_RATE,
        latencyHint: "interactive",
      });
    }
    if (this.context.state === "suspended") {
      await this.context.resume();
    }

    this.closeDecoder();
    this.nextPlayTime = this.context.currentTime + INITIAL_BUFFER_SEC;
    this.decoder = new AudioDecoder({
      output: (data) => this.playAudioData(data),
      error: (err) => {
        console.warn("[mirror-engine] AudioDecoder error:", err);
      },
    });
    this.decoder.configure({
      codec: "opus",
      sampleRate: TARGET_SAMPLE_RATE,
      numberOfChannels: TARGET_CHANNELS,
    });
    this.enabled = true;
    return true;
  }

  disable(): void {
    this.enabled = false;
    this.closeDecoder();
    if (this.context && this.context.state === "running") {
      void this.context.suspend();
    }
  }

  decode(pkt: AudioFramePacket): void {
    if (!this.enabled || !this.decoder || this.decoder.state !== "configured") {
      return;
    }
    if (this.decoder.decodeQueueSize > 8) {
      return;
    }
    const chunk = new EncodedAudioChunk({
      type: "key",
      timestamp: Number(pkt.timestampUs),
      data: pkt.payload,
    });
    this.decoder.decode(chunk);
  }

  private playAudioData(data: AudioData): void {
    try {
      const ctx = this.context;
      if (!ctx || !this.enabled || data.numberOfFrames === 0) {
        return;
      }
      const channels = Math.max(1, data.numberOfChannels);
      const frames = data.numberOfFrames;
      const buffer = ctx.createBuffer(channels, frames, data.sampleRate);

      if (data.format === "f32-planar") {
        for (let ch = 0; ch < channels; ch += 1) {
          const dest = buffer.getChannelData(ch);
          data.copyTo(dest, { planeIndex: ch, format: "f32-planar" });
        }
      } else {
        const interleaved = new Float32Array(frames * channels);
        data.copyTo(interleaved, { planeIndex: 0, format: "f32" });
        for (let ch = 0; ch < channels; ch += 1) {
          const dest = buffer.getChannelData(ch);
          for (let i = 0; i < frames; i += 1) {
            dest[i] = interleaved[i * channels + ch];
          }
        }
      }

      const now = ctx.currentTime;
      if (this.nextPlayTime < now || this.nextPlayTime - now > MAX_DRIFT_SEC) {
        this.nextPlayTime = now + INITIAL_BUFFER_SEC;
      }

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.start(this.nextPlayTime);
      this.nextPlayTime += buffer.duration;
    } finally {
      data.close();
    }
  }

  private closeDecoder(): void {
    if (this.decoder && this.decoder.state !== "closed") {
      this.decoder.close();
    }
    this.decoder = null;
  }

  close(): void {
    this.enabled = false;
    this.closeDecoder();
    if (this.context) {
      void this.context.close();
      this.context = null;
    }
  }
}
