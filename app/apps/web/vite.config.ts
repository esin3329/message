import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { securityHeadersPlugin } from "./vite-plugin-csp";

// Same-origin API access in dev and preview: the browser talks to this server and /api and
// /socket.io are forwarded to the API, so localhost vs 127.0.0.1 can no longer split cookies.
const apiProxy = {
  "/api": { target: "http://localhost:3000" },
  "/socket.io": { target: "http://localhost:3000", ws: true },
};

export default defineConfig({
  plugins: [react(), securityHeadersPlugin()],
  build: { manifest: true },
  server: { proxy: apiProxy },
  preview: { proxy: apiProxy },
  test: { environment: "jsdom" },
});
