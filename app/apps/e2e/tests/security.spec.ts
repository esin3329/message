import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "../support/fixtures.js";
import { collectCspViolations } from "../support/csp.js";
import {
  createRoom,
  expectMessage,
  loadHistoryUntilVisible,
  roomHeading,
  roomIdOf,
  sendMessage,
  signIn,
  toggleTheme,
  waitForRealtime,
} from "../support/pages.js";
import { uniqueName } from "../support/rest.js";
import { seedMessages } from "../support/seed.js";
import { apiUrl, webUrl } from "../support/env.js";

// D4: the E2E stack builds the web app and runs the API with CSP_MODE=enforce, so a violation
// is blocked here, not just reported.
for (const path of ["/login", "/rooms"])
  test(`문서 응답 ${path}에 보안 헤더가 있다`, async ({ page }) => {
    const response = await page.goto(path);
    const headers = response?.headers() ?? {};
    const csp = headers["content-security-policy"] ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toMatch(/script-src [^;]*'sha256-/);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(headers["content-security-policy-report-only"]).toBeUndefined();
    expect(headers["strict-transport-security"]).toMatch(/^max-age=\d+/);
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(headers["cross-origin-opener-policy"]).toBe("same-origin");
    // D4 reporting: the violation endpoint is on the same origin as the page.
    expect(csp).toContain("report-uri /api/csp-report");
    expect(csp).toContain("report-to csp-endpoint");
    expect(headers["reporting-endpoints"]).toBe(
      'csp-endpoint="/api/csp-report"',
    );
  });

test("API 응답에도 보안 헤더가 있다", async ({ request }) => {
  const response = await request.get(`${apiUrl}/api/health`);
  const headers = response.headers();
  expect(headers["content-security-policy"]).toContain("default-src 'none'");
  expect(headers["strict-transport-security"]).toMatch(/^max-age=\d+/);
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
  expect(headers["cross-origin-opener-policy"]).toBe("same-origin");
  expect(headers["content-security-policy"]).toContain(
    "report-uri /api/csp-report",
  );
  expect(headers["reporting-endpoints"]).toBe('csp-endpoint="/api/csp-report"');
});

test("위반 보고 엔드포인트는 앱과 같은 출처(프록시)에서 인증 없이 204로 받는다", async ({
  request,
}) => {
  const response = await request.post(`${webUrl}/api/csp-report`, {
    headers: { "Content-Type": "application/csp-report" },
    data: JSON.stringify({
      "csp-report": {
        "effective-directive": "img-src",
        "blocked-uri": "https://example.invalid/pixel.png",
        "document-uri": `${webUrl}/login`,
        disposition: "report",
      },
    }),
  });
  expect(response.status()).toBe(204);
});

test("핵심 흐름(로그인·방 입장·전송·과거 이력·테마 전환) 동안 CSP 위반이 0건이다", async ({
  openSession,
  accounts,
}) => {
  const roomName = uniqueName("e2e-csp-flow");
  const oldest = "seed-001";
  const sent = uniqueName("csp-flow");
  const { context, page } = await openSession();
  const violations = await collectCspViolations(context);

  await signIn(page, accounts.erin);
  await toggleTheme(page, "light");
  await createRoom(page, roomName);
  seedMessages({
    roomId: roomIdOf(page),
    senderUsername: accounts.erin.username,
    count: 70,
    textOf: (index) => `seed-${String(index).padStart(3, "0")}`,
  });
  // Reload so the room opens with the stored history: newest 30 first, older ones on scrolling up.
  await page.reload();
  await expect(roomHeading(page, roomName)).toBeVisible();
  await expect(page.getByRole("article").last()).toContainText("seed-070");
  await expect(
    page.getByRole("article").filter({ hasText: oldest }),
  ).toHaveCount(0);
  await loadHistoryUntilVisible(page, oldest);

  await waitForRealtime(page);
  await sendMessage(page, sent);
  await expectMessage(page, sent);

  // The theme survives a reload because an inline script (allowed by hash) applies it before paint.
  await toggleTheme(page, "dark");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(roomHeading(page, roomName)).toBeVisible();

  expect(violations).toEqual([]);
});

// Chromium's 'strict-dynamic' trusts scripts that the app's own (hashed) bundle creates, so an
// element made with document.createElement("script") would run; that is by design and not what
// an injection looks like. What an attacker can actually reach is markup the parser sees: inline
// event handlers and parser-inserted inline scripts. Both must be blocked.
test("주입된 인라인 이벤트 핸들러와 인라인 스크립트, 허용되지 않은 외부 요청은 차단되고 위반으로 보고된다", async ({
  openSession,
}) => {
  const { context, page } = await openSession();
  const violations = await collectCspViolations(context);
  await page.goto("/login");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

  await page.evaluate(() => {
    const markup = document.createElement("div");
    markup.innerHTML =
      '<img src="https://example.invalid/pixel.png" onerror="window.injectedHandler = true">';
    document.body.append(markup);
  });
  const reachedExternalHost = await page.evaluate(() =>
    fetch("https://example.invalid/data").then(
      () => true,
      () => false,
    ),
  );
  // document.write feeds the HTML parser, so this inline script is parser-inserted.
  await page.evaluate(() => {
    document.write("<script>window.injectedInlineScript = true;</script>");
    document.close();
  });

  expect(reachedExternalHost).toBe(false);
  expect(
    await page.evaluate(() => [
      "injectedHandler" in window,
      "injectedInlineScript" in window,
    ]),
  ).toEqual([false, false]);
  // document.write replaces the document and drops its event listeners, so that one violation is
  // only visible in the console.
  await expect
    .poll(() => violations)
    .toEqual(
      expect.arrayContaining([
        "script-src-attr blocked inline (enforce)",
        expect.stringContaining("Executing inline script violates"),
        "img-src blocked https://example.invalid/pixel.png (enforce)",
        "connect-src blocked https://example.invalid/data (enforce)",
      ]),
    );
});

test("다른 출처의 페이지가 앱을 iframe으로 열면 차단된다", async ({
  openSession,
}) => {
  const { context, page } = await openSession();
  // A page on another origin, served by the test itself (no DNS involved).
  await context.route("http://embedder.test/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><title>embedder</title><iframe id="app" src="${webUrl}/login" width="800" height="600"></iframe>`,
    }),
  );
  await page.goto("http://embedder.test/");
  const frame = page.frameLocator("#app");
  const child = page
    .frames()
    .find((candidate) => candidate !== page.mainFrame());
  expect(child).toBeDefined();

  await expect.poll(() => child?.url()).toMatch(/^chrome-error:/);
  await expect(frame.getByRole("heading", { level: 1 })).toHaveCount(0);
});

// The loader that starts the app must not run before the parser has reached <div id="root">:
// a dynamically inserted module script is async, so a loader placed in <head> can win the race
// when the document body arrives late (slow network, large HTML).
test("문서 본문이 늦게 도착해도 앱이 렌더된다", async ({ openSession }) => {
  const bodyDelayMs = 1500;
  const server = createServer((request, response) => {
    void relay(request, response, bodyDelayMs);
  });
  await new Promise<void>((done) => server.listen(0, "localhost", done));
  try {
    const port = (server.address() as AddressInfo).port;
    const { context, page } = await openSession();
    const violations = await collectCspViolations(context);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://localhost:${port}/login`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    expect(errors).toEqual([]);
    expect(violations).toEqual([]);
  } finally {
    server.close();
  }
});

// Forwards every request to the web server; only the document is split in two writes with a
// pause in between, so the head is parsed long before the body.
async function relay(
  request: IncomingMessage,
  response: ServerResponse,
  bodyDelayMs: number,
): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const upstream = await fetch(new URL(request.url ?? "/", webUrl), {
    method: request.method,
    headers: Object.fromEntries(
      Object.entries(request.headers).filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === "string" && entry[0] !== "host",
      ),
    ),
    body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
    redirect: "manual",
  });
  const headers: Record<string, string> = {};
  upstream.headers.forEach((value, name) => {
    if (
      ![
        "content-encoding",
        "content-length",
        "transfer-encoding",
        "connection",
      ].includes(name)
    )
      headers[name] = value;
  });
  response.writeHead(upstream.status, headers);
  const body = await upstream.text();
  const split = body.indexOf("<body");
  if (!headers["content-type"]?.includes("text/html") || split < 0) {
    response.end(body);
    return;
  }
  response.write(body.slice(0, split));
  await new Promise((done) => setTimeout(done, bodyDelayMs));
  response.end(body.slice(split));
}
