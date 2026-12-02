import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { apiSecurityHeaders } from "./securityHeaders.js";

async function headersFor(settings: Parameters<typeof apiSecurityHeaders>[0]) {
  const app = new Hono()
    .use("*", apiSecurityHeaders(settings))
    .get("/", (c) => c.json({}));
  return (await app.request("/")).headers;
}

describe("apiSecurityHeaders", () => {
  it("report-only: 강제 헤더에는 frame-ancestors만, 나머지는 Report-Only 헤더", async () => {
    const headers = await headersFor({
      CSP_MODE: "report-only",
      HSTS_MAX_AGE: 100,
    });
    expect(headers.get("Content-Security-Policy")).toBe(
      "frame-ancestors 'none'; report-uri /api/csp-report; report-to csp-endpoint",
    );
    expect(headers.get("Content-Security-Policy-Report-Only")).toContain(
      "default-src 'none'",
    );
  });

  it("enforce: 전체 정책이 강제 헤더에 들어가고 Report-Only 헤더는 없다", async () => {
    const headers = await headersFor({
      CSP_MODE: "enforce",
      HSTS_MAX_AGE: 100,
    });
    const policy = headers.get("Content-Security-Policy") ?? "";
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(headers.get("Content-Security-Policy-Report-Only")).toBeNull();
  });

  it("두 모드 모두 위반 보고 경로를 report-uri, report-to, Reporting-Endpoints로 알린다", async () => {
    for (const mode of ["report-only", "enforce"] as const) {
      const headers = await headersFor({ CSP_MODE: mode, HSTS_MAX_AGE: 100 });
      expect(headers.get("Reporting-Endpoints")).toBe(
        'csp-endpoint="/api/csp-report"',
      );
      for (const name of [
        "Content-Security-Policy",
        "Content-Security-Policy-Report-Only",
      ]) {
        const policy = headers.get(name);
        if (policy === null) continue;
        expect(policy).toContain("report-uri /api/csp-report");
        expect(policy).toContain("report-to csp-endpoint");
      }
    }
  });

  it("HSTS max-age는 설정값을 그대로 쓰고 0도 허용한다", async () => {
    expect(
      (await headersFor({ CSP_MODE: "enforce", HSTS_MAX_AGE: 0 })).get(
        "Strict-Transport-Security",
      ),
    ).toBe("max-age=0");
  });
});
