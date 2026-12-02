import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { securityHeadersPlugin } from "./vite-plugin-csp";

// Same-origin API access in dev and preview: the browser talks to this server and /api and
// /socket.io are forwarded to the API, so localhost vs 127.0.0.1 can no longer split cookies.
const target = process.env.API_PROXY_TARGET ?? "http://localhost:3000";
const apiProxy = {
  "/api": { target },
  "/socket.io": { target, ws: true },
};

export default defineConfig({
  plugins: [react(), securityHeadersPlugin()],
  build: { manifest: true },
  server: { proxy: apiProxy },
  preview: { proxy: apiProxy },
  test: { environment: "jsdom" },
});
