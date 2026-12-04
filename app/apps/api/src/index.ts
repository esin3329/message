import { serve } from "@hono/node-server";
import type { Server as HttpServer } from "node:http";
import app from "./app.js";
import { env } from "./lib/env.js";
import { setRealtimeServer } from "./lib/realtime.js";
import { purgeExpiredSessions } from "./lib/session.js";
import { purgeExpiredSendKeys } from "./services/room.service.js";
import { attachSocketServer } from "./ws/socket.js";

const port = env.PORT;
const httpServer = serve({ fetch: app.fetch, port });
setRealtimeServer(attachSocketServer(httpServer as unknown as HttpServer));
console.info(`API listening on http://localhost:${port}`);

// B1: purge idempotency keys older than seven days at startup and then hourly.
const sendKeyPurgeIntervalMs = 60 * 60 * 1000;
function purgeSendKeys(): void {
  purgeExpiredSendKeys().catch((error: unknown) => {
    console.error("message send key purge failed", error);
  });
}
purgeSendKeys();
setInterval(purgeSendKeys, sendKeyPurgeIntervalMs).unref();

// C6: delete session rows more than a day past expiry at startup and then hourly.
function purgeSessions(): void {
  purgeExpiredSessions().catch((error: unknown) => {
    console.error("expired session purge failed", error);
  });
}
purgeSessions();
setInterval(purgeSessions, sendKeyPurgeIntervalMs).unref();
