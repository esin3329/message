import type { MiddlewareHandler } from "hono";
import { isAccessSessionLive, verifyAccessToken } from "../lib/session.js";
import type { AccessClaims } from "../lib/session.js";
import { errorBody } from "../lib/errors.js";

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
  if (!(await isAccessSessionLive(claims))) {
    return c.json(errorBody("UNAUTHENTICATED", "인증이 필요합니다"), 401);
  }
  c.set("userId", claims.userId);
  c.set("sessionId", claims.sessionId);
  await next();
};
