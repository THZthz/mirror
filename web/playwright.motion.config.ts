import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
const rawPort = process.env.MIRROR_MOTION_PORT;
const token = process.env.MIRROR_MOTION_TOKEN;
if (!rawPort || !token) throw new Error("Set isolated MIRROR_MOTION_PORT and MIRROR_MOTION_TOKEN");
const port = Number(rawPort);
if (!Number.isInteger(port) || port <= 1024 || port >= 65536) throw new Error("Invalid motion port");
const baseURL = `http://127.0.0.1:${port}`;
export default defineConfig({
  testDir: "./e2e",
  testMatch: "motion_clarity.spec.ts",
  workers: 1,
  timeout: 90_000,
  use: {
    baseURL,
    channel: "chrome",
    headless: true,
    actionTimeout: 12_000,
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 2,
    // Match Chrome's device-pixel content box to the emulated viewport density.
    launchOptions: { args: ["--force-device-scale-factor=2"] },
  },
  webServer: {
    command: "cargo test --release --locked --offline --test browser_motion_host -- serve_synthetic_motion --ignored --exact --nocapture",
    cwd: "..",
    env: { CARGO_TARGET_DIR: fileURLToPath(new URL("../target/motion-browser", import.meta.url)), CARGO_NET_OFFLINE: "true" },
    url: `${baseURL}/api/health`,
    reuseExistingServer: false,
    timeout: 240_000,
    stdout: "pipe",
    stderr: "pipe",
  },
});
