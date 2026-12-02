import type { BrowserContext, Page } from "@playwright/test";

// Network faults for the auth scenarios (A2). They act on the browser's requests, never on the
// server, so the real session on the server stays intact.

export type RefreshFault = "503" | "network" | "401";
export type RefreshOutcome = number | "failed";

/** Records what the browser got for every POST /api/auth/refresh, in order. */
export function observeRefresh(context: BrowserContext): RefreshOutcome[] {
  const outcomes: RefreshOutcome[] = [];
  const isRefresh = (url: string, method: string): boolean =>
    new URL(url).pathname === "/api/auth/refresh" && method === "POST";
  context.on("response", (response) => {
    if (isRefresh(response.url(), response.request().method()))
      outcomes.push(response.status());
  });
  context.on("requestfailed", (request) => {
    if (isRefresh(request.url(), request.method())) outcomes.push("failed");
  });
  return outcomes;
}

/** The next refresh requests fail in the given way, one fault each; later ones pass through. */
export async function failRefresh(
  context: BrowserContext,
  faults: readonly RefreshFault[],
): Promise<void> {
  const pending = [...faults];
  await context.route("**/api/auth/refresh", async (route) => {
    const fault = route.request().method() === "POST" ? pending.shift() : null;
    if (fault === "network") return route.abort("connectionrefused");
    if (fault === "503")
      return route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: "UNAVAILABLE", message: "일시 장애" },
        }),
      });
    if (fault === "401")
      return route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "INVALID_SESSION",
            message: "세션을 복원할 수 없습니다",
          },
        }),
      });
    return route.continue();
  });
}

export type RoomRequest = { status: number; authorization: string | null };

/**
 * Answers the next GET /api/rooms/:id (the room detail the room screen reads, C1) with 401, as
 * if the access token had just expired, and records every such request with its Authorization
 * header and status.
 */
export async function expireAccessTokenOnNextRoomDetail(
  page: Page,
): Promise<RoomRequest[]> {
  const seen: RoomRequest[] = [];
  let expired = false;
  const isRoomDetail = (url: string, method: string): boolean =>
    /^\/api\/rooms\/[^/]+$/.test(new URL(url).pathname) && method === "GET";
  await page.route("**/api/rooms/*", async (route) => {
    if (
      expired ||
      route.request().method() !== "GET" ||
      !isRoomDetail(route.request().url(), "GET")
    )
      return route.continue();
    expired = true;
    return route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "INVALID_SESSION", message: "세션이 만료되었습니다" },
      }),
    });
  });
  page.on("response", (response) => {
    const request = response.request();
    if (isRoomDetail(request.url(), request.method()))
      seen.push({
        status: response.status(),
        authorization: request.headers()["authorization"] ?? null,
      });
  });
  return seen;
}
