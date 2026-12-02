import { describe, expect, it } from "vitest";
import { extractViolations } from "./cspReport.js";

describe("extractViolations", () => {
  it("application/csp-report(report-uri) 본문에서 필요한 필드만 뽑는다", () => {
    expect(
      extractViolations({
        "csp-report": {
          "document-uri": "https://moa.example/rooms/1?token=secret#x",
          "violated-directive": "script-src-elem",
          "effective-directive": "script-src-elem",
          "blocked-uri": "https://evil.example/a.js?x=1",
          disposition: "report",
          "script-sample": "alert(1)",
          referrer: "https://other.example/",
        },
      }),
    ).toEqual([
      {
        directive: "script-src-elem",
        blockedUri: "https://evil.example/a.js",
        documentUri: "https://moa.example/rooms/1",
        disposition: "report",
      },
    ]);
  });

  it("application/reports+json(report-to) 배열에서 csp-violation만 뽑는다", () => {
    expect(
      extractViolations([
        {
          type: "csp-violation",
          url: "https://moa.example/",
          body: {
            documentURL: "https://moa.example/login",
            effectiveDirective: "connect-src",
            blockedURL: "inline",
            disposition: "enforce",
            sample: "x",
          },
        },
        { type: "deprecation", body: { id: "x" } },
        { type: "csp-violation" },
      ]),
    ).toEqual([
      {
        directive: "connect-src",
        blockedUri: "inline",
        documentUri: "https://moa.example/login",
        disposition: "enforce",
      },
    ]);
  });

  it("임의 입력은 길이를 제한하고 제어 문자와 알 수 없는 disposition을 버린다", () => {
    const [violation] = extractViolations({
      "csp-report": {
        "effective-directive": `img-src\n{"forged":true}${"d".repeat(500)}`,
        "blocked-uri": `https://a.example/${"p".repeat(500)}`,
        "document-uri": 42,
        disposition: "whatever",
      },
    });
    expect(violation?.directive).toHaveLength(64);
    expect(violation?.directive).not.toMatch(/[\n\r]/);
    expect(violation?.blockedUri).toHaveLength(200);
    expect(violation?.documentUri).toBeUndefined();
    expect(violation?.disposition).toBeUndefined();
  });

  it("배열 한 번에 최대 10건만 읽고, 알아볼 수 없는 본문은 빈 목록이다", () => {
    const many = Array.from({ length: 25 }, () => ({
      type: "csp-violation",
      body: { effectiveDirective: "img-src" },
    }));
    expect(extractViolations(many)).toHaveLength(10);
    for (const payload of [null, 7, "text", {}, { "csp-report": "x" }, []])
      expect(extractViolations(payload)).toEqual([]);
  });
});
