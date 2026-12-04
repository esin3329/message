import { randomUUID } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { routePath } from "hono/route";
import { apiErrorCode, httpMethod } from "../lib/codes.js";
import { logger, type LogLevel } from "../lib/logger.js";
import { metrics } from "../lib/metrics.js";

declare module "hono" {
  interface ContextVariableMap {
    requestId: string;
  }
}

// Probe traffic is frequent and uninteresting; it is logged at debug only.
const quietRoutes: Record<string, true> = {
  "/api/health": true,
  "/api/ready": true,
};

// G3: the request id is generated here for every request. An `X-Request-Id` sent by the client
// is ignored (it is client-controlled text and must not reach a log line); the generated id is
// returned in the response header so a client can quote it in a report.
export const requestId: MiddlewareHandler = async (c, next) => {
  const id = randomUUID();
  c.set("requestId", id);
  c.header("X-Request-Id", id);
  await next();
};

// The error code of a JSON error body (`{ error: { code } }`), reduced to the allow-list.
async function errorCodeOf(response: Response): Promise<string> {
  try {
    const body: unknown = await response.clone().json();
    if (typeof body === "object" && body !== null && "error" in body) {
      const error = body.error;
      if (typeof error === "object" && error !== null && "code" in error)
        return apiErrorCode(error.code);
    }
  } catch {
    // Not a JSON error body.
  }
  return "other";
}

// G3: one `http.request` line per request, after the response is known. Fields are the
// generated request id, an allow-listed method, the matched route pattern (a literal from our
// own route table, never the raw URL), the status and the duration. Headers, cookies, bodies,
// query strings, IP addresses and user agents are never logged. Must run after `requestId` and
// before every other middleware so the duration covers them and short-circuiting middleware
// (CORS preflight, rate limits) are logged too.
export const requestLog: MiddlewareHandler = async (c, next) => {
  const startedAt = performance.now();
  await next();
  const durationMs = Math.round((performance.now() - startedAt) * 10) / 10;
  const matched = routePath(c, -1);
  // A catch-all pattern means no real route matched (404).
  const route = matched === "" || matched.endsWith("*") ? "unmatched" : matched;
  const status = c.res.status;
  const level: LogLevel = Object.hasOwn(quietRoutes, route)
    ? "debug"
    : status >= 500
      ? "error"
      : status >= 400
        ? "warn"
        : "info";
  logger[level]("http.request", {
    requestId: c.get("requestId"),
    method: httpMethod(c.req.method),
    route,
    status,
    durationMs,
  });
  if (route !== "unmatched")
    metrics.observe("http.request_duration", durationMs, { route });
  // Authentication failures: 401, and a rejected Origin, counted by the allow-listed code.
  if (status === 401 || status === 403) {
    const code = await errorCodeOf(c.res);
    if (status === 401 || code === "ORIGIN_REJECTED")
      metrics.increment("auth.failures", { source: "http", code });
  }
};
