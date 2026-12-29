import { chromium, expect, test, type Page } from "@playwright/test";
import { encodeClipboardText, MessageType } from "../src/engine/protocol";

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
  shows_cursor: boolean;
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

interface RenderDiagnosticsSnapshot {
  backend: "webgpu" | "canvas2d";
  mode: "webgpu-direct" | "webgpu-cas" | "canvas2d";
  canvasFormat: string;
  sourceSize: { width: number; height: number };
  outputPhysicalSize: { width: number; height: number };
  activeFilter: string;
}

declare global {
  interface Window {
    __mirrorFrameMetrics?: {
      decodedFrames: number;
      closedFrames: number;
    };
    __mirrorDebug?: {
      rerenderLastFrame: () => boolean;
      getRenderDiagnostics: () => RenderDiagnosticsSnapshot;
    };
    __mirrorWsMetrics?: {
      created: number;
      closed: number;
      keyframeRequests: number;
    };
    __triggerWebGpuDeviceLost?: () => boolean;
    __takeover?: { waiting: boolean; closes: number[] };
  }
}

function trackSockets(page: Page) {
  const opened: string[] = [];
  const closed: string[] = [];
  page.on("websocket", (socket) => {
    const path = new URL(socket.url()).pathname;
    opened.push(path);
    socket.on("close", () => closed.push(path));
  });
  return { opened, closed };
}

async function prepareSyntheticViewer(page: Page, transport: "wss" | "auto" = "wss"): Promise<void> {
  await page.addInitScript((mode) => {
    if (mode === "wss") localStorage.setItem("mirror.transportPreference.v1", mode);
    // Switching tabs can trigger clipboard sync. Keep the machine clipboard out of traces.
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });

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
  }, transport);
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

async function readRenderDiagnostics(page: Page): Promise<RenderDiagnosticsSnapshot | null> {
  return page.evaluate(() => window.__mirrorDebug?.getRenderDiagnostics() ?? null);
}

async function sampleCanvas(page: Page): Promise<CanvasSample> {
  return page.evaluate(() => {
    const canvas = document.querySelector("canvas");
    if (!canvas || canvas.width === 0 || canvas.height === 0) {
      return { width: 0, height: 0, nonZeroPixels: 0, uniqueColors: 0, checksum: 0 };
    }
    // Synchronously re-render the last frame into the WebGPU swapchain in the same JS task
    // before drawImage() so Metal/WebGPU swapchain presentation does not read back blank.
    window.__mirrorDebug?.rerenderLastFrame();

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

async function closeGuardActive(page: Page): Promise<boolean> {
  return page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
}

test("streams over WebRTC in Auto and switches transports without logging out", async ({ page }) => {
  await page.goto("/");
  const canGather = await page.evaluate(async () => {
    const pc = new RTCPeerConnection({ iceServers: [] });
    pc.createDataChannel("probe");
    let found = false;
    await new Promise<void>((resolve) => {
      const timer = window.setTimeout(resolve, 1000);
      pc.onicecandidate = (e) => {
        if (e.candidate?.candidate) found = true;
        if (!e.candidate) { window.clearTimeout(timer); resolve(); }
      };
      void pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(() => resolve());
    });
    pc.close();
    return found;
  });
  test.skip(!canGather, "Browser gathered no host ICE candidates in this environment");
  const sockets = trackSockets(page);
  await prepareSyntheticViewer(page, "auto");
  await login(page);
  const decoded = async () => (await readFrameLeakMetrics(page)).decodedFrames;
  await expect.poll(decoded).toBeGreaterThan(5);
  expect(sockets.opened).toEqual(["/ws/rtc"]);
  expect(sockets.closed).toEqual([]);
  await page.keyboard.press("KeyJ");
  await expect.poll(async () => (await fetchSyntheticTelemetry(page)).input_events)
    .toContainEqual({ type: "key", code: "KeyJ", pressed: true });

  await ensureHudExpanded(page);
  await page.getByRole("button", { name: "Settings" }).click();
  const transport = page.getByRole("combobox", { name: "Transport" });
  const pipeline = page.getByTestId("pipeline-status");
  await expect(transport).toHaveValue("auto");
  await expect(pipeline).toContainText("WebRTC");
  await transport.selectOption("wss");
  await expect(pipeline).toContainText("WSS (dual)");
  await expect.poll(() => sockets.closed).toEqual(["/ws/rtc"]);
  const wssFrames = await decoded();
  await expect.poll(decoded).toBeGreaterThan(wssFrames + 5);
  await transport.selectOption("webrtc");
  await expect(pipeline).toContainText("WebRTC");
  const rtcFrames = await decoded();
  await expect.poll(decoded).toBeGreaterThan(rtcFrames + 5);
  expect(sockets.opened).toEqual(["/ws/rtc", "/ws/control", "/ws/video", "/ws/rtc"]);
  expect(await page.evaluate(() => localStorage.getItem("mirror.transportPreference.v1"))).toBe("webrtc");
});

test.describe("Mirror Browser E2E (WebCodecs + WSS)", () => {
  test("logs in, decodes non-blank frames without VideoFrame leaks, and round-trips input", async ({
    page,
  }) => {
    const sockets = trackSockets(page);
    await prepareSyntheticViewer(page);

    // Rejects wrong password before accepting the real one.
    await login(page, "wrong-password");
    await expect(page.getByRole("alert")).toHaveText("invalid credentials");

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
    expect(sockets.opened).toEqual(["/ws/control", "/ws/video"]);
    expect(sockets.closed).toEqual([]);

    // Verify source resolution & GPU badge via HUD & renderer diagnostics, and physical canvas 16:9 alignment.
    await ensureHudExpanded(page);
    await expect(page.getByText(/1280x720 .* GPU/)).toBeVisible();
    const diag = await readRenderDiagnostics(page);
    expect(diag).not.toBeNull();
    expect(diag!.backend).toBe("webgpu");
    expect(diag!.sourceSize).toEqual({ width: 1280, height: 720 });

    const firstSample = await sampleCanvas(page);
    expect(firstSample.width).toBeGreaterThan(0);
    expect(firstSample.height).toBeGreaterThan(0);
    expect(Math.abs(firstSample.width / firstSample.height - 16 / 9)).toBeLessThan(0.02);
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

  test("keeps Settings keys local and restores remote input after dismissal", async ({ page }) => {
    await prepareSyntheticViewer(page);
    await login(page);
    const canvas = page.locator("canvas");
    const settings = page.getByRole("button", { name: "Settings", exact: true });
    const dialog = page.getByRole("dialog");
    await expect(canvas).toHaveAttribute("tabindex", "0");
    await expect(page.locator("textarea")).toHaveCount(0);
    await expect(canvas).toBeFocused();
    await ensureHudExpanded(page);
    const start = (await fetchSyntheticTelemetry(page)).input_events.length;

    // Omit Space up under Meta, then activate the HUD with a native Space keystroke.
    await canvas.dispatchEvent("keydown", { code: "MetaLeft", key: "Meta", metaKey: true });
    await canvas.dispatchEvent("keydown", { code: "Space", key: " ", metaKey: true });
    await canvas.dispatchEvent("keyup", { code: "MetaLeft", key: "Meta" });
    for (const key of ["Escape", "Enter"]) {
      await settings.press("Space");
      await expect(dialog.getByRole("button", { name: "Close settings" })).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(dialog.getByRole("button", { name: /^Low/ })).toBeFocused();
      if (key === "Enter") await dialog.getByRole("button", { name: "Done" }).focus();
      await page.keyboard.down(key);
      await expect(dialog).toBeHidden();
      await expect(canvas).toBeFocused();
      await page.keyboard.down(key); // Auto-repeat after focus has returned to the stream.
      await page.keyboard.up(key);
    }
    await page.keyboard.press("KeyJ");
    const mappedMeta = expect.stringMatching(/^(Meta|Control)Left$/);
    await expect.poll(async () => {
      const { input_events } = await fetchSyntheticTelemetry(page);
      return input_events.slice(start).filter((event) => event.type === "key" || event.type === "unicode_text");
    }).toEqual([
      { type: "key", code: mappedMeta, pressed: true },
      { type: "key", code: "Space", pressed: true },
      { type: "key", code: "Space", pressed: false },
      { type: "key", code: mappedMeta, pressed: false },
      { type: "key", code: "KeyJ", pressed: true },
      { type: "key", code: "KeyJ", pressed: false },
    ]);
  });

  test("opens the collapsed HUD from the focused canvas and dismisses Keyboard using only keys", async ({ page }) => {
    await prepareSyntheticViewer(page);
    await login(page);
    const canvas = page.locator("canvas");
    const menu = page.getByRole("dialog", { name: "Keyboard", exact: true });
    await expect(page.getByRole("button", { name: "Expand status bar" })).toBeVisible();
    await expect(canvas).toBeFocused();
    const start = (await fetchSyntheticTelemetry(page)).input_events.length;

    await page.keyboard.press("Control+Alt+Shift+KeyK");
    await expect(menu.getByRole("button", { name: "Close keyboard menu" })).toBeFocused();
    await expect(menu.getByText("Ctrl+Alt+Shift+K")).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(menu.getByRole("button", { name: "Fullscreen + Lock" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(canvas).toBeFocused();
    await page.keyboard.press("KeyJ");
    await expect.poll(async () => (await fetchSyntheticTelemetry(page)).input_events
      .slice(start).filter((event) => event.type !== "mouse_move")).toEqual([
      { type: "key", code: expect.stringMatching(/^(Control|Meta)Left$/), pressed: true },
      { type: "key", code: "AltLeft", pressed: true },
      { type: "key", code: "ShiftLeft", pressed: true },
      { type: "release_all_modifiers" },
      { type: "key", code: "KeyJ", pressed: true },
      { type: "key", code: "KeyJ", pressed: false },
    ]);
  });

  test("keeps focus and all HUD buttons in view on narrow screens with long input counts", async ({ page }) => {
    await prepareSyntheticViewer(page);
    await page.route("**/api/input-status", (route) => route.fulfill({ json: {
      post_event_access: true, attempted: 123456789012, injector_ok: 123456789012, injector_errors: 0,
      capture: { fresh_frames: 10, last_fresh_age_ms: 123456789 },
    } }));
    await page.addInitScript((packet) => {
      const OriginalWebSocket = window.WebSocket;
      window.WebSocket = class extends OriginalWebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          this.addEventListener("open", () => {
            this.dispatchEvent(new MessageEvent("message", { data: new Uint8Array(packet).buffer }));
          });
        }
      };
    }, Array.from(new Uint8Array(encodeClipboardText("synthetic text"))));
    await login(page);
    const keyboard = page.getByRole("button", { name: "Keyboard", exact: true });
    await page.getByRole("button", { name: "Expand status bar" }).focus();
    await expect(keyboard).toBeFocused();
    await expect(page.getByTestId("host-input-status")).toContainText("123456789012/123456789012");
    for (const width of [320, 360]) {
      await page.setViewportSize({ width, height: 640 });
      for (const name of ["Copy Mac Clipboard", "Keyboard", "Fullscreen", "Settings", "Pin status bar", "Disconnect"]) {
        await expect(page.getByRole("button", { name, exact: true })).toBeInViewport({ ratio: 1 });
      }
    }
  });

  test("keeps HUD keyboard input local, sends Mac shortcuts and restores remote focus", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await prepareSyntheticViewer(page);
    await login(page);
    const canvas = page.locator("canvas");
    const keyboard = page.getByRole("button", { name: "Keyboard", exact: true });
    const menu = page.getByRole("dialog", { name: "Keyboard" });
    await expect(canvas).toBeFocused();
    await ensureHudExpanded(page);
    expect(await closeGuardActive(page)).toBe(false); // WebDriver must be able to reload.
    const start = (await fetchSyntheticTelemetry(page)).input_events.length;
    const inputs = async () => (await fetchSyntheticTelemetry(page)).input_events
      .slice(start).filter((event) => event.type !== "mouse_move");
    const release = { type: "release_all_modifiers" };

    await page.keyboard.down("ShiftLeft");
    await keyboard.click();
    await expect(menu.getByText("Windowed (Partial Capture)")).toBeVisible();
    await page.keyboard.up("ShiftLeft");
    await page.keyboard.press("Tab");
    await page.keyboard.press("KeyH");
    await page.keyboard.down("Escape");
    await expect(menu).toBeHidden();
    await expect(canvas).toBeFocused();
    await page.keyboard.down("Escape");
    await page.keyboard.up("Escape");
    await expect.poll(inputs).toEqual([{ type: "key", code: "ShiftLeft", pressed: true }, release]);

    await keyboard.press("Enter");
    const profiles = menu.getByRole("combobox", { name: "Keyboard profile" });
    await expect(profiles).toBeVisible();
    await profiles.selectOption("terminal");
    await expect(profiles).toHaveValue("terminal");
    await expect(menu.getByRole("button", { name: "Test & customize" })).toBeVisible();
    expect(await menu.evaluate((el) =>
      el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth,
    )).toBe(true);
    await menu.getByRole("button", { name: "⌘ Space" }).click();
    await expect(menu).toBeHidden();
    await expect(canvas).toBeFocused();

    await keyboard.click();
    await menu.getByRole("button", { name: "⌃ Space" }).click();
    await expect(menu).toBeHidden();
    await expect(canvas).toBeFocused();
    await page.keyboard.press("CapsLock");

    await keyboard.click();
    await menu.getByRole("button", { name: "Release All Stuck Keys" }).click();
    await expect(menu).toBeHidden();
    await expect(canvas).toBeFocused();

    await keyboard.click();
    await expect(menu).toBeVisible();
    await page.mouse.click(80, 600);
    await expect(menu).toBeHidden();
    await expect(canvas).toBeFocused();
    await page.keyboard.press("KeyJ");
    await expect.poll(inputs).toEqual([
      { type: "key", code: "ShiftLeft", pressed: true }, release,
      release, release, // Open the menu and switch profiles.
      { type: "key", code: "MetaLeft", pressed: true },
      { type: "key", code: "Space", pressed: true },
      { type: "key", code: "Space", pressed: false },
      { type: "key", code: "MetaLeft", pressed: false },
      release,
      { type: "key", code: "ControlLeft", pressed: true },
      { type: "key", code: "Space", pressed: true },
      { type: "key", code: "Space", pressed: false },
      { type: "key", code: "ControlLeft", pressed: false },
      { type: "key", code: "CapsLock", pressed: true },
      { type: "key", code: "CapsLock", pressed: false },
      release, release, // Open the menu and explicitly clear stuck keys.
      release, // The outside click dismisses the menu without a remote mouse press.
      { type: "key", code: "KeyJ", pressed: true },
      { type: "key", code: "KeyJ", pressed: false },
    ]);
  });

  test("preserves Right Ctrl through local dialogs and fullscreen exit without reading the clipboard", async ({ page }) => {
    await prepareSyntheticViewer(page);
    await page.addInitScript(() => localStorage.setItem("mirror.modifierMode.v1", "win_left_ctrl_to_cmd"));
    await login(page);
    const canvas = page.locator("canvas");
    await expect(canvas).toBeFocused();
    const clipboard = await page.evaluateHandle(() => {
      const metrics = { reads: 0 };
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          async read() { metrics.reads++; return []; },
          async readText() { metrics.reads++; return "synthetic text"; },
        },
      });
      return metrics;
    });

    for (const action of ["Keyboard", "Settings", "Exit Fullscreen"]) {
      if (action === "Exit Fullscreen") {
        await page.getByRole("button", { name: "Fullscreen", exact: true }).click();
        await expect(page.getByRole("button", { name: action })).toBeVisible();
      }
      const start = (await fetchSyntheticTelemetry(page)).input_events.length;
      await page.keyboard.down("ControlRight");
      if (action === "Exit Fullscreen") {
        await page.evaluate(() => document.exitFullscreen());
        await expect(page.getByRole("button", { name: "Fullscreen", exact: true })).toBeVisible();
      } else {
        // macOS treats a pointer click with Ctrl held as a context click.
        await page.getByRole("button", { name: action, exact: true }).dispatchEvent("click");
        await expect(page.getByRole("dialog")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(page.getByRole("dialog")).toBeHidden();
      }
      await expect(canvas).toBeFocused();
      await page.keyboard.press("KeyV");
      await page.keyboard.up("ControlRight");
      await expect.poll(async () => (await fetchSyntheticTelemetry(page)).input_events
        .slice(start).filter((event) => event.type !== "mouse_move")).toEqual([
        { type: "key", code: "ControlRight", pressed: true },
        { type: "release_all_modifiers" },
        { type: "key", code: "ControlRight", pressed: true },
        { type: "key", code: "KeyV", pressed: true },
        { type: "key", code: "KeyV", pressed: false },
        { type: "key", code: "ControlRight", pressed: false },
      ]);
      expect(await clipboard.jsonValue()).toEqual({ reads: 0 });
    }
  });

  test("keeps the default pointer, switches cursor capture live and restores the preference", async ({ page }) => {
    await prepareSyntheticViewer(page);
    await login(page);
    const canvas = page.locator("canvas");
    const settings = page.getByRole("button", { name: "Settings", exact: true });
    const local = page.getByRole("button", { name: "Local (Low Latency)" });
    const embedded = page.getByRole("button", { name: "Embedded (Host)" });
    const showsCursor = async () => (await fetchSyntheticTelemetry(page)).shows_cursor;
    const savedMode = () => page.evaluate(() => localStorage.getItem("mirror.cursorMode.v1"));
    await expect(canvas).toBeFocused();
    await expect.poll(showsCursor).toBe(false);
    await canvas.hover();
    await expect(canvas).toHaveCSS("cursor", "default");
    await ensureHudExpanded(page);
    await settings.click();
    await expect(local).toHaveAttribute("aria-pressed", "true");
    await embedded.click();
    await expect.poll(showsCursor).toBe(true);
    expect(await savedMode()).toBe("embedded");
    await expect(canvas).toHaveCSS("cursor", "default");
    await page.reload();
    await expect(canvas).toBeFocused();
    await ensureHudExpanded(page);
    await settings.click();
    await expect(embedded).toHaveAttribute("aria-pressed", "true");
    await expect.poll(showsCursor).toBe(true);
    await local.click();
    await expect.poll(showsCursor).toBe(false);
    expect(await savedMode()).toBe("local");
    await page.getByRole("button", { name: "Done" }).click();
    await expect(canvas).toBeFocused();
    await canvas.hover();
    await expect(canvas).toHaveCSS("cursor", "default");
  });

  test("restores the Everyday profile and close preference after reload", async ({ page }) => {
    await prepareSyntheticViewer(page);
    await login(page);
    const canvas = page.locator("canvas");
    const settings = page.getByRole("button", { name: "Settings", exact: true });
    const preferences = page.getByRole("button", { name: "Keyboard settings" });
    const everyday = page.getByRole("button", { name: "Everyday" });
    const guardSwitch = page.getByRole("switch", { name: /Warn before closing tab/ });
    await expect(canvas).toBeFocused();
    await ensureHudExpanded(page);
    await settings.click();
    await preferences.click();
    await everyday.click();
    await expect(guardSwitch).toBeChecked();
    await guardSwitch.click();
    await page.reload();
    await expect(canvas).toBeFocused();
    await ensureHudExpanded(page);
    await settings.click();
    await preferences.click();
    await expect(everyday).toHaveAttribute("aria-pressed", "true");
    await expect(guardSwitch).not.toBeChecked();
    await page.getByRole("button", { name: "Done" }).click();
    await expect(canvas).toBeFocused();

    const start = (await fetchSyntheticTelemetry(page)).input_events.length;
    await page.keyboard.press("ControlRight+KeyC");
    await page.keyboard.press("ControlLeft+KeyC");
    await expect.poll(async () => (await fetchSyntheticTelemetry(page)).input_events
      .slice(start).filter((event) => event.type === "key")).toEqual([
      { type: "key", code: "ControlRight", pressed: true },
      { type: "key", code: "KeyC", pressed: true },
      { type: "key", code: "KeyC", pressed: false },
      { type: "key", code: "ControlRight", pressed: false },
      { type: "key", code: "MetaLeft", pressed: true },
      { type: "key", code: "KeyC", pressed: true },
      { type: "key", code: "KeyC", pressed: false },
      { type: "key", code: "MetaLeft", pressed: false },
    ]);
  });

  test("records, edits and persists shortcuts without forwarding tester keys", async ({ page }) => {
    await prepareSyntheticViewer(page);
    await login(page);
    const canvas = page.locator("canvas");
    const menu = page.getByRole("dialog", { name: "Keyboard", exact: true });
    const settings = page.getByRole("dialog", { name: "Keyboard settings" });
    const tester = settings.getByRole("region", { name: "Shortcut tester" });
    const open = async () => {
      await ensureHudExpanded(page);
      await page.getByRole("button", { name: "Keyboard", exact: true }).click();
      await menu.getByRole("button", { name: "Test & customize" }).click();
      await expect(settings).toBeVisible();
    };
    const keys = async () => (await fetchSyntheticTelemetry(page)).input_events.filter((e) => e.type === "key");
    await open();
    await settings.getByRole("button", { name: "Everyday" }).click();
    await expect(tester.getByText("Copy", { exact: true })).toBeVisible();
    await settings.getByRole("button", { name: "Terminal" }).click();
    await expect(tester.getByText("Interrupt", { exact: true })).toBeVisible();
    const start = (await keys()).length;
    const record = tester.getByRole("button", { name: "Record shortcut" });
    await record.click();
    await page.keyboard.press("Escape");
    await expect(record).toBeVisible();
    await record.click();
    await page.keyboard.press("Control+Alt+Shift+KeyK");
    await expect(tester.getByText("Reserved by Mirror")).toBeVisible();
    await expect(tester.getByRole("button", { name: "Change" })).toHaveCount(0);
    await record.click();
    await page.keyboard.press("F8");
    await tester.getByRole("button", { name: "Change" }).click();
    await tester.getByLabel("Shortcut destination").selectOption("custom");
    await tester.getByRole("button", { name: "Mac Alt Left" }).click();
    await tester.getByRole("combobox", { name: "Mac key", exact: true }).selectOption("ArrowLeft");
    await tester.getByRole("button", { name: "Save mapping" }).click();
    await expect(tester.getByText("Move one word left")).toBeVisible();
    await tester.getByRole("button", { name: "Change" }).click();
    await tester.getByLabel("Shortcut destination").selectOption("ControlLeft+Space");
    await tester.getByRole("button", { name: "Update mapping" }).click();
    await expect(settings.getByText("Custom mappings · 1")).toBeVisible();
    await settings.getByRole("button", { name: "Done" }).click();
    await expect(canvas).toBeFocused();
    await page.keyboard.press("F8");
    const mapped = [
      { type: "key", code: "ControlLeft", pressed: true }, { type: "key", code: "Space", pressed: true },
      { type: "key", code: "Space", pressed: false }, { type: "key", code: "ControlLeft", pressed: false },
    ];
    await expect.poll(async () => (await keys()).slice(start)).toEqual(mapped);

    await page.reload();
    await expect(canvas).toBeFocused();
    const afterReload = (await keys()).length;
    await page.keyboard.press("F8");
    await expect.poll(async () => (await keys()).slice(afterReload)).toEqual(mapped);
    await open();
    await settings.getByRole("button", { name: "Edit F8" }).click();
    await expect(tester.getByLabel("Shortcut destination")).toHaveValue("ControlLeft+Space");
    await tester.getByRole("button", { name: "Cancel" }).click();
    await settings.getByRole("checkbox", { name: "Enable F8" }).uncheck();
    await settings.getByRole("button", { name: "Done" }).click();
    await page.keyboard.press("F8");
    await expect.poll(async () => (await keys()).slice(afterReload + mapped.length)).toEqual([
      { type: "key", code: "F8", pressed: true }, { type: "key", code: "F8", pressed: false },
    ]);
    await open();
    await settings.getByRole("button", { name: "Delete F8" }).click();
    await expect(settings.getByText("Custom mappings · 0")).toBeVisible();
  });

  test("routes browser and Mirror actions, pins favorites and fits a narrow viewport", async ({ page }) => {
    await prepareSyntheticViewer(page);
    await login(page);
    await ensureHudExpanded(page);
    const button = page.getByRole("button", { name: "Keyboard", exact: true });
    const menu = page.getByRole("dialog", { name: "Keyboard", exact: true });
    const settings = page.getByRole("dialog", { name: "Keyboard settings" });
    const tester = settings.getByRole("region", { name: "Shortcut tester" });
    await button.click();
    await menu.getByLabel("Search Mac actions").fill("Redo");
    await menu.getByRole("button", { name: "Pin Redo" }).click();
    await menu.getByRole("button", { name: "Favorites" }).click();
    await expect(menu.getByRole("button", { name: "Unpin Redo" })).toBeVisible();
    await page.setViewportSize({ width: 320, height: 640 });
    await expect.poll(() => menu.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
    await menu.getByRole("button", { name: "Test & customize" }).click();
    await settings.getByRole("button", { name: "Custom", exact: true }).click();
    await tester.getByRole("button", { name: "Choose keys" }).click();
    await tester.getByRole("button", { name: "Local Control Left" }).click();
    await tester.getByRole("combobox", { name: "Local key", exact: true }).selectOption("F7");
    await tester.getByRole("button", { name: "Change" }).click();
    await tester.getByLabel("Shortcut destination").selectOption("local");
    await tester.getByRole("button", { name: "Save mapping" }).click();
    await expect(tester.getByText("Keep on this computer")).toBeVisible();
    await tester.getByRole("button", { name: "Record shortcut" }).click();
    await page.keyboard.press("F8");
    await tester.getByRole("button", { name: "Change" }).click();
    await tester.getByLabel("Shortcut destination").selectOption("settings");
    await tester.getByRole("button", { name: "Save mapping" }).click();
    await expect.poll(() => tester.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
    await settings.getByRole("button", { name: "Done" }).click();
    const start = (await fetchSyntheticTelemetry(page)).input_events.length;
    const local = await page.locator("canvas").evaluate((canvas) =>
      ["keydown", "keyup"].map((name) => canvas.dispatchEvent(
        new KeyboardEvent(name, { code: "F7", cancelable: true, bubbles: true }))));
    expect(local).toEqual([true, true]);
    await page.keyboard.press("F8");
    await expect(page.getByRole("heading", { name: "Stream Settings" })).toBeVisible();
    await page.getByRole("button", { name: "Done" }).click();
    await page.keyboard.press("KeyJ");
    await expect.poll(async () => (await fetchSyntheticTelemetry(page)).input_events
      .slice(start).filter((e) => e.type === "key")).toEqual([
      { type: "key", code: "KeyJ", pressed: true }, { type: "key", code: "KeyJ", pressed: false },
    ]);
    await page.reload();
    await ensureHudExpanded(page);
    await button.click();
    await expect(menu.getByRole("button", { name: "Unpin Redo" })).toBeVisible();
  });

  test("exports, restores and temporarily bypasses custom modifier settings", async ({ page }) => {
    await prepareSyntheticViewer(page);
    await login(page);
    await ensureHudExpanded(page);
    const button = page.getByRole("button", { name: "Keyboard", exact: true });
    const menu = page.getByRole("dialog", { name: "Keyboard", exact: true });
    const settings = page.getByRole("dialog", { name: "Keyboard settings" });
    await button.click();
    await menu.getByRole("button", { name: "Test & customize" }).click();
    await settings.getByRole("button", { name: "Custom", exact: true }).click();
    await settings.getByText("Modifier keys", { exact: true }).click();
    const ctrl = settings.getByRole("combobox", { name: "Map Left Ctrl" });
    await ctrl.selectOption("AltRight");
    const downloading = page.waitForEvent("download");
    await settings.getByRole("button", { name: "Export" }).click();
    const download = await downloading;
    expect(download.suggestedFilename()).toBe("mirror-keyboard.json");
    await settings.getByRole("button", { name: "Reset profile" }).click();
    await settings.getByRole("button", { name: "Reset", exact: true }).click();
    await expect(ctrl).toHaveValue("ControlLeft");
    const upload = settings.locator('input[type="file"]');
    await upload.setInputFiles({ name: "invalid.json", mimeType: "application/json", buffer: Buffer.from("{}") });
    await expect(settings.getByRole("alert")).toContainText("Invalid keyboard file");
    await upload.setInputFiles(await download.path());
    await settings.getByRole("button", { name: "Replace all" }).click();
    await expect(ctrl).toHaveValue("AltRight");
    await settings.getByRole("button", { name: "Done" }).click();

    const start = (await fetchSyntheticTelemetry(page)).input_events.length;
    await page.keyboard.press("ControlLeft+KeyJ");
    await button.click();
    await menu.getByLabel("Bypass mappings").check();
    await menu.getByRole("button", { name: "Close keyboard menu" }).click();
    await expect(page.locator("canvas")).toBeFocused();
    await page.keyboard.press("ControlLeft+KeyJ");
    await expect.poll(async () => (await fetchSyntheticTelemetry(page)).input_events
      .slice(start).filter((e) => e.type === "key" && e.pressed).map((e) => e.code)).toEqual([
      "AltRight", "KeyJ", "ControlLeft", "KeyJ",
    ]);
  });

  test("retries Keyboard Lock, clears held keys on fullscreen exit and guards unlocked sessions", async ({ page }) => {
    await prepareSyntheticViewer(page);
    await page.addInitScript(() => {
      // Exercise the interactive guard using cancelable events without navigating away.
      Object.defineProperty(navigator, "webdriver", { value: false });
      let attempts = 0;
      Object.defineProperty(navigator, "keyboard", {
        configurable: true,
        value: {
          async lock() {
            if (++attempts === 1) throw new DOMException("Denied", "NotAllowedError");
          },
          unlock() {},
        },
      });
    });
    await login(page);
    const canvas = page.locator("canvas");
    const keyboard = page.getByRole("button", { name: "Keyboard", exact: true });
    const menu = page.getByRole("dialog", { name: "Keyboard" });
    const guarded = () => closeGuardActive(page);
    await expect(canvas).toBeFocused();
    await expect.poll(guarded).toBe(true);
    await ensureHudExpanded(page);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Keyboard settings" }).click();
    const guardSwitch = page.getByRole("switch", { name: /Warn before closing tab/ });
    await guardSwitch.click();
    await expect.poll(guarded).toBe(false);
    await guardSwitch.click();
    await page.getByRole("button", { name: "Done" }).click();
    await expect(canvas).toBeFocused();

    await keyboard.click();
    const close = menu.getByRole("button", { name: "Close keyboard menu" });
    await expect(close).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(menu.getByRole("button", { name: "Fullscreen + Lock" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(menu.getByText("Keyboard Lock failed")).toBeVisible();
    await expect(close).toBeFocused();
    await expect.poll(guarded).toBe(true);
    await page.keyboard.press("Tab");
    await expect(menu.getByRole("button", { name: "Retry Lock" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(menu.getByText("Keyboard Locked (Fullscreen)")).toBeVisible();
    await expect(close).toBeFocused();
    await expect.poll(guarded).toBe(false);
    await close.click();
    await expect(canvas).toBeFocused();

    const start = (await fetchSyntheticTelemetry(page)).input_events.length;
    await page.keyboard.down("ShiftLeft");
    await page.evaluate(() => document.exitFullscreen());
    await expect.poll(guarded).toBe(true);
    await page.keyboard.up("ShiftLeft");
    await expect.poll(async () => (await fetchSyntheticTelemetry(page)).input_events
      .slice(start).filter((event) => event.type !== "mouse_move")).toEqual([
      { type: "key", code: "ShiftLeft", pressed: true },
      { type: "release_all_modifiers" },
    ]);

    // Fullscreen initiated outside the HUD still checks for the Keyboard Lock API.
    await page.evaluate(() => {
      Object.defineProperty(navigator, "keyboard", { value: undefined });
      return document.documentElement.requestFullscreen();
    });
    await keyboard.click();
    await expect(menu.getByText("Keyboard Lock unavailable")).toBeVisible();
    await expect.poll(guarded).toBe(true);
    await page.getByRole("button", { name: "Disconnect" }).click();
    await expect(menu).toBeHidden();
    await expect.poll(guarded).toBe(false);
  });

  test("falls back when the server returns HTTP 404 for the control upgrade", async ({ page }) => {
    await prepareSyntheticViewer(page);
    await page.addInitScript(() => {
      const OriginalWebSocket = window.WebSocket;
      window.WebSocket = class extends OriginalWebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          const endpoint = new URL(url);
          if (endpoint.pathname === "/ws/control") {
            endpoint.pathname = "/ws/unavailable";
            endpoint.search = "";
          }
          super(endpoint, protocols);
        }
      };
    });
    const sockets = trackSockets(page);
    await login(page);
    await expect.poll(async () => (await readFrameLeakMetrics(page)).decodedFrames).toBeGreaterThan(5);
    expect(sockets.opened).toEqual(["/ws/unavailable", "/ws"]);
    await ensureHudExpanded(page);
    await page.getByRole("button", { name: "Settings" }).click();
    await expect(page.getByTestId("pipeline-status")).toContainText("WSS (single)");
  });

  test("streams over one socket when the video upgrade is rejected", async ({ page }) => {
    await prepareSyntheticViewer(page);
    await page.routeWebSocket("**/ws/video", (ws) => ws.close({ code: 1008, reason: "Rejected" }));
    await login(page);
    await expect.poll(async () => (await readFrameLeakMetrics(page)).decodedFrames).toBeGreaterThan(5);
    await ensureHudExpanded(page);
    await page.getByRole("button", { name: "Settings" }).click();
    await expect(page.getByTestId("pipeline-status")).toContainText("WSS (single)");
  });

  for (const videoCode of [1008, 1006]) {
    test(`keeps the new viewer when video closes with ${videoCode} before control takeover`, async ({ page, context }) => {
      await prepareSyntheticViewer(page);
      const sockets = trackSockets(page);
      await page.addInitScript((code) => {
        const order = { waiting: false, closes: [] as number[] };
        window.__takeover = order;
        let attach: (() => void) | undefined;
        let releaseControl!: () => void;
        const videoClosed = new Promise<void>((resolve) => { releaseControl = resolve; });
        const Original = window.WebSocket;
        window.WebSocket = class extends Original {
          override send(data: Parameters<WebSocket["send"]>[0]) {
            if (code === 1008 && new URL(this.url).pathname === "/ws/video") {
              // Deliver the actual offer only after the other tab has registered.
              attach = () => super.send(data);
              order.waiting = true;
              return;
            }
            super.send(data);
          }

          override set onclose(handler: WebSocket["onclose"]) {
            super.onclose = async (event) => {
              if (new URL(this.url).pathname === "/ws/video") {
                // Model a proxy losing the established socket's close frame.
                const close = code === 1006 ? new CloseEvent("close", { code }) : event;
                order.closes.push(close.code);
                handler?.call(this, close);
                releaseControl();
              } else {
                attach?.();
                await videoClosed;
                order.closes.push(event.code);
                handler?.call(this, event);
              }
            };
          }
        };
      }, videoCode);
      await login(page);
      if (videoCode === 1008) {
        await page.waitForFunction(() => window.__takeover?.waiting);
      } else {
        await expect.poll(async () => (await readFrameLeakMetrics(page)).decodedFrames).toBeGreaterThan(0);
      }
      const owner = await context.newPage();
      await prepareSyntheticViewer(owner);
      await owner.goto("/");
      await expect(page.getByRole("alert")).toContainText(/another connection took over/i);
      expect(await page.evaluate(() => window.__takeover?.closes)).toEqual([videoCode, 1000]);
      await expect.poll(async () => (await readFrameLeakMetrics(owner)).decodedFrames).toBeGreaterThan(30);
      expect(sockets.opened).toEqual(["/ws/control", "/ws/video"]);
    });
  }

  test("keeps the stream in the newest tab until the user reconnects", async ({
    page,
    context,
  }) => {
    const firstSockets = trackSockets(page);
    await prepareSyntheticViewer(page);
    await login(page);
    await expect
      .poll(async () => (await readFrameLeakMetrics(page)).decodedFrames)
      .toBeGreaterThan(0);
    await ensureHudExpanded(page);
    await page.getByRole("button", { name: "Settings" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(page.getByTestId("pipeline-status")).toContainText("WSS (dual)");
    expect(firstSockets.opened).toEqual(["/ws/control", "/ws/video"]);

    // Opening the same host in a new tab reuses the authenticated session cookie.
    const second = await context.newPage();
    const secondSockets = trackSockets(second);
    await prepareSyntheticViewer(second);
    await second.goto("/");

    await expect(page.getByRole("alert")).toContainText(/another connection took over/i);
    // Keep streaming through the first reconnect interval at the fixture's 30 fps.
    await expect
      .poll(async () => (await readFrameLeakMetrics(second)).decodedFrames)
      .toBeGreaterThan(30);
    await expect(second.locator("canvas")).toBeVisible();
    expect(secondSockets.opened).toEqual(["/ws/control", "/ws/video"]);
    await expect.poll(() => [...firstSockets.closed].sort()).toEqual(["/ws/control", "/ws/video"]);
    expect(firstSockets.opened).toHaveLength(2);
    await expect(page.getByRole("button", { name: "Connect", exact: true })).toBeVisible();

    // Sign in again without reloading the first tab. A stale dialog would pause input.
    await page.bringToFront();
    const firstSessionFrames = (await readFrameLeakMetrics(page)).decodedFrames;
    await page.getByLabel("Access Password").fill(E2E_PASSWORD);
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(second.getByRole("alert")).toContainText(/another connection took over/i);
    await expect
      .poll(async () => (await readFrameLeakMetrics(page)).decodedFrames)
      .toBeGreaterThan(firstSessionFrames);
    await expect.poll(() => [...secondSockets.closed].sort()).toEqual(["/ws/control", "/ws/video"]);
    expect(firstSockets.opened).toEqual(["/ws/control", "/ws/video", "/ws/control", "/ws/video"]);
    await expect(page.getByRole("dialog")).toBeHidden();
    const priorEvents = (await fetchSyntheticTelemetry(page)).input_events.length;
    await page.keyboard.press("KeyJ");
    await expect
      .poll(async () => (await fetchSyntheticTelemetry(page)).input_events.slice(priorEvents))
      .toContainEqual({ type: "key", code: "KeyJ", pressed: true });
  });

  test("negotiates profiles and frame rates and restores explicit choices", async ({ page }) => {
    await prepareSyntheticViewer(page);
    await login(page);
    const settings = page.getByRole("button", { name: "Settings", exact: true });
    const profile = page.getByRole("combobox", { name: "Connection Profile" });
    const fps = page.getByRole("combobox", { name: "Target FPS" });
    const pipeline = page.getByTestId("pipeline-status");
    await settings.click();
    await expect(profile).toHaveValue("tunnel");
    await expect(fps).toHaveValue("30");
    await expect(pipeline).toContainText("synthetic");
    await page.getByRole("button", { name: "H.264", exact: true }).click();
    await expect(pipeline).toContainText("H.264");
    await profile.selectOption("wifi-lan");
    await fps.selectOption("90");
    await expect(pipeline).toContainText("Wi-Fi LAN · 90 Hz");
    const medium = page.getByRole("button", { name: /^Medium/ });
    await expect(medium).toContainText("22 / 38 Mbps");
    const hevc = page.getByRole("button", { name: "HEVC 4:2:0", exact: true });
    if (await hevc.isEnabled()) {
      await hevc.click();
      await expect(pipeline).toContainText("HEVC 4:2:0");
      await expect(medium).toContainText("16 / 28 Mbps");
      await page.getByRole("button", { name: "H.264", exact: true }).click();
      await expect(medium).toContainText("22 / 38 Mbps");
    }
    await profile.selectOption("wired-lan");
    await fps.selectOption("60");
    await expect(pipeline).toContainText("Wired LAN · 60 Hz");
    await expect(medium).toContainText("50 / 85 Mbps");
    await profile.selectOption("direct");
    await fps.selectOption("120");
    await expect(pipeline).toContainText("Direct · 120 Hz");
    await page.getByRole("button", { name: /^High/ }).click();
    await expect(pipeline).toContainText("130 / 210 Mbps");
    for (const stage of ["Encode", "Queue", "RTT", "Decode", "Render"]) {
      await expect(pipeline.getByText(stage, { exact: true }).locator("..").locator("dd")).toHaveText(/\d/);
    }
    await page.reload();
    await settings.click();
    await expect(profile).toHaveValue("direct");
    await expect(fps).toHaveValue("120");
    await expect(pipeline).toContainText("Direct · 120 Hz");
    await expect.poll(async () => (await readFrameLeakMetrics(page)).decodedFrames).toBeGreaterThan(3);
  });

  test("applies resolution scaling, display switching, and cleans up modifiers on disconnect", async ({
    page,
  }) => {
    await prepareSyntheticViewer(page);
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
    await page.getByRole("button", { name: /^Low \d/ }).click();
    await page.getByRole("button", { name: "Done" }).click();

    // Source resolution should become 640x360 on H.264 while physical canvas keeps 16:9 alignment.
    await ensureHudExpanded(page);
    await expect(page.getByText(/640x360 .* H\.264/)).toBeVisible();
    await expect
      .poll(async () => {
        const diag = await readRenderDiagnostics(page);
        return diag ? `${diag.sourceSize.width}x${diag.sourceSize.height}` : "";
      })
      .toBe("640x360");

    const scaledSample = await sampleCanvas(page);
    expect(Math.abs(scaledSample.width / scaledSample.height - 16 / 9)).toBeLessThan(0.02);
    expect(scaledSample.nonZeroPixels).toBeGreaterThan(100);

    const framesAfterSwitch = (await readFrameLeakMetrics(page)).decodedFrames;
    await expect
      .poll(async () => (await readFrameLeakMetrics(page)).decodedFrames)
      .toBeGreaterThanOrEqual(framesAfterSwitch + 2);

    await expect
      .poll(async () => (await fetchSyntheticTelemetry(page)).selected_display)
      .toBe(2);
    expect((await fetchSyntheticTelemetry(page)).shows_cursor).toBe(false);

    const metricsBeforeDisconnect = await readFrameLeakMetrics(page);
    expect(metricsBeforeDisconnect.openFrames).toBe(0);

    // Disconnecting must release fullscreen before the next session.
    await ensureHudExpanded(page);
    await page.getByRole("button", { name: "Fullscreen", exact: true }).click();
    await expect(page.getByRole("button", { name: "Exit Fullscreen" })).toBeVisible();
    await page.getByRole("button", { name: "Disconnect" }).click();
    await expect(page.getByRole("button", { name: "Connect" })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);
  });

  test("falls back cleanly to Canvas2D when WebGPU is unavailable (--disable-gpu)", async ({
    baseURL,
  }) => {
    const channel = process.env.MIRROR_E2E_CHANNEL ?? "chrome";
    const browser = await chromium.launch({
      channel,
      headless: true,
      args: ["--disable-gpu"],
    });
    try {
      const context = await browser.newContext({
        baseURL,
        viewport: { width: 1280, height: 800 },
      });
      const page = await context.newPage();
      await prepareSyntheticViewer(page);
      await login(page);

      await expect(page.locator("canvas")).toBeVisible();
      await expect
        .poll(async () => (await readFrameLeakMetrics(page)).decodedFrames)
        .toBeGreaterThanOrEqual(5);

      const diag = await readRenderDiagnostics(page);
      expect(diag).not.toBeNull();
      expect(diag!.backend).toBe("canvas2d");
      expect(diag!.canvasFormat).toBe("2d");

      await ensureHudExpanded(page);
      await expect(page.getByText(/1280x720/)).toBeVisible();
      await expect(page.getByText(/1280x720 .* GPU/)).toHaveCount(0);

      await page.getByRole("button", { name: "Settings" }).click();
      await expect(page.getByText("Requires WebGPU")).toBeVisible();
      await expect(page.getByLabel("CAS Sharpness")).toBeDisabled();
      await expect(page.getByRole("button", { name: "Lanczos2" })).toBeDisabled();
      await expect(page.getByTestId("pipeline-status")).toContainText(/Canvas2D\s*2d[\s\S]*1280×720/);
      await page.getByRole("button", { name: "Done" }).click();

      const firstSample = await sampleCanvas(page);
      expect(firstSample.nonZeroPixels).toBeGreaterThan(100);
      expect(Math.abs(firstSample.width / firstSample.height - 16 / 9)).toBeLessThan(0.02);

      await expect
        .poll(async () => (await sampleCanvas(page)).checksum)
        .not.toBe(firstSample.checksum);

      const metrics = await readFrameLeakMetrics(page);
      expect(metrics.openFrames).toBe(0);
    } finally {
      await browser.close();
    }
  });

  test("negotiates explicit HEVC profiles and continues decoding across profile changes", async ({ page }) => {
    const formats: number[] = [];
    page.on("websocket", (socket) => {
      socket.on("framereceived", ({ payload }) => {
        if (typeof payload !== "string" && payload[1] === MessageType.StreamInfo) formats.push(payload[2]);
      });
    });
    await prepareSyntheticViewer(page);
    await login(page);
    await expect.poll(() => formats.length).toBeGreaterThan(0);
    expect(formats).not.toContain(4);
    await ensureHudExpanded(page);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    for (const [name, allowed] of [
      ["HEVC Main 10", [3, 1, 0]],
      ["HEVC 4:4:4 (Exp)", [4, 2, 1, 0]],
      ["H.264", [0]],
    ] as const) {
      const button = page.getByRole("button", { name, exact: true });
      await expect(button).toBeVisible();
      if (await button.isDisabled() || formats.at(-1) === allowed[0]) continue;
      const count = formats.length;
      await button.click();
      await expect.poll(() => formats.length).toBeGreaterThan(count);
      const start = await readFrameLeakMetrics(page);
      await expect.poll(async () => (await readFrameLeakMetrics(page)).decodedFrames).toBeGreaterThan(start.decodedFrames + 5);
      expect(allowed).toContain(formats.at(-1));
      expect((await readFrameLeakMetrics(page)).openFrames).toBe(0);
    }
  });

  test("switches between native WebGPU direct and CAS while closing every decoded frame", async ({ page }) => {
    await prepareSyntheticViewer(page);
    const sockets = trackSockets(page);
    await login(page);
    await expect.poll(() => readRenderDiagnostics(page)).toMatchObject({
      mode: "webgpu-cas", sourceSize: { width: 1280, height: 720 },
      outputPhysicalSize: { width: 1280, height: 720 },
    });
    await ensureHudExpanded(page);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const pipeline = page.getByTestId("pipeline-status");
    await page.getByRole("button", { name: "Off", exact: true }).click();
    await expect(pipeline).toContainText("WebGPU · Direct");
    const start = await readFrameLeakMetrics(page);
    await expect.poll(async () => (await readFrameLeakMetrics(page)).decodedFrames).toBeGreaterThan(start.decodedFrames + 5);
    expect((await readFrameLeakMetrics(page)).openFrames).toBe(0);
    await page.setViewportSize({ width: 1100, height: 800 });
    await expect(pipeline).toContainText("WebGPU · CAS");
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(pipeline).toContainText("WebGPU · Direct");
    await page.getByRole("button", { name: "25% Subtle" }).click();
    await expect(pipeline).toContainText("WebGPU · CAS");
    expect((await readFrameLeakMetrics(page)).openFrames).toBe(0);
    expect(sockets.opened).toEqual(["/ws/control", "/ws/video"]);
    expect(sockets.closed).toEqual([]);
  });

  test("persists image enhancement preferences, updates CAS without keyframe requests, and survives unrecoverable WebGPU device.lost without dropping WSS", async ({
    page,
  }) => {
    await prepareSyntheticViewer(page);
    await page.addInitScript(() => {
      // Track WebSocket lifecycle and outbound KeyFrameRequest packets (type 0x03).
      const wsMetrics = { created: 0, closed: 0, keyframeRequests: 0 };
      window.__mirrorWsMetrics = wsMetrics;
      const OrigWebSocket = window.WebSocket;
      class TrackedWebSocket extends OrigWebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          wsMetrics.created += 1;
          this.addEventListener("close", () => {
            wsMetrics.closed += 1;
          });
        }
        send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
          if (data instanceof ArrayBuffer && data.byteLength >= 2) {
            const msgType = new DataView(data).getUint8(1);
            if (msgType === 0x03) {
              wsMetrics.keyframeRequests += 1;
            }
          }
          super.send(data);
        }
      }
      window.WebSocket = TrackedWebSocket as typeof WebSocket;

      // Wrap WebGPU adapter/device so the test can trigger an unrecoverable device.lost on demand.
      interface FakeLostInfo {
        reason: string;
        message: string;
      }
      interface MinimalGpuAdapter {
        requestDevice: (desc?: unknown) => Promise<Record<string, unknown>>;
      }
      interface MinimalGpu {
        requestAdapter: (options?: unknown) => Promise<MinimalGpuAdapter | null>;
      }
      const gpu = (navigator as unknown as { gpu?: MinimalGpu }).gpu;
      if (gpu) {
        let failSubsequentGpu = false;
        let triggerLost: ((info: FakeLostInfo) => void) | null = null;
        const origRequestAdapter = gpu.requestAdapter.bind(gpu);
        gpu.requestAdapter = async (options?: unknown) => {
          if (failSubsequentGpu) {
            return null;
          }
          const adapter = await origRequestAdapter(options);
          if (!adapter) return null;
          const origRequestDevice = adapter.requestDevice.bind(adapter);
          adapter.requestDevice = async (desc?: unknown) => {
            if (failSubsequentGpu) {
              throw new Error("Simulated GPU unavailable after device.lost");
            }
            const device = await origRequestDevice(desc);
            const controlledLost = new Promise<FakeLostInfo>((resolve) => {
              triggerLost = resolve;
            });
            Object.defineProperty(device, "lost", {
              value: controlledLost,
              configurable: true,
            });
            return device;
          };
          return adapter;
        };

        window.__triggerWebGpuDeviceLost = () => {
          if (!triggerLost) return false;
          failSubsequentGpu = true;
          const resolve = triggerLost;
          triggerLost = null;
          resolve({
            reason: "unknown",
            message: "Simulated unrecoverable WebGPU device loss",
          });
          return true;
        };
      }
    });

    await login(page);
    await expect(page.locator("canvas")).toBeVisible();
    await expect
      .poll(async () => (await readFrameLeakMetrics(page)).decodedFrames)
      .toBeGreaterThanOrEqual(5);

    await ensureHudExpanded(page);
    await expect(page.getByText(/1280x720 .* GPU/)).toBeVisible();

    // Open Settings and verify Pipeline Status + Image Enhancement controls.
    await page.getByRole("button", { name: "Settings" }).click();
    await expect(page.getByTestId("pipeline-status")).toContainText(/WebGPU[\s\S]*1280×720\s*→/);

    // Adjusting CAS sharpness must re-render locally with zero KeyFrameRequest packets.
    const kfBeforeCas = await page.evaluate(() => window.__mirrorWsMetrics?.keyframeRequests ?? 0);
    await page.getByRole("button", { name: "50% Crisp" }).click();
    await page.getByRole("button", { name: "75% Strong" }).click();
    const kfAfterCas = await page.evaluate(() => window.__mirrorWsMetrics?.keyframeRequests ?? 0);
    expect(kfAfterCas).toBe(kfBeforeCas);

    // Select Lanczos2 scaling mode, close Settings, and reload page to verify selective persistence.
    await page.getByRole("button", { name: "Lanczos2" }).click();
    await page.getByRole("button", { name: "Done" }).click();

    const storedJson = await page.evaluate(() =>
      localStorage.getItem("mirror.imageEnhancement.v1"),
    );
    expect(storedJson).not.toBeNull();
    expect(JSON.parse(storedJson!)).toEqual({ scalingMode: "lanczos2", casSharpness: 0.75 });

    // Reloading restores the authenticated session and image enhancement preferences only.
    await page.reload();
    await expect(page.locator("canvas")).toBeVisible();
    await expect
      .poll(async () => (await readFrameLeakMetrics(page)).decodedFrames)
      .toBeGreaterThanOrEqual(5);

    await ensureHudExpanded(page);
    await page.getByRole("button", { name: "Settings" }).click();
    await expect(page.getByLabel("CAS Sharpness")).toHaveValue("75");
    await expect(page.getByTestId("pipeline-status")).toContainText(/WebGPU[\s\S]*1280×720\s*→/);
    await page.getByRole("button", { name: "Done" }).click();

    // Simulate unrecoverable WebGPU device.lost: must swap to Canvas2D without disconnecting WSS.
    const wsBeforeLoss = await page.evaluate(() => ({ ...window.__mirrorWsMetrics! }));
    const triggered = await page.evaluate(() => window.__triggerWebGpuDeviceLost?.() ?? false);
    expect(triggered).toBe(true);

    // The replacement canvas reports its backend before it receives a decoded frame.
    await expect
      .poll(() => readRenderDiagnostics(page))
      .toMatchObject({ backend: "canvas2d", sourceSize: { width: 1280, height: 720 } });

    const wsAfterLoss = await page.evaluate(() => ({ ...window.__mirrorWsMetrics! }));
    expect(wsAfterLoss.created).toBe(wsBeforeLoss.created);
    expect(wsAfterLoss.closed).toBe(wsBeforeLoss.closed);
    expect(wsAfterLoss.keyframeRequests).toBeGreaterThan(wsBeforeLoss.keyframeRequests);

    // HUD drops GPU badge and Settings reflects Canvas2D fallback.
    await ensureHudExpanded(page);
    await expect(page.getByText(/1280x720 .* GPU/)).toHaveCount(0);

    // Frames keep animating on the replacement Canvas2D element with zero VideoFrame leaks.
    const sampleAfterFallback = await sampleCanvas(page);
    expect(sampleAfterFallback.nonZeroPixels).toBeGreaterThan(100);
    await expect
      .poll(async () => (await sampleCanvas(page)).checksum)
      .not.toBe(sampleAfterFallback.checksum);

    // InputCaptureController.rebindCanvas() keeps mouse and keyboard working on the new canvas.
    const canvas = page.locator("canvas");
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.click(box!.x + box!.width * 0.5, box!.y + box!.height * 0.5);
    await page.keyboard.press("KeyK");

    await expect
      .poll(async () => {
        const telemetry = await fetchSyntheticTelemetry(page);
        return telemetry.input_events.some(
          (e) => e.type === "key" && e.code === "KeyK" && e.pressed === true,
        );
      })
      .toBe(true);

    const metrics = await readFrameLeakMetrics(page);
    expect(metrics.openFrames).toBe(0);
  });
});
