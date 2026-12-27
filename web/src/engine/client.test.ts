import { afterEach, describe, expect, it, vi } from "vitest";
import { MirrorAudioPlayer } from "./audio";
import { MirrorClient, RECONNECT_BACKOFF_MS, shouldAutoReconnect, type MirrorClientOptions } from "./client";
import { MirrorVideoDecoder, selectHevcProbeCodecs } from "./decoder";
import { selectActiveFilter, WebGpuVideoRenderer } from "./renderer";
import {
  CAP_FLAG_HEVC_420,
  CAP_FLAG_HEVC_422,
  encodeClipboardImageReady,
  MessageType,
  STREAM_INFO_HEADER_LEN,
  VIDEO_FRAME_HEADER_LEN,
} from "./protocol";

function createTestClient(options: Partial<MirrorClientOptions> = {}) {
  const canvas = {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    focus: vi.fn(),
    setPointerCapture: vi.fn(),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    getContext: () => null,
  } as unknown as HTMLCanvasElement;

  return new MirrorClient({
    canvas,
    isInputPaused: () => false,
    ...options,
  });
}

describe("MirrorClient clipboard image sync", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("uploads identical image bytes once per viewer across reconnects", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    const sockets: URL[] = [];
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", class {
      constructor(url: string) { sockets.push(new URL(url)); }
      close() {}
    });
    const client = createTestClient({ wsUrl: "wss://localhost/ws?mode=test" });
    for (const index of [0, 1]) {
      client.connect();
      const viewer = sockets[index].searchParams.get("viewer");
      expect(viewer).toBeTruthy();
      expect(sockets[index].searchParams.get("mode")).toBe("test");
      expect(await client.uploadClipboardImage(new Uint8Array([42]))).toBe(true);
      expect(await client.uploadClipboardImage(new Uint8Array([42]))).toBe(false);
      const upload = new URL(fetchMock.mock.calls[index][0], "https://localhost");
      expect(upload.searchParams.get("viewer")).toBe(viewer);
      client.disconnect();
    }
    expect(sockets[0].search).not.toBe(sockets[1].search);
  });

  it("cancels pending clipboard reads and resets text deduplication on direct reconnect", async () => {
    const send = vi.fn();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", class {
      static OPEN = 1;
      readyState = 1;
      send = send;
      close() {}
    });
    let finishRead!: (items: unknown[]) => void;
    const read = vi.fn().mockImplementationOnce(() => new Promise((resolve) => {
      finishRead = resolve;
    })).mockRejectedValue(new Error("use text"));
    vi.stubGlobal("navigator", { clipboard: { read, readText: async () => "same text" } });
    const client = createTestClient({ wsUrl: "wss://localhost/ws" });
    client.connect();
    client.sendClipboardText("same text");
    const pending = client.syncClipboardFromBrowser();
    const transfer = client.uploadClipboardImage(new Uint8Array([1]), "image");
    const signal = fetchMock.mock.calls[0][1].signal;
    client.connect();
    expect(signal.aborted).toBe(true);
    finishRead([{ types: ["image/png"], getType: async () => new Blob(["prior image"]) }]);
    expect(await pending).toBe(false);
    expect(await transfer).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await client.syncClipboardFromBrowser()).toBe(true);
    expect(await client.syncClipboardFromBrowser()).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
    client.disconnect();
  });

  it("permits a deduplicated paste but cancels a rejected image upload", async () => {
    vi.stubGlobal("window", globalThis);
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: false, status: 409 }).mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("navigator", { clipboard: { read: async () => [
      { types: ["image/png"], getType: async () => new Blob(["png"]) },
    ] } });
    const client = createTestClient();
    const paste = () => client["syncClipboardFromBrowserWithTimeout"](1500);
    expect(await paste()).toBe(false);
    expect(await paste()).toBe(true);
    expect(await paste()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("discards a clipboard read that resolves after the paste timeout", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    let finishRead!: (items: unknown[]) => void;
    const read = () => new Promise((resolve) => { finishRead = resolve; });
    vi.stubGlobal("navigator", { clipboard: { read } });
    const client = createTestClient();
    const paste = client["syncClipboardFromBrowserWithTimeout"](100);
    await vi.advanceTimersByTimeAsync(100);
    expect(await paste).toBe(false);
    const getType = vi.fn(async () => new Blob(["image"]));
    finishRead([{ types: ["image/png"], getType }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(getType).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("resets lastSyncedImageFingerprint on clipboard_image_ready so the same image can be re-uploaded", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);

    const onRemoteClipboardImage = vi.fn();
    const client = createTestClient({ onRemoteClipboardImage });
    const pngA = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);

    // First upload succeeds; immediate duplicate upload is suppressed.
    expect(await client.uploadClipboardImage(pngA)).toBe(true);
    expect(await client.uploadClipboardImage(pngA)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Host announces a new image over WebSocket.
    const handleBinaryMessage = (
      client as unknown as { handleBinaryMessage: (buf: ArrayBuffer) => void }
    ).handleBinaryMessage.bind(client);
    handleBinaryMessage(encodeClipboardImageReady(9n, 1234));
    expect(onRemoteClipboardImage).toHaveBeenCalledWith({ imageId: "9", byteLen: 1234 });

    // Re-uploading image A must now succeed instead of being suppressed by stale fingerprint.
    expect(await client.uploadClipboardImage(pngA)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("records fingerprint when copying remote clipboard image so it is not re-uploaded back to host", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x02]);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => pngBytes.slice().buffer,
    });
    vi.stubGlobal("fetch", fetchMock);

    class FakeClipboardItem {
      items: Record<string, Blob | Promise<Blob>>;
      constructor(items: Record<string, Blob | Promise<Blob>>) {
        this.items = items;
      }
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);

    const writeMock = vi.fn(async (items: FakeClipboardItem[]) => {
      const entry = items[0].items["image/png"];
      await entry;
    });
    vi.stubGlobal("navigator", {
      clipboard: { write: writeMock },
    });

    const client = createTestClient();
    expect(await client.copyRemoteClipboardImage("42")).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(writeMock).toHaveBeenCalledTimes(1);

    // Subsequent upload of the same PNG bytes must be suppressed.
    expect(await client.uploadClipboardImage(pngBytes)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("logs a warning and skips upload when image exceeds 16 MiB limit", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const client = createTestClient();
    const oversized = new Uint8Array(16 * 1024 * 1024 + 1);
    expect(await client.uploadClipboardImage(oversized)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it("does not upload clipboard images read after a session ends", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    const item = {
      types: ["image/png"],
      getType: async () => new Blob(["image"]),
    };
    vi.stubGlobal("navigator", { clipboard: { read: async () => [item] } });
    const client = createTestClient();
    const sync = client.syncClipboardFromBrowser();
    client.disconnect();
    expect(await sync).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("aborts in-flight clipboard transfers on disconnect", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    const client = createTestClient();
    const transfer = client.uploadClipboardImage(new Uint8Array([1]), "image");
    client.disconnect();
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    expect(await transfer).toBe(false);
  });
});

function makeStreamInfoBuffer(codecString = "avc1.640033"): ArrayBuffer {
  const codecBytes = new TextEncoder().encode(codecString);
  const buf = new ArrayBuffer(STREAM_INFO_HEADER_LEN + codecBytes.byteLength);
  const view = new DataView(buf);
  view.setUint8(0, 1); // version
  view.setUint8(1, MessageType.StreamInfo);
  view.setUint8(2, 0); // h264
  view.setUint8(3, 1); // scaleFactor
  view.setUint32(4, 1280, false);
  view.setUint32(8, 720, false);
  view.setUint32(12, 60, false);
  view.setUint32(16, 9000, false);
  view.setUint32(20, 12000, false);
  new Uint8Array(buf, STREAM_INFO_HEADER_LEN).set(codecBytes);
  return buf;
}

describe("MirrorClient reconnect behavior", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("classifies close codes and reasons correctly in shouldAutoReconnect", () => {
    expect(shouldAutoReconnect(1000, "client disconnect", false)).toBe(false);
    expect(shouldAutoReconnect(1011, "server error", true)).toBe(false);
    expect(shouldAutoReconnect(1008, "policy", false)).toBe(false);
    expect(shouldAutoReconnect(4001, "closed", false)).toBe(false);
    expect(shouldAutoReconnect(4003, "closed", false)).toBe(false);
    expect(shouldAutoReconnect(1011, "Unauthorized session", false)).toBe(false);
    expect(shouldAutoReconnect(1011, "Screen Recording permission denied", false)).toBe(false);
    expect(shouldAutoReconnect(1011, "user declined capture", false)).toBe(false);

    expect(shouldAutoReconnect(1011, "capture stream restarted", false)).toBe(true);
    expect(shouldAutoReconnect(1006, "", false)).toBe(true);
  });

  it("does not reset reconnectAttempt on open+immediate 1011 close, caps backoff, and resets after StreamInfo", () => {
    vi.useFakeTimers();
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const sockets: FakeWebSocket[] = [];
    class FakeWebSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = FakeWebSocket.CONNECTING;
      binaryType = "arraybuffer";
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null =
        null;
      send = vi.fn();
      close = vi.fn();
      constructor(public url: string) {
        sockets.push(this);
      }
      open(): void {
        this.readyState = FakeWebSocket.OPEN;
        this.onopen?.();
      }
      triggerClose(code: number, reason: string): void {
        this.readyState = 3;
        this.onclose?.({ code, reason, wasClean: false });
      }
    }

    const fakeWindow = {
      location: { protocol: "https:", host: "127.0.0.1:8443" },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const fakeDocument = {
      hidden: false,
      hasFocus: () => false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("WebSocket", FakeWebSocket);

    const onReconnecting = vi.fn();
    const onDisconnected = vi.fn();
    const canvas = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      focus: vi.fn(),
      setPointerCapture: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
      getContext: () => null,
    } as unknown as HTMLCanvasElement;

    const client = new MirrorClient({
      canvas,
      wsUrl: "wss://127.0.0.1:8443/ws",
      isInputPaused: () => false,
      onReconnecting,
      onDisconnected,
    });
    vi.spyOn(
      client as unknown as { configureDecoderWithFallback: () => void },
      "configureDecoderWithFallback",
    ).mockImplementation(() => {});

    // Exhaust bounded backoff when onopen is always followed by immediate 1011 close.
    client.connect();
    for (let i = 0; i < RECONNECT_BACKOFF_MS.length; i += 1) {
      const ws = sockets[sockets.length - 1];
      ws.open();
      ws.triggerClose(1011, "pipeline failed");
      expect(onReconnecting).toHaveBeenNthCalledWith(
        i + 1,
        i + 1,
        RECONNECT_BACKOFF_MS[i],
        "pipeline failed (code 1011)",
      );
      vi.advanceTimersByTime(RECONNECT_BACKOFF_MS[i]);
    }
    const cappedWs = sockets[sockets.length - 1];
    cappedWs.open();
    cappedWs.triggerClose(1011, "pipeline failed");
    expect(onReconnecting).toHaveBeenCalledTimes(RECONNECT_BACKOFF_MS.length);
    expect(onDisconnected).toHaveBeenCalledWith("pipeline failed (code 1011)");

    // Fresh reconnect that receives StreamInfo resets backoff back to attempt 1 / 1000ms.
    client.connect();
    const ws1 = sockets[sockets.length - 1];
    ws1.open();
    ws1.triggerClose(1011, "temporary blip");
    expect(onDisconnected).toHaveBeenCalledTimes(2); // reconnectAttempt was still capped

    // Once StreamInfo arrives on a live connection, reconnectAttempt resets to 0.
    client.connect();
    const ws2 = sockets[sockets.length - 1];
    ws2.open();
    ws2.onmessage?.({ data: makeStreamInfoBuffer() });
    ws2.triggerClose(1011, "after stream info");
    expect(onReconnecting).toHaveBeenLastCalledWith(
      1,
      RECONNECT_BACKOFF_MS[0],
      "after stream info (code 1011)",
    );
  });
});

function makeStreamInfoPacket(opts: {
  codecId: number;
  width: number;
  height: number;
  codecString: string;
}): ArrayBuffer {
  const codecBytes = new TextEncoder().encode(opts.codecString);
  const buf = new ArrayBuffer(STREAM_INFO_HEADER_LEN + codecBytes.byteLength);
  const view = new DataView(buf);
  view.setUint8(0, 1);
  view.setUint8(1, MessageType.StreamInfo);
  view.setUint8(2, opts.codecId);
  view.setUint8(3, 2);
  view.setUint32(4, opts.width, false);
  view.setUint32(8, opts.height, false);
  view.setUint32(12, 60, false);
  view.setUint32(16, 18000, false);
  view.setUint32(20, 24000, false);
  new Uint8Array(buf, STREAM_INFO_HEADER_LEN).set(codecBytes);
  return buf;
}

function makeVideoFramePacket(seq: number, timestampUs: bigint, keyframe = false): ArrayBuffer {
  const buf = new ArrayBuffer(VIDEO_FRAME_HEADER_LEN + 4);
  const view = new DataView(buf);
  view.setUint8(0, 1);
  view.setUint8(1, MessageType.VideoFrame);
  view.setUint8(2, keyframe ? 0x01 : 0x00);
  view.setUint8(3, 0);
  view.setUint32(4, seq, false);
  view.setBigUint64(8, timestampUs, false);
  return buf;
}

function getSentCapabilityFlags(sendMock: ReturnType<typeof vi.fn>): number[] {
  const flags: number[] = [];
  for (const [arg] of sendMock.mock.calls) {
    if (arg instanceof ArrayBuffer && arg.byteLength >= 4) {
      const view = new DataView(arg);
      if (view.getUint8(1) === MessageType.ClientCapabilities) {
        flags.push(view.getUint8(2));
      }
    }
  }
  return flags;
}

describe("MirrorClient HEVC RExt probing, refinement debounce, and backpressure downgrade", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("selects resolution-appropriate HEVC probe codec strings", () => {
    expect(selectHevcProbeCodecs(1920, 1080)).toEqual({
      hevc420: "hvc1.1.6.L120.B0",
      hevc422: "hvc1.4.10.L120.BD.8",
    });
    expect(selectHevcProbeCodecs(2560, 1440)).toEqual({
      hevc420: "hvc1.1.6.L153.B0",
      hevc422: "hvc1.4.10.L153.BD.8",
    });
    expect(selectHevcProbeCodecs(3840, 2160)).toEqual({
      hevc420: "hvc1.1.6.L153.B0",
      hevc422: "hvc1.4.10.L153.BD.8",
    });
  });

  it("ignores delayed HEVC fallback and capability results after disconnect", async () => {
    vi.useFakeTimers();
    vi.spyOn(MirrorVideoDecoder.prototype, "configure").mockImplementation(() => {});
    vi.spyOn(MirrorVideoDecoder, "isCodecSupported").mockResolvedValue(false);
    const onCapabilities = vi.fn();
    const client = createTestClient({ onCapabilitiesProbed: onCapabilities });
    const message = makeStreamInfoPacket({
      codecId: 2,
      width: 3840,
      height: 2160,
      codecString: "hvc1.4.10.L153.BD.8",
    });
    const engine = client as unknown as { handleBinaryMessage: (data: ArrayBuffer) => void };
    engine.handleBinaryMessage(message);
    client.disconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(onCapabilities).not.toHaveBeenCalled();
  });

  it("probes at StreamInfo resolution, falls back after 500ms if StreamInfo is delayed, and debounces codecString refinement", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const sockets: FakeSocket[] = [];
    class FakeSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = FakeSocket.CONNECTING;
      binaryType = "arraybuffer";
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      constructor(public url: string) {
        sockets.push(this);
      }
      open(): void {
        this.readyState = FakeSocket.OPEN;
        this.onopen?.();
      }
    }

    const configuredConfigs: VideoDecoderConfig[] = [];
    class FakeVideoDecoder {
      state: CodecState = "unconfigured";
      decodeQueueSize = 0;
      static isConfigSupported = vi.fn().mockResolvedValue({ supported: true });
      configure(config: VideoDecoderConfig): void {
        this.state = "configured";
        configuredConfigs.push(config);
      }
      decode(): void {}
      close(): void {
        this.state = "closed";
      }
    }

    const fakeWindow = {
      location: { protocol: "https:", host: "127.0.0.1:8443" },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const fakeDocument = {
      hidden: false,
      hasFocus: () => false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("VideoDecoder", FakeVideoDecoder);

    const probeVideoSpy = vi
      .spyOn(MirrorVideoDecoder, "probeVideoCapabilities")
      .mockResolvedValue({ h264: true, hevc420: true, hevc422: true });
    vi.spyOn(MirrorAudioPlayer, "probeOpusSupport").mockResolvedValue(true);

    const onStreamInfo = vi.fn();
    const canvas = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      focus: vi.fn(),
      setPointerCapture: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
      getContext: () => null,
    } as unknown as HTMLCanvasElement;

    const client = new MirrorClient({
      canvas,
      wsUrl: "wss://127.0.0.1:8443/ws",
      isInputPaused: () => false,
      onStreamInfo,
    });

    client.connect();
    const ws = sockets[0];
    ws.open();
    // Must wait for StreamInfo rather than probing immediately at 1080p.
    expect(probeVideoSpy).not.toHaveBeenCalled();

    // First StreamInfo arrives at 4K with default HEVC 4:2:2 codecString.
    ws.onmessage?.({
      data: makeStreamInfoPacket({
        codecId: 2,
        width: 3840,
        height: 2160,
        codecString: "hvc1.4.10.L153.BD.8",
      }),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(probeVideoSpy).toHaveBeenCalledTimes(1);
    expect(probeVideoSpy).toHaveBeenCalledWith(3840, 2160);
    expect(configuredConfigs).toHaveLength(1);
    expect(configuredConfigs[0].codec).toBe("hvc1.4.10.L153.BD.8");

    // Refined StreamInfo arrives for the same codec & resolution; VideoDecoder must NOT be rebuilt.
    ws.onmessage?.({
      data: makeStreamInfoPacket({
        codecId: 2,
        width: 3840,
        height: 2160,
        codecString: "hvc1.4.10.L153.B0.8",
      }),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(configuredConfigs).toHaveLength(1);
    expect(onStreamInfo).toHaveBeenCalledTimes(2);
    expect(onStreamInfo).toHaveBeenLastCalledWith(
      expect.objectContaining({ codecString: "hvc1.4.10.L153.B0.8" }),
    );

    // A second client that never receives StreamInfo falls back to 1080p probe after 500ms.
    const client2 = new MirrorClient({
      canvas,
      wsUrl: "wss://127.0.0.1:8443/ws",
      isInputPaused: () => false,
    });
    client2.connect();
    sockets[1].open();
    await vi.advanceTimersByTimeAsync(500);
    expect(probeVideoSpy).toHaveBeenLastCalledWith(1920, 1080);

    client.disconnect();
    client2.disconnect();
  });

  it("downgrades hevc_422 after sustained backpressure in auto mode, but not when explicitly selected", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const sockets: FakeSocket[] = [];
    class FakeSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = FakeSocket.CONNECTING;
      binaryType = "arraybuffer";
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      constructor(public url: string) {
        sockets.push(this);
      }
      open(): void {
        this.readyState = FakeSocket.OPEN;
        this.onopen?.();
      }
    }

    class FakeEncodedVideoChunk {
      type: EncodedVideoChunkType;
      timestamp: number;
      constructor(init: EncodedVideoChunkInit) {
        this.type = init.type;
        this.timestamp = init.timestamp;
      }
    }

    class FakeVideoDecoder {
      state: CodecState = "unconfigured";
      decodeQueueSize = 0;
      static isConfigSupported = vi.fn().mockResolvedValue({ supported: true });
      configure(): void {
        this.state = "configured";
      }
      decode(): void {}
      close(): void {
        this.state = "closed";
      }
    }

    const fakeWindow = {
      location: { protocol: "https:", host: "127.0.0.1:8443" },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const fakeDocument = {
      hidden: false,
      hasFocus: () => false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("VideoDecoder", FakeVideoDecoder);
    vi.stubGlobal("EncodedVideoChunk", FakeEncodedVideoChunk);

    vi.spyOn(MirrorVideoDecoder, "probeVideoCapabilities").mockResolvedValue({
      h264: true,
      hevc420: true,
      hevc422: true,
    });
    vi.spyOn(MirrorAudioPlayer, "probeOpusSupport").mockResolvedValue(true);

    const canvas = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      focus: vi.fn(),
      setPointerCapture: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
      getContext: () => null,
    } as unknown as HTMLCanvasElement;

    const autoClient = new MirrorClient({
      canvas,
      wsUrl: "wss://127.0.0.1:8443/ws",
      initialCodecPreference: "auto",
      isInputPaused: () => false,
    });
    autoClient.connect();
    const autoWs = sockets[0];
    autoWs.open();
    autoWs.onmessage?.({
      data: makeStreamInfoPacket({
        codecId: 2,
        width: 3840,
        height: 2160,
        codecString: "hvc1.4.10.L153.BD.8",
      }),
    });
    await vi.advanceTimersByTimeAsync(0);

    // Simulate 3 backpressure drops within 15s.
    const autoDecoder = (autoClient as unknown as { decoder: MirrorVideoDecoder }).decoder;
    vi.spyOn(autoDecoder, "decode").mockReturnValue("dropped_backpressure");
    for (let i = 1; i <= 3; i += 1) {
      autoWs.onmessage?.({ data: makeVideoFramePacket(i, BigInt(i * 16_666)) });
      vi.advanceTimersByTime(1000);
    }
    const autoFlags = getSentCapabilityFlags(autoWs.send);
    expect(autoFlags.length).toBeGreaterThanOrEqual(2);
    // Initial capabilities advertised HEVC 4:2:2; downgraded capabilities clear HEVC 4:2:2 while keeping 4:2:0.
    expect(autoFlags[0] & CAP_FLAG_HEVC_422).toBe(CAP_FLAG_HEVC_422);
    expect(autoFlags[autoFlags.length - 1] & CAP_FLAG_HEVC_422).toBe(0);
    expect(autoFlags[autoFlags.length - 1] & CAP_FLAG_HEVC_420).toBe(CAP_FLAG_HEVC_420);

    // Re-probing on a resolution change must NOT re-enable permanently disabled hevc_422.
    autoWs.onmessage?.({
      data: makeStreamInfoPacket({
        codecId: 1,
        width: 2560,
        height: 1440,
        codecString: "hvc1.1.6.L153.B0",
      }),
    });
    await vi.advanceTimersByTimeAsync(0);
    const flagsAfterResize = getSentCapabilityFlags(autoWs.send);
    expect(flagsAfterResize[flagsAfterResize.length - 1] & CAP_FLAG_HEVC_422).toBe(0);

    // Explicit hevc_422 preference must NOT auto-downgrade on backpressure.
    const explicitClient = new MirrorClient({
      canvas,
      wsUrl: "wss://127.0.0.1:8443/ws",
      initialCodecPreference: "hevc_422",
      isInputPaused: () => false,
    });
    explicitClient.connect();
    const explicitWs = sockets[1];
    explicitWs.open();
    explicitWs.onmessage?.({
      data: makeStreamInfoPacket({
        codecId: 2,
        width: 3840,
        height: 2160,
        codecString: "hvc1.4.10.L153.BD.8",
      }),
    });
    await vi.advanceTimersByTimeAsync(0);
    const explicitDecoder = (explicitClient as unknown as { decoder: MirrorVideoDecoder }).decoder;
    vi.spyOn(explicitDecoder, "decode").mockReturnValue("dropped_backpressure");
    for (let i = 1; i <= 3; i += 1) {
      explicitWs.onmessage?.({ data: makeVideoFramePacket(i, BigInt(i * 16_666)) });
      vi.advanceTimersByTime(1000);
    }
    const explicitFlags = getSentCapabilityFlags(explicitWs.send);
    expect(explicitFlags).toHaveLength(1);
    expect(explicitFlags[0] & CAP_FLAG_HEVC_422).toBe(CAP_FLAG_HEVC_422);

    autoClient.disconnect();
    explicitClient.disconnect();
  });
});

describe("WebGPU renderer filter selection, init gating, and lossless canvas rebind", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("selects passthrough, catmull-rom, or lanczos2 based on scale ratio and manual override", () => {
    expect(selectActiveFilter(1920, 1080, 1920, 1080, "auto")).toBe("passthrough");
    expect(selectActiveFilter(3840, 2160, 1920, 1080, "auto")).toBe("lanczos2");
    expect(selectActiveFilter(2560, 1440, 1920, 1080, "auto")).toBe("catmull-rom");
    expect(selectActiveFilter(1280, 720, 2560, 1440, "auto")).toBe("catmull-rom");
    expect(selectActiveFilter(1920, 1080, 1920, 1080, "bilinear")).toBe("bilinear");
    expect(selectActiveFilter(1920, 1080, 1920, 1080, "lanczos2")).toBe("lanczos2");
    expect(selectActiveFilter(3840, 2160, 1920, 1080, "catmull-rom")).toBe("catmull-rom");
  });

  it("gates decoder.configure until WebGPU init completes without blocking capability probing, then requests a keyframe", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    let resolveInit!: () => void;
    const initPromise = new Promise<void>((resolve) => {
      resolveInit = resolve;
    });
    vi.spyOn(WebGpuVideoRenderer, "isSupported").mockReturnValue(true);
    vi.spyOn(WebGpuVideoRenderer.prototype, "init").mockReturnValue(initPromise);

    const sockets: FakeSocket[] = [];
    class FakeSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = FakeSocket.CONNECTING;
      binaryType = "arraybuffer";
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      constructor(public url: string) {
        sockets.push(this);
      }
      open(): void {
        this.readyState = FakeSocket.OPEN;
        this.onopen?.();
      }
    }

    const configuredConfigs: VideoDecoderConfig[] = [];
    class FakeVideoDecoder {
      state: CodecState = "unconfigured";
      decodeQueueSize = 0;
      static isConfigSupported = vi.fn().mockResolvedValue({ supported: true });
      configure(config: VideoDecoderConfig): void {
        this.state = "configured";
        configuredConfigs.push(config);
      }
      decode(): void {}
      close(): void {
        this.state = "closed";
      }
    }

    const fakeWindow = {
      location: { protocol: "https:", host: "127.0.0.1:8443" },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const fakeDocument = {
      hidden: false,
      hasFocus: () => false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("VideoDecoder", FakeVideoDecoder);

    const probeVideoSpy = vi
      .spyOn(MirrorVideoDecoder, "probeVideoCapabilities")
      .mockResolvedValue({ h264: true, hevc420: true, hevc422: true });
    vi.spyOn(MirrorAudioPlayer, "probeOpusSupport").mockResolvedValue(true);

    const canvas = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      focus: vi.fn(),
      setPointerCapture: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
      getContext: () => null,
    } as unknown as HTMLCanvasElement;

    const client = new MirrorClient({
      canvas,
      wsUrl: "wss://127.0.0.1:8443/ws",
      isInputPaused: () => false,
    });
    client.connect();
    const ws = sockets[0];
    ws.open();

    // First StreamInfo arrives while WebGPU init is still pending.
    ws.onmessage?.({
      data: makeStreamInfoPacket({
        codecId: 2,
        width: 3840,
        height: 2160,
        codecString: "hvc1.4.10.L153.BD.8",
      }),
    });
    // Refined StreamInfo arrives before init completes.
    ws.onmessage?.({
      data: makeStreamInfoPacket({
        codecId: 2,
        width: 3840,
        height: 2160,
        codecString: "hvc1.4.10.L153.B0.8",
      }),
    });
    await vi.advanceTimersByTimeAsync(0);

    // Capability probing must NOT wait for renderer.init(), while decoder.configure() IS gated.
    expect(probeVideoSpy).toHaveBeenCalledWith(3840, 2160);
    expect(configuredConfigs).toHaveLength(0);

    // Complete renderer.init() -> configures with latest pendingStreamInfo and requests a keyframe.
    resolveInit();
    await vi.advanceTimersByTimeAsync(0);

    expect(configuredConfigs).toHaveLength(1);
    expect(configuredConfigs[0].codec).toBe("hvc1.4.10.L153.B0.8");
    const sentTypes = ws.send.mock.calls.map(([arg]) =>
      arg instanceof ArrayBuffer ? new DataView(arg).getUint8(1) : -1,
    );
    expect(sentTypes).toContain(MessageType.KeyFrameRequest);

    // Rebinding to a fresh Canvas2D element keeps WebSocket open and requests a keyframe.
    const nextCanvas = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      focus: vi.fn(),
      setPointerCapture: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 100 }),
      getContext: () => null,
    } as unknown as HTMLCanvasElement;

    ws.send.mockClear();
    client.rebindCanvas(nextCanvas);
    expect(ws.close).not.toHaveBeenCalled();
    expect(client.getRenderDiagnostics().backend).toBe("canvas2d");
    const rebindTypes = ws.send.mock.calls.map(([arg]) =>
      arg instanceof ArrayBuffer ? new DataView(arg).getUint8(1) : -1,
    );
    expect(rebindTypes).toContain(MessageType.KeyFrameRequest);

    client.disconnect();
  });

  it("re-renders locally on CAS sharpness changes without requesting a keyframe, and requests one only on WebGPU scalingMode change", async () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    class FakeSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = FakeSocket.CONNECTING;
      binaryType = "arraybuffer";
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      constructor(public url: string) {
        sockets.push(this);
      }
      open(): void {
        this.readyState = FakeSocket.OPEN;
        this.onopen?.();
      }
    }

    const fakeWindow = {
      location: { protocol: "https:", host: "127.0.0.1:8443" },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const fakeDocument = {
      hidden: false,
      hasFocus: () => false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("WebSocket", FakeSocket);

    vi.spyOn(WebGpuVideoRenderer, "isSupported").mockReturnValue(true);
    vi.spyOn(WebGpuVideoRenderer.prototype, "init").mockResolvedValue(undefined);
    const rerenderSpy = vi
      .spyOn(WebGpuVideoRenderer.prototype, "rerenderLastFrame")
      .mockReturnValue(true);
    vi.spyOn(MirrorVideoDecoder, "probeVideoCapabilities").mockResolvedValue({
      h264: true,
      hevc420: true,
      hevc422: true,
    });
    vi.spyOn(MirrorAudioPlayer, "probeOpusSupport").mockResolvedValue(true);

    const canvas = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      focus: vi.fn(),
      setPointerCapture: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
      getContext: () => null,
    } as unknown as HTMLCanvasElement;

    const client = new MirrorClient({
      canvas,
      wsUrl: "wss://127.0.0.1:8443/ws",
      isInputPaused: () => false,
    });
    client.connect();
    const ws = sockets[0];
    ws.open();
    await vi.advanceTimersByTimeAsync(0);

    ws.send.mockClear();
    rerenderSpy.mockClear();

    // Adjusting CAS sharpness re-renders locally with zero network keyframe requests.
    client.setRendererOptions({ casSharpness: 0.5 });
    client.setRendererOptions({ casSharpness: 0.75 });
    expect(rerenderSpy).toHaveBeenCalledTimes(2);
    const casSentTypes = ws.send.mock.calls.map(([arg]) =>
      arg instanceof ArrayBuffer ? new DataView(arg).getUint8(1) : -1,
    );
    expect(casSentTypes).not.toContain(MessageType.KeyFrameRequest);

    // Changing scalingMode on WebGPU requests a keyframe so Pass 1 re-runs on a still desktop.
    client.setRendererOptions({ scalingMode: "lanczos2" });
    const scaleSentTypes = ws.send.mock.calls.map(([arg]) =>
      arg instanceof ArrayBuffer ? new DataView(arg).getUint8(1) : -1,
    );
    expect(scaleSentTypes).toContain(MessageType.KeyFrameRequest);

    // Setting the same scalingMode again does not send another keyframe request.
    ws.send.mockClear();
    client.setRendererOptions({ scalingMode: "lanczos2" });
    const repeatSentTypes = ws.send.mock.calls.map(([arg]) =>
      arg instanceof ArrayBuffer ? new DataView(arg).getUint8(1) : -1,
    );
    expect(repeatSentTypes).not.toContain(MessageType.KeyFrameRequest);

    client.disconnect();
  });

  it("tracks rx/tx traffic bytes and resets window counters on auto-reconnect without false spikes", async () => {
    vi.useFakeTimers();

    const sockets: FakeSocket[] = [];
    class FakeSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readyState = FakeSocket.CONNECTING;
      binaryType = "blob";
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null =
        null;
      send = vi.fn();
      close = vi.fn();
      constructor(public url: string) {
        sockets.push(this);
      }
      open(): void {
        this.readyState = FakeSocket.OPEN;
        this.onopen?.();
      }
      receive(buf: ArrayBuffer): void {
        this.onmessage?.({ data: buf });
      }
      drop(): void {
        this.readyState = FakeSocket.CLOSED;
        this.onclose?.({ code: 1006, reason: "network lost", wasClean: false });
      }
    }

    const fakeWindow = {
      location: { protocol: "https:", host: "127.0.0.1:8443" },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const fakeDocument = {
      hidden: false,
      hasFocus: () => false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("WebSocket", FakeSocket);

    vi.spyOn(WebGpuVideoRenderer, "isSupported").mockReturnValue(false);
    vi.spyOn(MirrorVideoDecoder, "probeVideoCapabilities").mockResolvedValue({
      h264: true,
      hevc420: false,
      hevc422: false,
    });
    vi.spyOn(MirrorAudioPlayer, "probeOpusSupport").mockResolvedValue(false);

    const canvas = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      focus: vi.fn(),
      setPointerCapture: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
      getContext: () => ({ drawImage: vi.fn() }),
    } as unknown as HTMLCanvasElement;

    const statsSnapshots: Array<{
      rxKbps: number;
      txKbps: number;
      totalRxBytes: number;
      totalTxBytes: number;
    }> = [];
    const client = new MirrorClient({
      canvas,
      wsUrl: "wss://127.0.0.1:8443/ws",
      isInputPaused: () => false,
      onStats: (s) => {
        statsSnapshots.push({
          rxKbps: s.rxKbps,
          txKbps: s.txKbps,
          totalRxBytes: s.totalRxBytes,
          totalTxBytes: s.totalTxBytes,
        });
      },
    });

    client.connect();
    const ws1 = sockets[0];
    ws1.open();
    await vi.advanceTimersByTimeAsync(0);

    // Receive a 10,000-byte binary frame before the first 500ms stats tick, then drop the socket mid-window.
    const preDropFrame = new ArrayBuffer(10_000);
    ws1.receive(preDropFrame);
    expect(statsSnapshots).toHaveLength(0);

    ws1.drop();
    // Advance past first auto-reconnect backoff.
    await vi.advanceTimersByTimeAsync(RECONNECT_BACKOFF_MS[0]);
    expect(sockets).toHaveLength(2);
    const ws2 = sockets[1];
    ws2.open();
    await vi.advanceTimersByTimeAsync(0);

    // Send an uplink control message and receive a 2,000-byte frame after reconnect, then let one 500ms window elapse.
    client.setQualityPreset("high");
    ws2.receive(new ArrayBuffer(2_000));
    await vi.advanceTimersByTimeAsync(500);

    expect(statsSnapshots.length).toBeGreaterThanOrEqual(1);
    const firstAfterReconnect = statsSnapshots[0];
    // Window rxKbps should reflect only the 2,000 bytes (32 Kbps), NOT the stale 10,000 pre-drop bytes (192 Kbps).
    expect(firstAfterReconnect.rxKbps).toBe(32);
    // Cumulative totalRxBytes preserves both pre-drop and post-reconnect bytes.
    expect(firstAfterReconnect.totalRxBytes).toBe(12_000);
    expect(firstAfterReconnect.totalTxBytes).toBeGreaterThan(0);

    client.disconnect();
  });
});
