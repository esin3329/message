import type { Server } from "socket.io";
import { apiErrorCode, disconnectReason } from "../lib/codes.js";
import { logger } from "../lib/logger.js";
import { metrics } from "../lib/metrics.js";

// Only these client events carry an ack worth timing. The event name is client-controlled, so
// anything else is never used as a metric label.
const timedEvents: Record<string, true> = {
  "message:send": true,
  "sync:heads": true,
  "auth:refresh": true,
};

// The allow-listed `error.code` of an ack result (`{ error: { code } }`), or undefined for a
// success. The payload is never read beyond that code.
function ackErrorCode(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null || !("error" in result))
    return undefined;
  const error = result.error;
  if (typeof error !== "object" || error === null || !("code" in error))
    return "other";
  return apiErrorCode(error.code);
}

// G3: socket metrics without touching the handlers. A per-socket middleware wraps the ack of
// each timed event, so processing latency and outcome are measured in one place:
// `socket.event_duration{event}` (histogram), `socket.acks{event,outcome}` (counter; outcome is
// `ok` or an allow-listed error code) and `auth.failures{source=socket,code}` for acks that
// answered with an authentication error. `socket.connections` is a gauge. Shutdown does not
// depend on this module: socket work registers with the lifecycle in ws/socket.ts.
export function instrumentSocketServer(io: Server): void {
  metrics.gauge("socket.connections", () => io.of("/").sockets.size);

  io.on("connection", (socket) => {
    metrics.increment("socket.connects");
    logger.debug("socket.connect", { socketId: socket.id });
    socket.on("disconnect", (reason) => {
      const known = disconnectReason(reason);
      metrics.increment("socket.disconnects", { reason: known });
      logger.debug("socket.disconnect", {
        socketId: socket.id,
        reason: known,
      });
    });
    socket.use((packet, next) => {
      const event = packet[0];
      const last = packet.length - 1;
      const ack: unknown = packet[last];
      if (
        typeof event !== "string" ||
        !Object.hasOwn(timedEvents, event) ||
        last < 1 ||
        typeof ack !== "function"
      ) {
        next();
        return;
      }
      const startedAt = performance.now();
      let answered = false;
      packet[last] = (result: unknown): void => {
        if (!answered) {
          answered = true;
          const code = ackErrorCode(result);
          metrics.observe(
            "socket.event_duration",
            performance.now() - startedAt,
            { event },
          );
          metrics.increment("socket.acks", { event, outcome: code ?? "ok" });
          if (code === "INVALID_SESSION")
            metrics.increment("auth.failures", { source: "socket", code });
        }
        ack(result);
      };
      next();
    });
  });
}
