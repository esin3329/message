import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "./app.js";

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

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
});

describe("D4: POST /api/csp-report", () => {
  it("application/csp-report 본문을 인증 없이 받아 204를 주고 구조화 로그 한 줄만 남긴다", async () => {
    const response = await report(
      JSON.stringify(legacyReport),
      "application/csp-report",
    );
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(JSON.parse(line)).toEqual({
      event: "csp-violation",
      directive: "script-src-elem",
      blockedUri: "https://evil.example/x.js",
      documentUri: "http://localhost:5173/login",
      disposition: "report",
    });
    expect(line).not.toContain("must not be logged");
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
    expect(warn).toHaveBeenCalledTimes(2);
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
    expect(warn).not.toHaveBeenCalled();
  });

  it("지원하지 않는 Content-Type은 415, 깨진 JSON은 400이다", async () => {
    expect((await report("{}", "application/json")).status).toBe(415);
    expect((await report("{}", "text/plain")).status).toBe(415);
    expect((await report("{}", null)).status).toBe(415);
    expect((await report("{not json", "application/csp-report")).status).toBe(
      400,
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it("알아볼 수 없는 JSON은 204로 받고 기록하지 않는다", async () => {
    expect((await report("{}", "application/csp-report")).status).toBe(204);
    expect(warn).not.toHaveBeenCalled();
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
    expect(warn).toHaveBeenCalledTimes(60);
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
