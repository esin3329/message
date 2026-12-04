import { describe, expect, it } from "vitest";
import app from "./app.js";

// D3 contract on the cookie endpoints: CORS_ORIGINS is http://localhost:5173 in the test setup.
// Synthetic requests only; the accounts live in the temporary test database.
const runId = `origin-${Date.now()}`;
const password = "Integration-test-2026!";
const web = "http://localhost:5173";
let counter = 0;

const cookieOf = (response: Response): string => {
  const value = response.headers
    .get("set-cookie")
    ?.match(/refreshToken=([^;,]*)/)?.[1];
  if (!value) throw new Error("response carried no refresh cookie");
  return `refreshToken=${value}`;
};

async function signIn(): Promise<{ cookie: string }> {
  const username = `${runId}-${counter++}`;
  const headers = { "Content-Type": "application/json" };
  const body = JSON.stringify({ username, password });
  const registered = await app.request("/api/auth/register", {
    method: "POST",
    headers,
    body,
  });
  expect(registered.status).toBe(201);
  const login = await app.request("/api/auth/login", {
    method: "POST",
    headers,
    body,
  });
  expect(login.status).toBe(200);
  return { cookie: cookieOf(login) };
}

const call = (
  path: "/api/auth/refresh" | "/api/auth/logout",
  cookie: string,
  headers: Record<string, string>,
): Promise<Response> =>
  Promise.resolve(
    app.request(path, {
      method: "POST",
      headers: { Cookie: cookie, ...headers },
    }),
  );

const rejectedHeaders: Record<string, string>[] = [
  { Origin: "https://evil.example.net", "Sec-Fetch-Site": "same-origin" },
  { Origin: "https://evil.example.net", "Sec-Fetch-Site": "cross-site" },
  { Origin: "https://evil.example.net" },
  // localhost and 127.0.0.1 are different origins: only the listed one passes.
  { Origin: "http://127.0.0.1:5173", "Sec-Fetch-Site": "same-origin" },
  { Origin: "null", "Sec-Fetch-Site": "same-origin" },
  { "Sec-Fetch-Site": "same-site" },
  { "Sec-Fetch-Site": "cross-site" },
  { "Sec-Fetch-Site": "none" },
  {},
];

describe("D3 Origin policy on /refresh and /logout", () => {
  it("rejects untrusted requests with 403 ORIGIN_REJECTED before touching the session", async () => {
    const account = await signIn();
    for (const headers of rejectedHeaders) {
      for (const path of ["/api/auth/refresh", "/api/auth/logout"] as const) {
        const response = await call(path, account.cookie, headers);
        expect(response.status, JSON.stringify(headers)).toBe(403);
        expect(await response.json()).toMatchObject({
          error: { code: "ORIGIN_REJECTED" },
        });
        // No rotation, no revocation, and the cookie is left alone.
        expect(response.headers.get("set-cookie")).toBeNull();
      }
    }
    // Every rejected request above would have revoked or rotated the session if it had run.
    const refreshed = await call("/api/auth/refresh", account.cookie, {
      Origin: web,
    });
    expect(refreshed.status).toBe(200);
  });

  it("does not spend the refresh budget on rejected requests", async () => {
    const account = await signIn();
    // The limit is 10 per minute per family; 12 rejected requests are far beyond it.
    for (let attempt = 0; attempt < 12; attempt += 1)
      expect((await call("/api/auth/refresh", account.cookie, {})).status).toBe(
        403,
      );
    expect(
      (await call("/api/auth/refresh", account.cookie, { Origin: web })).status,
    ).toBe(200);
  });

  it.each(["same-origin", "same-site", "cross-site", undefined])(
    "accepts a listed Origin whatever Sec-Fetch-Site says (%s)",
    async (site) => {
      const account = await signIn();
      const headers: Record<string, string> = { Origin: web };
      if (site) headers["Sec-Fetch-Site"] = site;
      const refreshed = await call(
        "/api/auth/refresh",
        account.cookie,
        headers,
      );
      expect(refreshed.status).toBe(200);
      // Split deployments are cross-origin: CORS must still let the page read the answer.
      expect(refreshed.headers.get("access-control-allow-origin")).toBe(web);
      expect(refreshed.headers.get("access-control-allow-credentials")).toBe(
        "true",
      );
      const loggedOut = await call(
        "/api/auth/logout",
        cookieOf(refreshed),
        headers,
      );
      expect(loggedOut.status).toBe(204);
    },
  );

  it("accepts a request without Origin only when Sec-Fetch-Site is same-origin", async () => {
    const account = await signIn();
    const refreshed = await call("/api/auth/refresh", account.cookie, {
      "Sec-Fetch-Site": "same-origin",
    });
    expect(refreshed.status).toBe(200);
    const loggedOut = await call("/api/auth/logout", cookieOf(refreshed), {
      "Sec-Fetch-Site": "same-origin",
    });
    expect(loggedOut.status).toBe(204);
  });

  it("does not guard login or register, which carry no session cookie", async () => {
    const username = `${runId}-open`;
    const body = JSON.stringify({ username, password });
    const headers = { "Content-Type": "application/json" };
    const registered = await app.request("/api/auth/register", {
      method: "POST",
      headers,
      body,
    });
    expect(registered.status).toBe(201);
    const login = await app.request("/api/auth/login", {
      method: "POST",
      headers,
      body,
    });
    expect(login.status).toBe(200);
  });
});
