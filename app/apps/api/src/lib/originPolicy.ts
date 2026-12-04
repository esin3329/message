// D3: CSRF defence for the endpoints that act on the refresh cookie (`/refresh`, `/logout`).
// SameSite=Strict is the first layer; this is the second, and it does not depend on how the
// deployment splits web and API across hosts. Pure, so every row of the design table is a case.

export type OriginDecision = "allow" | "reject";

export type OriginHeaders = {
  origin: string | undefined;
  secFetchSite: string | undefined;
};

/**
 * First matching rule wins (docs/design-improvement.md, D3):
 * 1. `Origin` present and not `null`: allowed iff it is exactly one of `allowedOrigins`.
 *    `Sec-Fetch-Site` is not consulted, because a legitimate split deployment is `same-site`
 *    or even `cross-site`.
 * 2. `Origin: null` (sandboxed iframe, `data:` URL, some redirects): rejected.
 * 3. No `Origin`: allowed iff `Sec-Fetch-Site` is `same-origin`. `same-site` cannot tell
 *    which subdomain sent the request, so it is not enough.
 * 4. Neither header: rejected (fail closed).
 */
export function checkOrigin(
  headers: OriginHeaders,
  allowedOrigins: readonly string[],
): OriginDecision {
  const { origin, secFetchSite } = headers;
  if (origin !== undefined)
    return origin !== "null" && allowedOrigins.includes(origin)
      ? "allow"
      : "reject";
  return secFetchSite === "same-origin" ? "allow" : "reject";
}
