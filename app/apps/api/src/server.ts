import { serve } from "@hono/node-server";
import type { Server as HttpServer } from "node:http";
import app from "./app.js";
import { prisma } from "./lib/db.js";
import { env } from "./lib/env.js";
import { setShuttingDown } from "./lib/lifecycle.js";
import { logger } from "./lib/logger.js";
import { startMetricsReporter } from "./lib/metrics.js";
import { setRealtimeServer } from "./lib/realtime.js";
import { purgeExpiredSessions } from "./lib/session.js";
import { purgeExpiredSendKeys } from "./services/room.service.js";
import { instrumentSocketServer } from "./ws/telemetry.js";
import { attachSocketServer, type RealtimeServer } from "./ws/socket.js";

const purgeIntervalMs = 60 * 60 * 1000;

// B1: purge idempotency keys older than seven days, and C6: delete session rows more than a day
// past expiry. Both run at startup and then hourly. Returns the function that stops the timers.
function startPurgeJobs(): () => void {
  const jobs = [
    { name: "message send key", run: purgeExpiredSendKeys },
    { name: "expired session", run: purgeExpiredSessions },
  ];
  const timers = jobs.map(({ name, run }) => {
    const tick = (): void => {
      run().catch((error: unknown) => {
        logger.error({ event: "purge.failed", job: name, err: error });
      });
    };
    tick();
    const timer = setInterval(tick, purgeIntervalMs);
    timer.unref();
    return timer;
  });
  return () => {
    for (const timer of timers) clearInterval(timer);
  };
}

export type ShutdownResult = {
  // True when the timeout elapsed and remaining connections were cut instead of drained.
  forced: boolean;
  durationMs: number;
};

export type ServerHandle = {
  port: number;
  httpServer: HttpServer;
  io: RealtimeServer;
  // Idempotent: every call returns the same promise.
  shutdown(reason: string): Promise<ShutdownResult>;
};

export type StartServerOptions = {
  // 0 asks the OS for a free port (tests); the real port is on the returned handle.
  port?: number;
  shutdownTimeoutMs?: number;
  metricsIntervalMs?: number;
};

// G3: starts HTTP, Socket.IO, the maintenance timers and the metrics reporter, and returns the
// handle that stops them again in the right order.
export async function startServer(
  options: StartServerOptions = {},
): Promise<ServerHandle> {
  const shutdownTimeoutMs =
    options.shutdownTimeoutMs ?? env.SHUTDOWN_TIMEOUT_MS;
  let httpServer!: HttpServer;
  const port = await new Promise<number>((resolve) => {
    httpServer = serve(
      { fetch: app.fetch, port: options.port ?? env.PORT },
      (info) => resolve(info.port),
    ) as unknown as HttpServer;
  });
  const io = attachSocketServer(httpServer);
  setRealtimeServer(io);
  const telemetry = instrumentSocketServer(io);
  const stopPurgeJobs = startPurgeJobs();
  const stopMetricsReporter = startMetricsReporter(
    options.metricsIntervalMs ?? env.METRICS_LOG_INTERVAL_MS,
  );
  logger.info({ event: "server.listening", port });

  // Order matters:
  // 1. Readiness flips to 503 and the timers stop, so no new work is scheduled.
  // 2. io.close() disconnects every socket (clients see "transport close" and reconnect on their
  //    own, to another instance or back here after a restart) and closes the HTTP server, which
  //    stops accepting connections and resolves once the in-flight requests ended.
  // 3. Socket events that already started (a message being stored) finish and get their ack.
  // 4. Only then is the database closed, so nothing in flight loses its connection.
  // If steps 2-3 outlast the timeout, the remaining connections are cut and the result says so.
  async function runShutdown(reason: string): Promise<ShutdownResult> {
    const startedAt = performance.now();
    logger.info({ event: "shutdown.start", reason });
    setShuttingDown(true);
    stopPurgeJobs();
    stopMetricsReporter();
    const closed = io.close();
    httpServer.closeIdleConnections();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), shutdownTimeoutMs);
    });
    const outcome = await Promise.race([
      closed.then(() => telemetry.whenIdle()).then(() => "drained" as const),
      deadline,
    ]);
    clearTimeout(timer);
    const forced = outcome === "timeout";
    if (forced) {
      logger.warn({
        event: "shutdown.forced",
        timeoutMs: shutdownTimeoutMs,
        inFlight: telemetry.inFlight(),
      });
      httpServer.closeAllConnections();
      await closed;
    }
    setRealtimeServer(undefined);
    try {
      await prisma.$disconnect();
    } catch (error) {
      logger.error({ event: "shutdown.database_failed", err: error });
    }
    const durationMs = Math.round(performance.now() - startedAt);
    logger.info({ event: "shutdown.done", reason, forced, durationMs });
    return { forced, durationMs };
  }

  let shutdownPromise: Promise<ShutdownResult> | undefined;
  return {
    port,
    httpServer,
    io,
    shutdown: (reason) => (shutdownPromise ??= runShutdown(reason)),
  };
}

export type ProcessHooks = {
  process: NodeJS.EventEmitter;
  exit: (code: number) => void;
  // Last resort if the shutdown itself hangs (for example a database that never closes).
  failsafeMs: number;
};

// G3: SIGINT and SIGTERM start a graceful shutdown and exit 0 (1 if connections had to be cut).
// An uncaught exception or unhandled rejection is logged, shut down gracefully on a best-effort
// basis, and exits 1, which is what Node's default would do minus the unlogged crash.
export function installProcessHandlers(
  server: Pick<ServerHandle, "shutdown">,
  hooks: ProcessHooks = {
    process,
    exit: (code) => process.exit(code),
    failsafeMs: env.SHUTDOWN_TIMEOUT_MS + 5000,
  },
): void {
  const stop = (reason: string, failureCode?: number): void => {
    const failsafe = setTimeout(() => hooks.exit(1), hooks.failsafeMs);
    failsafe.unref();
    server.shutdown(reason).then(
      (result) => hooks.exit(failureCode ?? (result.forced ? 1 : 0)),
      () => hooks.exit(1),
    );
  };
  for (const signal of ["SIGINT", "SIGTERM"]) {
    hooks.process.on(signal, () => stop(signal));
  }
  hooks.process.on("uncaughtException", (error: unknown) => {
    logger.fatal({ event: "process.uncaught_exception", err: error });
    stop("uncaughtException", 1);
  });
  hooks.process.on("unhandledRejection", (error: unknown) => {
    logger.fatal({ event: "process.unhandled_rejection", err: error });
    stop("unhandledRejection", 1);
  });
}
