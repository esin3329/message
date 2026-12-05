import { Hono } from "hono";
import { prisma } from "../lib/db.js";
import { errorFields } from "../lib/errorClass.js";
import { lifecycle } from "../lib/lifecycle.js";
import { logger } from "../lib/logger.js";

// Seconds a probing client or load balancer is told to wait before asking again.
export const retryAfterSeconds = 5;
// A database that does not answer within this time counts as not ready instead of hanging the
// probe (SQLite waits up to busy_timeout=5s for a lock).
export const readyDatabaseTimeoutMs = 2000;
export const probePaths = ["/api/health", "/api/ready"];

type Probe = "ok" | "failed" | "timeout";

// The query is registered as work until it has settled, even when the probe already answered
// 503 because of the timeout: a shutdown must not close the database under a query that is
// still running. `end` is called exactly when the query settles.
function probeDatabase(end: () => void): {
  done: Promise<Probe>;
  cancelTimer(): void;
} {
  const query = (async (): Promise<"ok" | "failed"> => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return "ok";
    } catch (error) {
      logger.warn("ready.database_failed", errorFields(error));
      return "failed";
    } finally {
      end();
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), readyDatabaseTimeoutMs);
  });
  return {
    done: Promise.race([query, timeout]),
    cancelTimer: () => clearTimeout(timer),
  };
}

// G3: two probes with different questions.
// - /api/health (liveness): the process runs and serves requests. No dependency is touched, so a
//   database outage never makes an orchestrator restart a healthy process.
// - /api/ready (readiness): the process can do useful work. 503 while the database does not
//   answer `SELECT 1` and while shutting down, always with Retry-After. The body carries a
//   status word only, never the cause (that is logged as an error class).
const health = new Hono()
  .get("/health", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ status: "ok" as const });
  })
  .get("/ready", async (c) => {
    c.header("Cache-Control", "no-store");
    const refuse = (status: "shutting_down" | "unavailable") => {
      c.header("Retry-After", String(retryAfterSeconds));
      return c.json({ status }, 503);
    };
    const end = lifecycle.begin();
    if (!end) return refuse("shutting_down");
    const probe = probeDatabase(end);
    const result = await probe.done;
    probe.cancelTimer();
    // Shutdown may have started while the query ran. A 200 sent now would tell the load
    // balancer to keep routing to a process that is already draining.
    if (lifecycle.isClosed()) return refuse("shutting_down");
    if (result === "timeout") {
      logger.warn("ready.database_timeout");
      return refuse("unavailable");
    }
    return result === "ok"
      ? c.json({ status: "ok" as const })
      : refuse("unavailable");
  });

export default health;
