import type { MiddlewareHandler } from "hono";
import { isAccessSessionLive, verifyAccessToken } from "../lib/session.js";
import type { AccessClaims } from "../lib/session.js";
import { SessionCheckUnavailableError } from "../lib/sessionCache.js";
import { errorBody } from "../lib/errors.js";
import { logger } from "../lib/logger.js";

export type AuthVariables = { userId: string; sessionId: string };
export const requireAuth: MiddlewareHandler<{
  Variables: AuthVariables;
}> = async (c, next) => {
  const authorization = c.req.header("Authorization");
  const token = authorization?.startsWith("Bearer ")
    ? authorization.slice(7)
    : "";
  let claims: AccessClaims;
  try {
    claims = await verifyAccessToken(token);
  } catch {
    return c.json(errorBody("UNAUTHENTICATED", "인증이 필요합니다"), 401);
  }
  // E2: the session behind a valid token is checked against the revocation registry and a
  // bounded, short-lived cache of the `Session` row (lib/sessionCache.ts); a miss reads the row.
  let live: boolean;
  try {
    live = await isAccessSessionLive(claims);
  } catch (error) {
    // The row could not be confirmed inside the staleness budget (a very slow database read).
    // Fail closed and tell the client to try again; it is not a verdict on the session, so it is
    // not a 401 (which would send the client through refresh and, on failure, to the login).
    // Any other failure (a database error) is not caught here and ends as a 500.
    if (!(error instanceof SessionCheckUnavailableError)) throw error;
    logger.warn("auth.session_lookup_stale", {
      requestId: c.get("requestId"),
      ageMs: error.ageMs,
    });
    c.header("Retry-After", "5");
    return c.json(
      errorBody("SERVICE_UNAVAILABLE", "인증을 확인하지 못했습니다"),
      503,
    );
  }
  if (!live) {
    return c.json(errorBody("UNAUTHENTICATED", "인증이 필요합니다"), 401);
  }
  c.set("userId", claims.userId);
  c.set("sessionId", claims.sessionId);
  await next();
};
