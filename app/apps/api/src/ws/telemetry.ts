import type { Server } from "socket.io";
import { logger } from "../lib/logger.js";
import { metrics } from "../lib/metrics.js";

// Only these client events carry an ack worth timing. The event name is client-controlled, so
// anything else is never used as a metric label.
const timedEvents: Record<string, true> = {
  "message:send": true,
  "sync:heads": true,
  "auth:refresh": true,
};
const codePattern = /^[A-Z][A-Z0-9_]{0,39}$/;

export type SocketTelemetry = {
  // Acked events whose handler has not answered yet (a message still being stored, for example).
  inFlight(): number;
  // Resolves when no acked event is in flight. Shutdown awaits it before closing the database.
  whenIdle(): Promise<void>;
};

// The `error.code` of an ack result (`{ error: { code } }`), or undefined for a success.
function ackErrorCode(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null || !("error" in result))
    return undefined;
  const error = result.error;
  if (typeof error !== "object" || error === null || !("code" in error))
    return "unknown";
  const code = error.code;
  return typeof code === "string" && codePattern.test(code) ? code : "unknown";
}

// G3: socket metrics without touching the handlers. A per-socket middleware wraps the ack of
// each timed event, so processing latency, outcome and in-flight work are measured in one
// place: `socket.event_duration{event}` (histogram), `socket.acks{event,outcome}` (counter,
// outcome is `ok` or the ack error code) and `auth.failures{source=socket,code}` for acks that
// answered with an authentication error. `socket.connections` is a gauge. Message text and ack
// payloads are never read beyond the error code.
export function instrumentSocketServer(io: Server): SocketTelemetry {
  let inFlight = 0;
  let idleWaiters: (() => void)[] = [];
  const settle = (): void => {
    inFlight -= 1;
    if (inFlight > 0) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const wake of waiters) wake();
  };

  metrics.gauge("socket.connections", () => io.of("/").sockets.size);

  io.on("connection", (socket) => {
    metrics.increment("socket.connects");
    logger.debug({ event: "socket.connect", socketId: socket.id });
    socket.on("disconnect", (reason) => {
      metrics.increment("socket.disconnects", { reason });
      logger.debug({ event: "socket.disconnect", socketId: socket.id, reason });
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
      // auth:refresh returns without an ack when its socket is already gone, so counting it
      // could hold shutdown until the timeout. It only reads, so draining it is not needed.
      const tracked = event !== "auth:refresh";
      if (tracked) inFlight += 1;
      let answered = false;
      packet[last] = (result: unknown): void => {
        if (!answered) {
          answered = true;
          const code = ackErrorCode(result);
          metrics.observe(
            "socket.event_duration",
            performance.now() - startedAt,
            {
              event,
            },
          );
          metrics.increment("socket.acks", { event, outcome: code ?? "ok" });
          if (code === "INVALID_SESSION")
            metrics.increment("auth.failures", { source: "socket", code });
          if (tracked) settle();
        }
        ack(result);
      };
      next();
    });
  });

  return {
    inFlight: () => inFlight,
    whenIdle: () =>
      inFlight === 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => idleWaiters.push(resolve)),
  };
}
