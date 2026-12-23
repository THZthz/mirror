import { afterEach, describe, expect, it, vi } from "vitest";
import { MirrorClient, RECONNECT_BACKOFF_MS, shouldAutoReconnect } from "./client";
import { encodeClipboardImageReady, MessageType, STREAM_INFO_HEADER_LEN } from "./protocol";

function createTestClient(onRemoteClipboardImage?: (info: { imageId: string; byteLen: number }) => void) {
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
    onRemoteClipboardImage,
  });
}

describe("MirrorClient clipboard image sync", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("resets lastSyncedImageFingerprint on clipboard_image_ready so the same image can be re-uploaded", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);

    const onRemoteClipboardImage = vi.fn();
    const client = createTestClient(onRemoteClipboardImage);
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
