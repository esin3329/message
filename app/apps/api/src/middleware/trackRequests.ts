import type { MiddlewareHandler } from "hono";
import { errorBody } from "../lib/errors.js";
import { lifecycle } from "../lib/lifecycle.js";
import { probePaths, retryAfterSeconds } from "../routes/health.js";

// G3: every request registers as work for as long as its handler runs, so shutdown waits for it
// before the database is closed. Once shutdown started, a request that still arrives (a
// keep-alive connection that was open before) is refused with 503 and `Connection: close`
// instead of being started. The probes are exempt: they never touch the database through this
// path (/api/ready registers its own query, see routes/health.ts) and must keep answering.
export const trackRequests: MiddlewareHandler = async (c, next) => {
  if (probePaths.includes(c.req.path)) {
    await next();
    return;
  }
  const end = lifecycle.begin();
  if (!end) {
    c.header("Retry-After", String(retryAfterSeconds));
    c.header("Connection", "close");
    return c.json(
      errorBody("SERVICE_UNAVAILABLE", "서버가 종료 중입니다"),
      503,
    );
  }
  try {
    await next();
  } finally {
    end();
  }
};
