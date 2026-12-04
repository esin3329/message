import { Hono } from "hono";
import { prisma } from "../lib/db.js";
import { isShuttingDown } from "../lib/lifecycle.js";
import { logger } from "../lib/logger.js";

// Seconds a probing client or load balancer is told to wait before asking again.
export const readyRetryAfterSeconds = 5;
// A database that does not answer within this time counts as not ready instead of hanging the
// probe (SQLite waits up to busy_timeout=5s for a lock).
export const readyDatabaseTimeoutMs = 2000;

async function databaseAnswers(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      prisma.$queryRaw`SELECT 1`,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("database probe timed out")),
          readyDatabaseTimeoutMs,
        );
      }),
    ]);
    return true;
  } catch (error) {
    logger.warn({ event: "ready.database_failed", err: error });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// G3: two probes with different questions.
// - /api/health (liveness): the process runs and serves requests. No dependency is touched, so a
//   database outage never makes an orchestrator restart a healthy process.
// - /api/ready (readiness): the process can do useful work. 503 while the database does not
//   answer `SELECT 1` and while shutting down, always with Retry-After. The body carries a
//   status word only, never the cause (that is logged).
const health = new Hono()
  .get("/health", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ status: "ok" as const });
  })
  .get("/ready", async (c) => {
    c.header("Cache-Control", "no-store");
    if (isShuttingDown()) {
      c.header("Retry-After", String(readyRetryAfterSeconds));
      return c.json({ status: "shutting_down" as const }, 503);
    }
    if (!(await databaseAnswers())) {
      c.header("Retry-After", String(readyRetryAfterSeconds));
      return c.json({ status: "unavailable" as const }, 503);
    }
    return c.json({ status: "ok" as const });
  });

export default health;
