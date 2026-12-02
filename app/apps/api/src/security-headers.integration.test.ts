import { afterEach, describe, expect, it, vi } from "vitest";

// env.ts reads process.env when first imported, so each scenario needs a fresh module graph;
// a static import cannot vary CSP_MODE per test.
async function loadApp(settings: Record<string, string> = {}) {
  for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
  vi.resetModules();
  return (await import("./app.js")).default;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("D4: API 보안 응답 헤더", () => {
  it("기본값(report-only)에서 보안 헤더를 모두 내려준다", async () => {
    const app = await loadApp();
    const response = await app.request("/api/health");
    expect(response.status).toBe(200);
    expect(response.headers.get("Strict-Transport-Security")).toBe(
      "max-age=31536000",
    );
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Referrer-Policy")).toBe(
      "strict-origin-when-cross-origin",
    );
    expect(response.headers.get("Cross-Origin-Opener-Policy")).toBe(
      "same-origin",
    );
    expect(response.headers.get("Cross-Origin-Resource-Policy")).toBe(
      "cross-origin",
    );
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
    // report-only keeps frame-ancestors enforced because browsers ignore it in Report-Only.
    expect(response.headers.get("Content-Security-Policy")).toBe(
      "frame-ancestors 'none'; report-uri /api/csp-report; report-to csp-endpoint",
    );
    expect(response.headers.get("Content-Security-Policy-Report-Only")).toBe(
      "default-src 'none'; base-uri 'none'; form-action 'none'; report-uri /api/csp-report; report-to csp-endpoint",
    );
    expect(response.headers.get("Reporting-Endpoints")).toBe(
      'csp-endpoint="/api/csp-report"',
    );
  });

  it("CSP_MODE=enforce이면 하나의 강제 헤더로 전환하고 Report-Only는 없다", async () => {
    const app = await loadApp({ CSP_MODE: "enforce" });
    const response = await app.request("/api/health");
    expect(response.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; report-uri /api/csp-report; report-to csp-endpoint",
    );
    expect(
      response.headers.get("Content-Security-Policy-Report-Only"),
    ).toBeNull();
  });

  it("HSTS_MAX_AGE를 환경 변수로 바꾼다", async () => {
    const app = await loadApp({ HSTS_MAX_AGE: "600" });
    const response = await app.request("/api/health");
    expect(response.headers.get("Strict-Transport-Security")).toBe(
      "max-age=600",
    );
  });

  it("404와 오류 응답에도 헤더가 붙는다", async () => {
    const app = await loadApp();
    const missing = await app.request("/api/nope");
    expect(missing.status).toBe(404);
    expect(missing.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(missing.headers.get("Content-Security-Policy")).toContain(
      "frame-ancestors 'none'",
    );
  });

  it("허용된 Origin의 CORS 응답을 유지한다", async () => {
    const app = await loadApp();
    const response = await app.request("/api/health", {
      headers: { Origin: "http://localhost:5173" },
    });
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(
      "http://localhost:5173",
    );
    expect(response.headers.get("Access-Control-Allow-Credentials")).toBe(
      "true",
    );
  });
});
