import { serve } from "@hono/node-server";
import type { Server as HttpServer } from "node:http";
import app from "./app.js";
import { env } from "./lib/env.js";
import { setRealtimeServer } from "./lib/realtime.js";
import { attachSocketServer } from "./ws/socket.js";

const port = env.PORT;
const httpServer = serve({ fetch: app.fetch, port });
setRealtimeServer(attachSocketServer(httpServer as unknown as HttpServer));
console.info(`API listening on http://localhost:${port}`);
