import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const host = process.env.MIRROR_DEV_HOST ?? "localhost";
const port = process.env.MIRROR_DEV_PORT ?? "8443";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: `http://${host}:${port}`,
        changeOrigin: true,
      },
      "/ws": {
        target: `ws://${host}:${port}`,
        ws: true,
      },
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}"],
    exclude: ["node_modules", "dist", "e2e", ".worktrees"],
  },
});
