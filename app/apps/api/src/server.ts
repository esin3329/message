import { serve } from "@hono/node-server";
import type { Server as HttpServer } from "node:http";
import app from "./app.js";
import { prisma } from "./lib/db.js";
import { env } from "./lib/env.js";
import { errorFields } from "./lib/errorClass.js";
import { lifecycle } from "./lib/lifecycle.js";
import { logger } from "./lib/logger.js";
import { startMetricsReporter } from "./lib/metrics.js";
import { setRealtimeServer } from "./lib/realtime.js";
import { purgeExpiredSessions } from "./lib/session.js";
import { purgeExpiredSendKeys } from "./services/room.service.js";
import { instrumentSocketServer } from "./ws/telemetry.js";
import { attachSocketServer, type RealtimeServer } from "./ws/socket.js";

const purgeIntervalMs = 60 * 60 * 1000;

// B1: purge idempotency keys older than seven days, and C6: delete session rows more than a day
// past expiry. Both run at startup and then hourly. A running purge is work the shutdown waits
// for; once shutdown started no purge begins. Returns the function that stops the timers.
function startPurgeJobs(): () => void {
  const jobs = [
    { name: "message_send_key", run: purgeExpiredSendKeys },
    { name: "expired_session", run: purgeExpiredSessions },
  ];
  const timers = jobs.map(({ name, run }) => {
    const tick = (): void => {
      const end = lifecycle.begin();
      if (!end) return;
      run()
        .catch((error: unknown) => {
          logger.error("purge.failed", { job: name, ...errorFields(error) });
        })
        .finally(end);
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
  // True when every task finished and the database connection was closed inside the budget.
  // False means the budget ran out: tasks may still be running (nothing was cancelled, because
  // nothing here can cancel a database operation) and the database was NOT closed under them.
  // The caller must end the process; installProcessHandlers does so with exit code 1.
  completed: boolean;
  durationMs: number;
  // Tasks still registered when the result was decided.
  pendingWork: number;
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
  // Budget for the whole shutdown (draining work and closing the database together).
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
  instrumentSocketServer(io);
  const stopPurgeJobs = startPurgeJobs();
  const stopMetricsReporter = startMetricsReporter(
    options.metricsIntervalMs ?? env.METRICS_LOG_INTERVAL_MS,
  );
  logger.info("server.listening", { port });

  // Order matters, and one budget (`shutdownTimeoutMs`) covers all of it:
  // 1. lifecycle.close() refuses new work everywhere (HTTP requests, socket handshakes and
  //    events, purges) and flips /api/ready to 503; the timers stop.
  // 2. io.close() disconnects every socket (clients see "transport close" and reconnect on
  //    their own, to another instance or back here after a restart) and closes the listening
  //    server, so no new connection is accepted.
  // 3. Wait until every registered task has ended (a request still running, a message being
  //    stored, a handshake or room setup, a purge, a readiness query that already timed out),
  //    then until the HTTP server has closed its connections.
  // 4. Only then is the database closed, so nothing in flight loses its connection.
  // If the budget runs out in 3 or 4 the result says so and the database is left alone: the
  // running operations cannot be cancelled, and closing Prisma under them would turn a slow
  // shutdown into failed writes. The process handler then exits explicitly.
  async function runShutdown(reason: string): Promise<ShutdownResult> {
    const startedAt = performance.now();
    logger.info("shutdown.start", { reason });
    lifecycle.close();
    stopPurgeJobs();
    stopMetricsReporter();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), shutdownTimeoutMs);
    });
    // Set once the result is decided. Nothing started on behalf of this shutdown may outlive
    // it: the sweep below is cleared in finish(), and work that finishes after the budget
    // (the drain continues in the background, it cannot be cancelled) never creates one.
    let over = false;
    let sweep: ReturnType<typeof setInterval> | undefined;
    const finish = (completed: boolean): ShutdownResult => {
      over = true;
      clearInterval(sweep);
      clearTimeout(timer);
      const result = {
        completed,
        durationMs: Math.round(performance.now() - startedAt),
        pendingWork: lifecycle.active(),
      };
      if (completed) logger.info("shutdown.done", { reason, ...result });
      else
        logger.error("shutdown.incomplete", {
          reason,
          timeoutMs: shutdownTimeoutMs,
          ...result,
        });
      return result;
    };

    const closed = io.close();
    setRealtimeServer(undefined);
    httpServer.closeIdleConnections();
    const drained = (async () => {
      await lifecycle.whenIdle();
      // A connection that served a request while shutdown ran becomes idle only after its
      // response was written, which is after the task ended, so idle ones are swept until the
      // server has closed them all.
      if (over) return "abandoned" as const;
      sweep = setInterval(() => httpServer.closeIdleConnections(), 25);
      sweep.unref();
      try {
        await closed;
      } finally {
        clearInterval(sweep);
      }
      return "drained" as const;
    })();
    if ((await Promise.race([drained, budget])) === "timeout")
      return finish(false);

    const disconnected = prisma.$disconnect().then(
      () => "closed" as const,
      (error: unknown) => {
        logger.error("shutdown.database_failed", errorFields(error));
        return "failed" as const;
      },
    );
    const outcome = await Promise.race([disconnected, budget]);
    return finish(outcome === "closed");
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
  // Last resort if the shutdown itself never returns.
  failsafeMs: number;
};

// G3: SIGINT and SIGTERM start a graceful shutdown and exit 0 when it completed; an incomplete
// shutdown (budget ran out) exits 1 explicitly, because that is the only way to stop work that
// cannot be cancelled. An uncaught exception or unhandled rejection is logged as an error
// class, shut down on a best-effort basis, and exits 1.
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
      (result) => hooks.exit(failureCode ?? (result.completed ? 0 : 1)),
      () => hooks.exit(1),
    );
  };
  for (const signal of ["SIGINT", "SIGTERM"]) {
    hooks.process.on(signal, () => stop(signal));
  }
  hooks.process.on("uncaughtException", (error: unknown) => {
    logger.fatal("process.uncaught_exception", errorFields(error));
    stop("uncaughtException", 1);
  });
  hooks.process.on("unhandledRejection", (error: unknown) => {
    logger.fatal("process.unhandled_rejection", errorFields(error));
    stop("unhandledRejection", 1);
  });
}
