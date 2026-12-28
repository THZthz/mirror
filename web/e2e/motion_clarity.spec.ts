import fs from "node:fs/promises";
import { expect, test } from "@playwright/test";

test("synthetic 4K stream at 75% retains coded pixels and fits viewport", async ({ page, baseURL }, testInfo) => {
  test.skip(!process.env.MIRROR_MOTION_TOKEN || !process.env.MIRROR_MOTION_PORT || baseURL !== `http://127.0.0.1:${process.env.MIRROR_MOTION_PORT}`, "Use the dedicated synthetic-only motion configuration");
  const token = process.env.MIRROR_MOTION_TOKEN!;
  await page.addInitScript(() => {
    // The frame and acknowledgement counters observe binary WebSocket packets.
    localStorage.setItem("mirror.transportPreference.v1", "wss");
    // Synthetic session must never read or write the machine clipboard.
    Object.defineProperty(navigator, "clipboard", {
      value: { readText: async () => "", writeText: async () => {} },
      configurable: true,
    });
    const metrics = { frames: 0, acks: 0, keyRequests: 0, output: 0, closed: 0,
      codedWidth: 0, codedHeight: 0, codec: "", maxQueue: 0 };
    Object.defineProperty(window, "__motionMetrics", { value: metrics });
    const OrigSocket = WebSocket;
    window.WebSocket = class extends OrigSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        this.addEventListener("message", (event) => {
          if (!(event.data instanceof ArrayBuffer)) return;
          const bytes = new Uint8Array(event.data);
          if (bytes[1] === 1) metrics.frames++;
        });
      }
      override send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
        if (data instanceof ArrayBuffer) {
          const bytes = new Uint8Array(data);
          // Keep remote input and clipboard updates out of this fixture.
          if (bytes[1] === 0x10 || bytes[1] === 0x0c) return;
          if (bytes[1] === 2) metrics.acks++;
          if (bytes[1] === 3) metrics.keyRequests++;
        }
        super.send(data);
      }
    };
    const tracked = new WeakSet<VideoFrame>();
    const originalClose = VideoFrame.prototype.close;
    VideoFrame.prototype.close = function () {
      if (tracked.delete(this)) metrics.closed++;
      return originalClose.call(this);
    };
    const OriginalDecoder = window.VideoDecoder;
    window.VideoDecoder = class extends OriginalDecoder {
      constructor(init: VideoDecoderInit) {
        super({ ...init, output(frame) {
          tracked.add(frame);
          metrics.output++;
          init.output(frame);
        }});
      }
      override configure(config: VideoDecoderConfig) {
        metrics.codedWidth = config.codedWidth ?? 0;
        metrics.codedHeight = config.codedHeight ?? 0;
        metrics.codec = config.codec;
        super.configure(config);
      }
      override decode(chunk: EncodedVideoChunk) {
        super.decode(chunk);
        metrics.maxQueue = Math.max(metrics.maxQueue, this.decodeQueueSize);
      }
    };
  });
  await page.goto("/");
  await page.getByLabel("Access Password").fill(token);
  await page.getByRole("button", { name: "Connect" }).click();
  const canvas = page.locator("canvas");
  await expect(canvas).toBeVisible();
  // Keep Settings accessible while waiting for the decoder and the viewport resize.
  await page.getByRole("button", { name: "Pin status bar", exact: true }).click();
  const settings = () => page.getByRole("button", { name: "Settings" }).click();
  await settings();
  await page.getByRole("button", { name: "75%", exact: true }).click();
  await page.getByRole("button", { name: "H.264", exact: true }).click();
  await page.getByRole("button", { name: "Done" }).click();
  async function metrics() {
    return page.evaluate(() => {
      const canvas = document.querySelector("canvas")!;
      const r = canvas.getBoundingClientRect();
      const m = (window as unknown as { __motionMetrics: { frames: number; acks: number;
        keyRequests: number; output: number; closed: number; codedWidth: number; codedHeight: number;
        codec: string; maxQueue: number } }).__motionMetrics;
      return { ...m, backingWidth: canvas.width, backingHeight: canvas.height,
        cssWidth: r.width, cssHeight: r.height, viewportWidth: innerWidth, viewportHeight: innerHeight,
        dpr: devicePixelRatio };
    });
  }
  await expect.poll(async () => {
    const m = await metrics(); return [m.codedWidth,m.codedHeight];
  }, {timeout: 30_000}).toEqual([2880,1620]);
  await expect.poll(async () => (await metrics()).codec).toMatch(/^avc1/);
  const actualCodecSupport = await page.evaluate(async () => {
    const config = { codedWidth: 2880, codedHeight: 1620, optimizeForLatency: true, hardwareAcceleration: "prefer-hardware" as const };
    return Object.fromEntries(await Promise.all(["avc1.640033", "hvc1.1.6.L153.B0", "hvc1.4.10.L153.BD.8"].map(async codec => [codec, !!(await VideoDecoder.isConfigSupported({...config,codec}).catch(() => ({supported:false}))).supported])));
  });
  const initial = await metrics();
  await expect.poll(async () => (await metrics()).acks, {timeout: 30_000}).toBeGreaterThan(initial.acks+15);
  const landscape = await metrics();
  expect([landscape.backingWidth, landscape.backingHeight]).toEqual([2560, 1440]);
  expect(landscape.cssWidth).toBeLessThanOrEqual(landscape.viewportWidth);
  expect(landscape.cssHeight).toBeLessThanOrEqual(landscape.viewportHeight);
  expect(landscape.cssWidth/landscape.cssHeight).toBeCloseTo(16/9, 2);
  expect(landscape.closed).toBe(landscape.output);
  expect(landscape.backingWidth / landscape.backingHeight).toBeCloseTo(16 / 9, 2);
  await page.setViewportSize({width: 800,height: 1200});
  // Wait for both the CSS fit and the device-pixel backing store to follow the resize.
  await expect.poll(async () => {
    const m = await metrics();
    return [m.cssWidth, m.cssHeight, m.backingWidth, m.backingHeight];
  }).toEqual([800, 450, 1600, 900]);
  const portrait = await metrics();
  expect(portrait.cssWidth/portrait.cssHeight).toBeCloseTo(16/9, 2);
  expect(portrait.backingWidth / portrait.backingHeight).toBeCloseTo(16 / 9, 2);
  expect(portrait.codedWidth).toBe(2880);
  expect(portrait.codedHeight).toBe(1620);

  await settings();
  const hevc = page.getByRole("button", { name: "HEVC 4:2:0", exact: true });
  const enabled = await hevc.isEnabled();
  if (enabled) await hevc.click();
  await page.getByRole("button", { name: "Done" }).click();
  const before = await metrics();
  await expect.poll(async () => (await metrics()).acks, {timeout: 30_000}).toBeGreaterThan(before.acks+15);
  const after = await metrics();
  expect(after.codedWidth).toBe(2880);
  expect(after.codedHeight).toBe(1620);
  expect(after.backingWidth / after.backingHeight).toBeCloseTo(16 / 9, 2);
  expect(after.closed).toBe(after.output);
  expect(after.codec).toMatch(/^(avc1|hvc1|hev1)/);
  const evidence = { landscape, portrait, actualCodecSupport, hevcRequested: enabled, after };
  const path = testInfo.outputPath("motion-metrics.json");
  await fs.writeFile(path, JSON.stringify(evidence, null, 2));
  await testInfo.attach("motion-metrics", { path, contentType: "application/json" });
  console.log("Synthetic motion metrics", JSON.stringify(evidence));
});
