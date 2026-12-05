import { Hono, type Context } from "hono";
import { createMiddleware } from "hono/factory";
import { zValidator } from "@hono/zod-validator";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { getConnInfo } from "@hono/node-server/conninfo";
import { rateLimiter } from "hono-rate-limiter";
import { z } from "zod";
import { logger } from "../lib/logger.js";
import { metrics } from "../lib/metrics.js";
import { env } from "../lib/env.js";
import { allowedOrigins } from "../lib/constants.js";
import { errorBody } from "../lib/errors.js";
import { checkOrigin } from "../lib/originPolicy.js";
import {
  clientAddress,
  limitRequests,
  rateLimits,
  tooManyRequests,
} from "../lib/rateLimit.js";
import { getBroadcaster } from "../lib/realtime.js";
import {
  createSession,
  findRefreshFamilyId,
  revokeRefreshToken,
  rotateSession,
} from "../lib/session.js";
import {
  authenticateUser,
  getUserProfile,
  normalizeUsername,
  registerUser,
} from "../services/auth.service.js";
import { requireAuth, type AuthVariables } from "../middleware/auth.js";

const credentialsSchema = z.object({
  username: z
    .string()
    .trim()
    .min(3)
    .max(32)
    .regex(/^[a-zA-Z0-9_-]+$/),
  password: z.string().min(12).max(128),
});
const credentialsValidator = zValidator(
  "json",
  credentialsSchema,
  (result, c) => {
    if (!result.success)
      return c.json(
        errorBody(
          "INVALID_INPUT",
          "사용자명 또는 비밀번호 형식이 올바르지 않습니다",
        ),
        400,
      );
  },
);
const cookieOptions = {
  path: "/api/auth",
  httpOnly: true,
  secure: env.COOKIE_SECURE,
  sameSite: "Strict" as const,
  maxAge: 7 * 24 * 60 * 60,
};
const refreshCookie = "refreshToken";

function putRefreshCookie(
  c: Context<{ Variables: AuthVariables }>,
  token: string,
): void {
  setCookie(c, refreshCookie, token, cookieOptions);
}

// D1: five login attempts per minute per username and address (fixed window, `RateLimit-*` and
// `Retry-After` headers from hono-rate-limiter). The counter store comes from `RateLimitStore`
// (H1); window, limit, key and answer are the same as before the store moved behind it.
const loginLimit = rateLimiter({
  windowMs: 60_000,
  limit: 5,
  store: rateLimits.loginAttempt,
  keyGenerator: async (c) => {
    let username = "invalid";
    try {
      const body: unknown = await c.req.raw.clone().json();
      if (
        typeof body === "object" &&
        body !== null &&
        "username" in body &&
        typeof body.username === "string"
      )
        username = normalizeUsername(body.username) || "invalid";
    } catch {
      username = "invalid";
    }
    let address = "local";
    try {
      address = getConnInfo(c).remote.address ?? address;
    } catch {
      address = "local";
    }
    return `${username}:${address}`;
  },
  handler: (c) =>
    c.json(errorBody("RATE_LIMITED", "요청 횟수를 초과했습니다"), 429),
});

// D3: the endpoints that act on the refresh cookie accept only requests that provably come from
// an allowed origin. It runs before any limiter, so a rejected request never spends a family's
// refresh budget.
const trustedOrigin = createMiddleware<AuthEnv>(async (c, next) => {
  const decision = checkOrigin(
    {
      origin: c.req.header("Origin"),
      secFetchSite: c.req.header("Sec-Fetch-Site"),
    },
    allowedOrigins,
  );
  if (decision === "reject")
    return c.json(
      errorBody("ORIGIN_REJECTED", "허용되지 않은 출처의 요청입니다"),
      403,
    );
  await next();
});

type AuthEnv = { Variables: AuthVariables };
const addressKey = (c: Context<AuthEnv>): string | undefined => {
  const address = clientAddress(c);
  return address === undefined ? undefined : `ip:${address}`;
};
// D1: five registrations per hour per address.
const registerLimit = limitRequests<AuthEnv>(rateLimits.register, addressKey);
// D1: ten refreshes per minute per session family; unknown cookies fall back to the address.
const refreshLimit = limitRequests<AuthEnv>(rateLimits.refresh, async (c) => {
  const token = getCookie(c, refreshCookie);
  const familyId = token ? await findRefreshFamilyId(token) : null;
  return familyId ? `family:${familyId}` : addressKey(c);
});

const auth = new Hono<{ Variables: AuthVariables }>()
  .post("/register", credentialsValidator, registerLimit, async (c) => {
    const body = c.req.valid("json");
    const result = await registerUser(
      normalizeUsername(body.username),
      body.password,
    );
    if (result.status === "taken")
      return c.json(
        errorBody("USERNAME_TAKEN", "이미 사용 중인 사용자명입니다"),
        409,
      );
    return c.json({ user: result.user }, 201);
  })
  .post("/login", loginLimit, credentialsValidator, async (c) => {
    const body = c.req.valid("json");
    const account = normalizeUsername(body.username);
    // D1: per-account failure accounting, independent of the client address.
    const blocked = rateLimits.loginFailures.check(account);
    if (!blocked.allowed) return tooManyRequests(c, blocked.retryAfterMs);
    const user = await authenticateUser(account, body.password);
    if (!user) {
      rateLimits.loginFailures.recordFailure(account);
      return c.json(
        errorBody(
          "INVALID_CREDENTIALS",
          "사용자명 또는 비밀번호가 올바르지 않습니다",
        ),
        401,
      );
    }
    rateLimits.loginFailures.reset(account);
    const session = await createSession(user.id);
    putRefreshCookie(c, session.refreshToken);
    return c.json({
      accessToken: session.accessToken,
      expiresAt: session.expiresAt,
      user,
    });
  })
  .post("/refresh", trustedOrigin, refreshLimit, async (c) => {
    const token = getCookie(c, refreshCookie);
    if (!token)
      return c.json(
        errorBody("INVALID_SESSION", "세션을 복원할 수 없습니다"),
        401,
      );
    const result = await rotateSession(token);
    if (result.status !== "ok") {
      if (result.revokedFamilyId)
        getBroadcaster().disconnectFamily(result.revokedFamilyId);
      deleteCookie(c, refreshCookie, {
        path: "/api/auth",
        httpOnly: true,
        secure: env.COOKIE_SECURE,
        sameSite: "Strict",
      });
      return c.json(
        result.status === "reused"
          ? errorBody("SESSION_REUSED", "세션을 복원할 수 없습니다")
          : errorBody("INVALID_SESSION", "세션을 복원할 수 없습니다"),
        401,
      );
    }
    if (result.grace) {
      // A1: the grace window replays a rotation. Only the fixed event and a counter are
      // recorded; the address, User-Agent and session family are not, because they identify
      // clients and sessions and the line is readable by everyone with log access. The server
      // request id ties the line to its `http.request` entry.
      metrics.increment("auth.refresh_grace");
      logger.warn("refresh.grace", { requestId: c.get("requestId") });
    }
    putRefreshCookie(c, result.refreshToken);
    return c.json({
      accessToken: result.accessToken,
      expiresAt: result.expiresAt,
    });
  })
  .post("/logout", trustedOrigin, async (c) => {
    const familyId = await revokeRefreshToken(getCookie(c, refreshCookie));
    if (familyId) getBroadcaster().disconnectFamily(familyId);
    deleteCookie(c, refreshCookie, {
      path: "/api/auth",
      httpOnly: true,
      secure: env.COOKIE_SECURE,
      sameSite: "Strict",
    });
    return c.body(null, 204);
  })
  .get("/me", requireAuth, async (c) => {
    return c.json({ user: await getUserProfile(c.get("userId")) });
  });

export default auth;
