import { afterEach, beforeEach, describe, expect, it } from "vitest";
import app from "./app.js";
import { logger, setLogSink } from "./lib/logger.js";

// Every scenario that touches the limiter uses its own peer address: the limiter is a
// process-wide singleton.
const legacyReport = {
  "csp-report": {
    "document-uri": "http://localhost:5173/login?next=/rooms",
    "effective-directive": "script-src-elem",
    "blocked-uri": "https://evil.example/x.js",
    disposition: "report",
    "script-sample": "must not be logged",
  },
};

function report(
  body: BodyInit,
  contentType: string | null,
  address?: string,
): Response | Promise<Response> {
  const headers = new Headers();
  if (contentType) headers.set("Content-Type", contentType);
  return app.request(
    "/api/csp-report",
    { method: "POST", headers, body },
    address ? { incoming: { socket: { remoteAddress: address } } } : undefined,
  );
}

let lines: string[] = [];
let previousLevel: string;
beforeEach(() => {
  lines = [];
  previousLevel = logger.level;
  logger.level = "warn";
  setLogSink((line) => lines.push(line));
});
afterEach(() => {
  logger.level = previousLevel;
  setLogSink(undefined);
});

// The csp-violation lines; the access log also writes a line for every 4xx response.
function violations(): Record<string, unknown>[] {
  return lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.event === "csp-violation");
}

describe("D4: POST /api/csp-report", () => {
  it("application/csp-report 본문을 인증 없이 받아 204를 주고 분류된 로그 한 줄만 남긴다", async () => {
    const response = await report(
      JSON.stringify(legacyReport),
      "application/csp-report",
    );
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(violations()).toEqual([
      expect.objectContaining({
        event: "csp-violation",
        directive: "script-src-elem",
        blockedCategory: "external",
        documentCategory: "app",
        disposition: "report",
      }),
    ]);
    const output = lines.join("");
    for (const secret of [
      "must not be logged",
      "evil.example",
      "x.js",
      "localhost",
      "/login",
      "next=",
    ])
      expect(output).not.toContain(secret);
  });

  it("application/reports+json 배열도 받아 건마다 한 줄을 남긴다", async () => {
    const response = await report(
      JSON.stringify([
        {
          type: "csp-violation",
          body: { effectiveDirective: "img-src", blockedURL: "inline" },
        },
        {
          type: "csp-violation",
          body: {
            effectiveDirective: "connect-src",
            blockedURL: "https://x.example/",
          },
        },
      ]),
      "application/reports+json; charset=utf-8",
    );
    expect(response.status).toBe(204);
    expect(violations()).toHaveLength(2);
  });

  it("공격자가 고른 문자열은 어떤 필드로도 기록되지 않는다", async () => {
    const secret = "synthetic-secret-5d2e";
    const response = await report(
      JSON.stringify({
        "csp-report": {
          "document-uri": `https://${secret}.example/${secret}?token=${secret}#${secret}`,
          "violated-directive": `${secret}-directive 'self'`,
          "blocked-uri": `chrome-extension://${secret}/inject.js`,
          disposition: `${secret}-disposition`,
          referrer: secret,
          "source-file": secret,
          "script-sample": secret,
          "original-policy": secret,
        },
      }),
      "application/csp-report",
    );
    expect(response.status).toBe(204);
    expect(lines.join("")).not.toContain(secret);
    expect(violations()).toEqual([
      expect.objectContaining({
        directive: "other",
        blockedCategory: "extension",
        documentCategory: "external",
        disposition: "unknown",
      }),
    ]);
  });

  it("본문이 16KB를 넘으면 413이고 아무것도 기록하지 않는다", async () => {
    const response = await report(
      JSON.stringify({
        "csp-report": { "blocked-uri": "a".repeat(20 * 1024) },
      }),
      "application/csp-report",
    );
    expect(response.status).toBe(413);
    expect(
      ((await response.json()) as { error: { code: string } }).error.code,
    ).toBe("PAYLOAD_TOO_LARGE");
    expect(violations()).toHaveLength(0);
  });

  it("지원하지 않는 Content-Type은 415, 깨진 JSON은 400이다", async () => {
    expect((await report("{}", "application/json")).status).toBe(415);
    expect((await report("{}", "text/plain")).status).toBe(415);
    expect((await report("{}", null)).status).toBe(415);
    expect((await report("{not json", "application/csp-report")).status).toBe(
      400,
    );
    expect(violations()).toHaveLength(0);
  });

  it("알아볼 수 없는 JSON은 204로 받고 기록하지 않는다", async () => {
    expect((await report("{}", "application/csp-report")).status).toBe(204);
    expect(violations()).toHaveLength(0);
  });

  it("주소별로 분당 60건까지만 받고 넘으면 429와 Retry-After를 준다", async () => {
    const address = "203.0.113.50";
    for (let index = 0; index < 60; index += 1)
      expect(
        (
          await report(
            JSON.stringify(legacyReport),
            "application/csp-report",
            address,
          )
        ).status,
      ).toBe(204);
    const limited = await report(
      JSON.stringify(legacyReport),
      "application/csp-report",
      address,
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toMatch(/^\d+$/);
    expect(violations()).toHaveLength(60);
    // The reporting address is not written to the log either.
    expect(lines.join("")).not.toContain(address);
    // Another address is unaffected.
    expect(
      (
        await report(
          JSON.stringify(legacyReport),
          "application/csp-report",
          "203.0.113.51",
        )
      ).status,
    ).toBe(204);
  });
});
