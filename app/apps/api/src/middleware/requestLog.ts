import type { MiddlewareHandler } from "hono";
import { routePath } from "hono/route";
import { logger } from "../lib/logger.js";
import { metrics } from "../lib/metrics.js";

// Probe traffic is frequent and uninteresting; it is logged at debug only.
const quietRoutes: Record<string, true> = {
  "/api/health": true,
  "/api/ready": true,
};
const errorCodePattern = /^[A-Z][A-Z0-9_]{0,39}$/;

// The error code of a JSON error body (`{ error: { code } }`), or "unknown". Only a well-formed
// upper-case code is returned, so the value is safe as a metric label.
async function errorCodeOf(response: Response): Promise<string> {
  try {
    const body: unknown = await response.clone().json();
    if (typeof body === "object" && body !== null && "error" in body) {
      const error = body.error;
      if (typeof error === "object" && error !== null && "code" in error) {
        const code = error.code;
        if (typeof code === "string" && errorCodePattern.test(code))
          return code;
      }
    }
  } catch {
    // Not a JSON error body.
  }
  return "unknown";
}

// G3: one `http.request` line per request, after the response is known. Fields are limited to
// the request id, method, the matched route pattern (not the raw URL: no ids, no query string),
// status and duration. Headers, cookies, bodies, IP addresses and user agents are never logged.
// Must run after hono/request-id so `requestId` is set, and before every other middleware so
// the duration covers them and short-circuiting middleware (CORS preflight, rate limits) are
// logged too.
export const requestLog: MiddlewareHandler = async (c, next) => {
  const startedAt = performance.now();
  await next();
  const durationMs = Math.round((performance.now() - startedAt) * 10) / 10;
  const matched = routePath(c, -1);
  // A catch-all pattern means no real route matched (404); do not log attacker-chosen paths.
  const route = matched === "" || matched.endsWith("*") ? "unmatched" : matched;
  const status = c.res.status;
  const level = Object.hasOwn(quietRoutes, route)
    ? "debug"
    : status >= 500
      ? "error"
      : status >= 400
        ? "warn"
        : "info";
  logger[level]({
    event: "http.request",
    requestId: c.get("requestId"),
    method: c.req.method,
    route,
    status,
    durationMs,
  });
  metrics.observe("http.request_duration", durationMs, { route });
  // Authentication failures: counted by the code the API answered with.
  if (status === 401)
    metrics.increment("auth.failures", {
      source: "http",
      code: await errorCodeOf(c.res),
    });
};
