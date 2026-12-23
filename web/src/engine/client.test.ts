import { afterEach, describe, expect, it, vi } from "vitest";
import { MirrorClient } from "./client";
import { encodeClipboardImageReady } from "./protocol";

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
