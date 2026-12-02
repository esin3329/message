import type { MiddlewareHandler } from "hono";
import { secureHeaders } from "hono/secure-headers";
import type { Env } from "./env.js";

// D4: every value is spelled out so an upgrade of Hono's defaults cannot change what we send.
// Responses are JSON only, so the CSP allows nothing to load or be framed.
const apiPolicy = {
  defaultSrc: ["'none'"],
  baseUri: ["'none'"],
  formAction: ["'none'"],
};
const frameAncestors = { frameAncestors: ["'none'"] };

export function apiSecurityHeaders(
  settings: Pick<Env, "CSP_MODE" | "HSTS_MAX_AGE">,
): MiddlewareHandler {
  // Browsers ignore `frame-ancestors` in a Report-Only policy, so it always goes in the
  // enforced header; the remaining directives follow CSP_MODE.
  const csp =
    settings.CSP_MODE === "enforce"
      ? { contentSecurityPolicy: { ...apiPolicy, ...frameAncestors } }
      : {
          contentSecurityPolicy: frameAncestors,
          contentSecurityPolicyReportOnly: apiPolicy,
        };
  return secureHeaders({
    ...csp,
    strictTransportSecurity: `max-age=${settings.HSTS_MAX_AGE}`,
    xContentTypeOptions: "nosniff",
    referrerPolicy: "strict-origin-when-cross-origin",
    crossOriginOpenerPolicy: "same-origin",
    // The web app is served from another origin and reads these responses via CORS.
    crossOriginResourcePolicy: "cross-origin",
    xFrameOptions: "DENY",
  });
}
