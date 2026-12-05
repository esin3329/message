import { describe, expect, it } from "vitest";
import { extractViolations } from "./cspReport.js";

const appOrigins = ["https://moa.example", "http://localhost:5173"];

describe("extractViolations", () => {
  it("application/csp-report(report-uri) 본문을 허용 목록 분류로만 줄인다", () => {
    expect(
      extractViolations(
        {
          "csp-report": {
            "document-uri": "https://moa.example/rooms/1?token=secret#x",
            "violated-directive": "script-src-elem",
            "effective-directive": "script-src-elem",
            "blocked-uri": "https://evil.example/a.js?x=1",
            disposition: "report",
            "script-sample": "alert(1)",
            referrer: "https://other.example/",
          },
        },
        appOrigins,
      ),
    ).toEqual([
      {
        directive: "script-src-elem",
        blockedCategory: "external",
        documentCategory: "app",
        disposition: "report",
      },
    ]);
  });

  it("application/reports+json(report-to) 배열에서 csp-violation만 뽑는다", () => {
    expect(
      extractViolations(
        [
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
        ],
        appOrigins,
      ),
    ).toEqual([
      {
        directive: "connect-src",
        blockedCategory: "inline",
        documentCategory: "app",
        disposition: "enforce",
      },
    ]);
  });

  it.each([
    ["inline", "inline"],
    ["eval", "eval"],
    ["self", "app"],
    ["data:image/png;base64,AAAA", "data"],
    ["blob:https://moa.example/uuid", "blob"],
    ["https://moa.example/assets/app.js", "app"],
    ["http://localhost:5173/x", "app"],
    ["https://moa.example:8443/x", "external"],
    ["https://evil.example/a.js", "external"],
    ["chrome-extension://abcdef/inject.js", "extension"],
    ["moz-extension://abcdef/inject.js", "extension"],
    ["safari-web-extension://abcdef/x", "extension"],
    ["about", "other"],
    ["wasm-eval", "other"],
    ["not a url", "other"],
    ["", "other"],
  ])("차단된 리소스 %j는 %s로 분류한다", (blocked, category) => {
    const [violation] = extractViolations(
      { "csp-report": { "blocked-uri": blocked } },
      appOrigins,
    );
    expect(violation?.blockedCategory).toBe(category);
  });

  it("문서 URL은 앱/외부/확장/기타로 분류한다", () => {
    const category = (url: unknown) =>
      extractViolations(
        { "csp-report": { "document-uri": url } },
        appOrigins,
      )[0]?.documentCategory;
    expect(category("https://moa.example/rooms?x=1")).toBe("app");
    expect(category("https://elsewhere.example/")).toBe("external");
    expect(category("chrome-extension://abc/page.html")).toBe("extension");
    expect(category(42)).toBe("other");
    expect(category(undefined)).toBe("other");
  });

  it("알려진 directive만 이름 그대로 쓰고 정책 본문이나 임의 문자열은 other다", () => {
    const directive = (value: unknown) =>
      extractViolations(
        { "csp-report": { "violated-directive": value } },
        appOrigins,
      )[0]?.directive;
    expect(directive("script-src 'self' https://x.example")).toBe("script-src");
    expect(directive("IMG-SRC")).toBe("img-src");
    expect(directive("frame-ancestors")).toBe("frame-ancestors");
    expect(directive('script-src-elem\n{"forged":true}')).toBe(
      "script-src-elem",
    );
    expect(directive("made-up-src")).toBe("other");
    expect(directive(7)).toBe("other");
  });

  it("어떤 입력 문자열도 결과에 그대로 나타나지 않는다", () => {
    const secret = "synthetic-secret-b81f";
    const violations = extractViolations(
      {
        "csp-report": {
          "effective-directive": `${secret}\n${"d".repeat(500)}`,
          "blocked-uri": `https://${secret}.example/${secret}?${secret}#${secret}`,
          "document-uri": `https://${secret}.example/${secret}`,
          disposition: secret,
        },
      },
      appOrigins,
    );
    expect(JSON.stringify(violations)).not.toContain(secret);
    expect(violations).toEqual([
      {
        directive: "other",
        blockedCategory: "external",
        documentCategory: "external",
        disposition: "unknown",
      },
    ]);
  });

  it("배열 한 번에 최대 10건만 읽고, 알아볼 수 없는 본문은 빈 목록이다", () => {
    const many = Array.from({ length: 25 }, () => ({
      type: "csp-violation",
      body: { effectiveDirective: "img-src" },
    }));
    expect(extractViolations(many, appOrigins)).toHaveLength(10);
    for (const payload of [null, 7, "text", {}, { "csp-report": "x" }, []])
      expect(extractViolations(payload, appOrigins)).toEqual([]);
  });
});
