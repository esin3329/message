import type { AppType } from "@repo/api/app-type";
import { hc } from "hono/client";
import { apiOrigin } from "./apiOrigin";
import { authSession } from "./authSession";
import { ApiRequestError } from "./errorMessages";

// Thrown when a request got 401 and the token could not be refreshed for a reason that may pass
// (network, timeout, 5xx, 429). The session stays; the caller may simply try again later.
export class RefreshUnavailableError extends ApiRequestError {
  constructor() {
    super("REFRESH_UNAVAILABLE", 0);
    this.name = "RefreshUnavailableError";
  }
}

// The auth endpoints answer 401 for their own reasons (wrong password, no session); only /me is
// an ordinary authenticated call.
function isAuthEndpoint(input: RequestInfo | URL): boolean {
  const url = new URL(
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url,
    apiOrigin,
  );
  return (
    url.pathname.startsWith("/api/auth/") && url.pathname !== "/api/auth/me"
  );
}

// 401 -> refresh (single flight, cross-tab lock) -> the original request once more (A2).
async function authorizedFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const send = (token: string | null): Promise<Response> => {
    const headers = new Headers(init?.headers);
    if (token) headers.set("Authorization", `Bearer ${token}`);
    else headers.delete("Authorization");
    return fetch(input, { ...init, headers, credentials: "include" });
  };
  const token = authSession.getAccessToken();
  const response = await send(token);
  if (response.status !== 401 || isAuthEndpoint(input)) return response;
  const recovered = await authSession.recoverFromUnauthorized(token);
  if (recovered.status === "ok") return send(recovered.session.accessToken);
  // The server refused the session; the auth layer is already ending it.
  if (recovered.status === "rejected") return response;
  throw new RefreshUnavailableError();
}

export const api = hc<AppType>(apiOrigin, {
  init: { credentials: "include" },
  fetch: authorizedFetch,
});
