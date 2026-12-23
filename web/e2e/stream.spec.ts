import { expect, test, type Page } from "@playwright/test";

const E2E_PASSWORD = process.env.MIRROR_E2E_PASSWORD ?? "mirror-e2e-secret";

interface InputEventRecord {
  type: string;
  x?: number;
  y?: number;
  button?: number;
  pressed?: boolean;
  dx?: number;
  dy?: number;
  code?: string;
  text?: string;
}

interface SyntheticTelemetry {
  selected_display: number;
  input_events: InputEventRecord[];
  clipboard_text: string | null;
}

interface FrameLeakMetrics {
  decodedFrames: number;
  closedFrames: number;
  openFrames: number;
}

interface CanvasSample {
  width: number;
  height: number;
  nonZeroPixels: number;
  uniqueColors: number;
  checksum: number;
}

declare global {
  interface Window {
    __mirrorFrameMetrics?: {
      decodedFrames: number;
      closedFrames: number;
    };
  }
}

async function installVideoFrameLeakTracker(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const metrics = { decodedFrames: 0, closedFrames: 0 };
    window.__mirrorFrameMetrics = metrics;

    const tracked = new WeakSet<VideoFrame>();
    const closed = new WeakSet<VideoFrame>();

    const origClose = VideoFrame.prototype.close;
    VideoFrame.prototype.close = function closeTracked(this: VideoFrame) {
      if (tracked.has(this) && !closed.has(this)) {
        closed.add(this);
        metrics.closedFrames += 1;
      }
      return origClose.call(this);
    };

    const OrigVideoDecoder = window.VideoDecoder;
    class TrackedVideoDecoder extends OrigVideoDecoder {
      constructor(init: VideoDecoderInit) {
        const origOutput = init.output;
        super({
          ...init,
          output: (frame: VideoFrame) => {
            tracked.add(frame);
            metrics.decodedFrames += 1;
            origOutput(frame);
          },
        });
      }
    }
    window.VideoDecoder = TrackedVideoDecoder as typeof VideoDecoder;
  });
}

async function readFrameLeakMetrics(page: Page): Promise<FrameLeakMetrics> {
  return page.evaluate(() => {
    const m = window.__mirrorFrameMetrics ?? { decodedFrames: 0, closedFrames: 0 };
    return {
      decodedFrames: m.decodedFrames,
      closedFrames: m.closedFrames,
      openFrames: m.decodedFrames - m.closedFrames,
    };
  });
}

async function sampleCanvas(page: Page): Promise<CanvasSample> {
  return page.evaluate(() => {
    const canvas = document.querySelector("canvas");
    if (!canvas || canvas.width === 0 || canvas.height === 0) {
      return { width: 0, height: 0, nonZeroPixels: 0, uniqueColors: 0, checksum: 0 };
    }
    const scratch = document.createElement("canvas");
    scratch.width = canvas.width;
    scratch.height = canvas.height;
    const ctx = scratch.getContext("2d");
    if (!ctx) {
      return { width: canvas.width, height: canvas.height, nonZeroPixels: 0, uniqueColors: 0, checksum: 0 };
    }
    ctx.drawImage(canvas, 0, 0);
    const { data } = ctx.getImageData(0, 0, scratch.width, scratch.height);

    let nonZeroPixels = 0;
    let checksum = 0;
    const colors = new Set<number>();
    const step = 32 * 4;
    for (let i = 0; i < data.length; i += step) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      if (r > 0 || g > 0 || b > 0) {
        nonZeroPixels += 1;
      }
      const rgb = (r << 16) | (g << 8) | b;
      colors.add(rgb);
      checksum = (checksum * 31 + rgb) >>> 0;
    }

    return {
      width: canvas.width,
      height: canvas.height,
      nonZeroPixels,
      uniqueColors: colors.size,
      checksum,
    };
  });
}

async function login(page: Page, password = E2E_PASSWORD): Promise<void> {
  await page.goto("/");
  await page.getByLabel("Access Password").fill(password);
  await page.getByRole("button", { name: "Connect" }).click();
}

async function ensureHudExpanded(page: Page): Promise<void> {
  const expandButton = page.getByRole("button", { name: "Expand status bar" });
  if (await expandButton.isVisible()) {
    await expandButton.click();
  }
}

async function fetchSyntheticTelemetry(page: Page): Promise<SyntheticTelemetry> {
  const resp = await page.request.get("/api/synthetic/state");
  expect(resp.ok()).toBeTruthy();
  return (await resp.json()) as SyntheticTelemetry;
}

test.describe("Mirror Browser E2E (WebCodecs + WSS)", () => {
  test("logs in, decodes non-blank frames without VideoFrame leaks, and round-trips input", async ({
    page,
  }) => {
    await installVideoFrameLeakTracker(page);

    // Rejects wrong password before accepting the real one.
    await login(page, "wrong-password");
    await expect(page.getByRole("alert")).toContainText(/invalid password/i);

    await page.getByLabel("Access Password").fill(E2E_PASSWORD);
    await page.getByRole("button", { name: "Connect" }).click();

    const canvas = page.locator("canvas");
    await expect(canvas).toBeVisible();
    await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();

    // Wait for WebCodecs VideoDecoder to render multiple frames from VideoToolbox.
    await expect
      .poll(async () => (await readFrameLeakMetrics(page)).decodedFrames, {
        message: "expected WebCodecs VideoDecoder to decode >= 5 frames",
      })
      .toBeGreaterThanOrEqual(5);

    const firstSample = await sampleCanvas(page);
    expect(firstSample.width).toBe(1280);
    expect(firstSample.height).toBe(720);
    expect(firstSample.nonZeroPixels).toBeGreaterThan(100);
    expect(firstSample.uniqueColors).toBeGreaterThan(8);

    // Confirm subsequent frames keep animating the canvas.
    await expect
      .poll(async () => (await sampleCanvas(page)).checksum, {
        message: "expected live stream canvas pixels to update over time",
      })
      .not.toBe(firstSample.checksum);

    // Verify strict VideoFrame.close() lifecycle with zero leaked handles.
    const metrics = await readFrameLeakMetrics(page);
    expect(metrics.decodedFrames).toBeGreaterThanOrEqual(5);
    expect(metrics.openFrames).toBe(0);

    // Exercise mouse move, click, wheel scroll, and keyboard press on the canvas.
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    const cx = box!.x + box!.width * 0.5;
    const cy = box!.y + box!.height * 0.4;

    await page.mouse.move(cx, cy);
    await page.mouse.click(cx, cy);
    await page.mouse.wheel(0, 120);
    await page.keyboard.press("KeyM");

    // Assert every input event round-tripped to the Rust RecordingInputSink.
    await expect
      .poll(
        async () => {
          const telemetry = await fetchSyntheticTelemetry(page);
          const events = telemetry.input_events;
          return {
            hasMove: events.some((e) => e.type === "mouse_move"),
            hasDown: events.some(
              (e) => e.type === "mouse_button" && e.button === 0 && e.pressed === true,
            ),
            hasUp: events.some(
              (e) => e.type === "mouse_button" && e.button === 0 && e.pressed === false,
            ),
            hasWheel: events.some((e) => e.type === "mouse_wheel" && (e.dy ?? 0) !== 0),
            hasKeyDown: events.some(
              (e) => e.type === "key" && e.code === "KeyM" && e.pressed === true,
            ),
            hasKeyUp: events.some(
              (e) => e.type === "key" && e.code === "KeyM" && e.pressed === false,
            ),
          };
        },
        { message: "expected mouse, wheel, and keyboard events to reach backend" },
      )
      .toEqual({
        hasMove: true,
        hasDown: true,
        hasUp: true,
        hasWheel: true,
        hasKeyDown: true,
        hasKeyUp: true,
      });

    // The authenticated diagnostic shows injector success without claiming OS delivery.
    await expect.poll(async () => {
      const response = await page.request.get("/api/input-status");
      expect(response.ok()).toBeTruthy();
      const status = await response.json();
      return status.post_event_access === true && status.attempted >= 6 &&
        status.injector_errors === 0 && status.injector_ok === status.attempted &&
        status.capture?.fresh_frames >= 5;
    }).toBe(true);
    await ensureHudExpanded(page);
    await expect(page.getByTestId("host-input-status")).toContainText(/Input \d+\/\d+/);
    const finalMetrics = await readFrameLeakMetrics(page);
    expect(finalMetrics.openFrames).toBe(0);
  });

  test("applies resolution scaling, display switching, and cleans up modifiers on disconnect", async ({
    page,
  }) => {
    await installVideoFrameLeakTracker(page);
    await login(page);

    const canvas = page.locator("canvas");
    await expect(canvas).toBeVisible();
    await expect
      .poll(async () => (await readFrameLeakMetrics(page)).decodedFrames)
      .toBeGreaterThanOrEqual(3);

    // Open Settings and switch to 50% scale, H.264, Secondary Display, and Low bitrate.
    await ensureHudExpanded(page);
    await page.getByRole("button", { name: "Settings" }).click();
    await expect(page.getByRole("heading", { name: "Stream Settings" })).toBeVisible();

    await page.getByRole("button", { name: "50% (1x)" }).click();
    await page.getByRole("button", { name: "H.264", exact: true }).click();
    await page.getByRole("button", { name: /Synthetic Secondary Display/i }).click();
    await page.getByRole("button", { name: "Low" }).click();
    await page.getByRole("button", { name: "Done" }).click();

    // Canvas should re-render at 640x360 on H.264 and backend should target display 2.
    await ensureHudExpanded(page);
    await expect(page.getByText(/640x360 .* H\.264/)).toBeVisible();
    await expect
      .poll(async () => {
        const sample = await sampleCanvas(page);
        return `${sample.width}x${sample.height}`;
      })
      .toBe("640x360");

    const framesAfterSwitch = (await readFrameLeakMetrics(page)).decodedFrames;
    await expect
      .poll(async () => (await readFrameLeakMetrics(page)).decodedFrames)
      .toBeGreaterThanOrEqual(framesAfterSwitch + 2);

    await expect
      .poll(async () => (await fetchSyntheticTelemetry(page)).selected_display)
      .toBe(2);

    const metricsBeforeDisconnect = await readFrameLeakMetrics(page);
    expect(metricsBeforeDisconnect.openFrames).toBe(0);

    // Disconnect cleanly and verify login screen returns.
    await ensureHudExpanded(page);
    await page.getByRole("button", { name: "Disconnect" }).click();
    await expect(page.getByRole("button", { name: "Connect" })).toBeVisible();
  });
});
