import os from "node:os";
import path from "node:path";
import { defineConfig } from "@playwright/test";

const port = Number(process.env.MIRROR_E2E_PORT ?? "18443");
const password = process.env.MIRROR_E2E_PASSWORD ?? "mirror-e2e-secret";
const bin = process.env.MIRROR_E2E_BIN ?? "../target/debug/mirror";
const channel = process.env.MIRROR_E2E_CHANNEL ?? "chrome";
const dataDir = path.join(os.tmpdir(), `mirror-e2e-${port}`);
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: "./e2e",
  testIgnore: "motion_clarity.spec.ts",
  // Mirror enforces a single active session with preemption, so E2E tests run serially.
  workers: 1,
  fullyParallel: false,
  timeout: 30_000,
  expect: {
    timeout: 10_000,
  },
  reporter: process.env.CI ? [["github"], ["list"]] : [["list"]],
  use: {
    baseURL,
    channel,
    headless: true,
    viewport: { width: 1280, height: 800 },
    trace: "retain-on-failure",
  },
  webServer: {
    command: `"${bin}" --no-tls --synthetic --bind 127.0.0.1:${port} --fps 30`,
    // Keep the synthetic host independent of the user's stream limits, login settings and audit log.
    env: {
      MIRROR_PASSWORD: password,
      MIRROR_TOTP_SECRET: "",
      MIRROR_PROFILE: "tunnel",
      MIRROR_NOTIFY_ON_LOGIN: "false",
      MIRROR_BITRATE_KBPS: "9000",
      MIRROR_MAX_BITRATE_KBPS: "17000",
      MIRROR_DATA_DIR: dataDir,
      MIRROR_STATE_DIR: dataDir,
    },
    url: `${baseURL}/api/health`,
    reuseExistingServer: false,
    timeout: 30_000,
    stdout: "pipe",
    stderr: "pipe",
  },
});
