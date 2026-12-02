import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildHeaderConfig,
  buildWebPolicy,
  type HeaderConfig,
  embedSource,
  hardenHtml,
  mainSource,
  matchRule,
  renderHeadersFile,
  sha256Source,
  type SecurityHeaderOptions,
} from "./vite-plugin-csp";

const themeScript = `\n      (() => {\n        document.documentElement.dataset.theme = "x";\n      })();\n    `;
const builtHtml = `<!doctype html><html><head><script>${themeScript}</script>
<script type="module" crossorigin src="/assets/index-abc123.js"></script>
<link rel="modulepreload" crossorigin href="/assets/vendor.js">
<link rel="stylesheet" crossorigin href="/assets/index.css"></head><body><div id="root"></div></body></html>`;

const options: SecurityHeaderOptions = {
  cspMode: "report-only",
  hstsMaxAge: 31_536_000,
  apiOrigin: "",
  embedFrameAncestors: [],
};

function directive(policy: string, name: string): string {
  const found = policy
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name} `));
  return found ?? "";
}

describe("hardenHtml", () => {
  it("엔트리 module 스크립트를 없애고 src는 </body> 직전 인라인 로더 안에만 남긴다", () => {
    const { html } = hardenHtml(builtHtml);
    expect(html).not.toMatch(/<script[^>]*src=/);
    expect(html).toContain('s.src="/assets/index-abc123.js"');
    expect(html).toContain('<link rel="modulepreload"');
    // Inserted last in <body>: parsed after <div id="root">, so the app never starts before it.
    expect(html.indexOf('<div id="root">')).toBeLessThan(
      html.indexOf('s.src="/assets/index-abc123.js"'),
    );
    expect(html).toMatch(/<script>[^<]*<\/script>\s*<\/body>/);
  });

  it("해시는 실제 인라인 스크립트 내용의 SHA-256과 일치한다", () => {
    const { html, scriptHashes } = hardenHtml(builtHtml);
    const contents = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
      (match) => match[1],
    );
    expect(contents).toHaveLength(2);
    expect(contents[0]).toBe(themeScript);
    expect(scriptHashes).toEqual(
      contents.map(
        (content) =>
          `'sha256-${createHash("sha256").update(content).digest("base64")}'`,
      ),
    );
    expect(scriptHashes[0]).toBe(sha256Source(themeScript));
  });

  it("CRLF 줄바꿈 파일도 브라우저가 보는 LF 기준 해시를 만든다", () => {
    const lf = hardenHtml(builtHtml).scriptHashes;
    const crlf = hardenHtml(builtHtml.replaceAll("\n", "\r\n")).scriptHashes;
    expect(crlf).toEqual(lf);
    // LF digest of the theme script, computed independently of sha256Source.
    expect(lf[0]).toBe(
      `'sha256-${createHash("sha256").update(themeScript).digest("base64")}'`,
    );
  });

  it("엔트리 스크립트가 없거나 여러 개면 빌드를 실패시킨다", () => {
    expect(() => hardenHtml("<html></html>")).toThrow(/exactly one/);
    expect(() => hardenHtml(builtHtml + builtHtml)).toThrow(/exactly one/);
  });
});

describe("buildWebPolicy", () => {
  const hashes = ["'sha256-A'", "'sha256-B'"];

  it("필수 지시어를 모두 담는다", () => {
    const { document } = buildWebPolicy({
      scriptHashes: hashes,
      apiOrigin: "",
      frameAncestors: [],
    });
    expect(directive(document, "script-src")).toBe(
      "script-src 'sha256-A' 'sha256-B' 'strict-dynamic' 'unsafe-inline' https:",
    );
    expect(document).toContain("default-src 'none'");
    expect(document).toContain("object-src 'none'");
    expect(document).toContain("base-uri 'none'");
    expect(document).toContain("style-src 'self'");
  });

  it("같은 출처 API면 'self'만(호스트 없는 ws:/wss: 없이), 따로 있으면 그 출처와 소켓만 허용한다", () => {
    const same = buildWebPolicy({
      scriptHashes: hashes,
      apiOrigin: "",
      frameAncestors: [],
    }).document;
    expect(directive(same, "connect-src")).toBe("connect-src 'self'");
    expect(same).not.toMatch(/\bwss?:(\s|;|$)/);
    const separate = buildWebPolicy({
      scriptHashes: hashes,
      apiOrigin: "https://api.example.com/",
      frameAncestors: [],
    }).document;
    expect(directive(separate, "connect-src")).toBe(
      "connect-src https://api.example.com wss://api.example.com",
    );
  });

  it("경로가 있는 API 출처와 잘못된 임베드 출처를 거부한다", () => {
    expect(() =>
      buildWebPolicy({
        scriptHashes: hashes,
        apiOrigin: "https://api.example.com/v1",
        frameAncestors: [],
      }),
    ).toThrow(/origin/);
    expect(() =>
      buildWebPolicy({
        scriptHashes: hashes,
        apiOrigin: "",
        frameAncestors: ["https://a.example; script-src *"],
      }),
    ).toThrow();
  });
});

describe("buildHeaderConfig", () => {
  const find = (config: HeaderConfig, source: string) =>
    config.rules.find((entry) => entry.source === source)!.headers;

  it("report-only: 전체 정책은 Report-Only, frame-ancestors는 강제 헤더", () => {
    const main = find(buildHeaderConfig(options, ["'sha256-A'"]), mainSource);
    expect(main["Content-Security-Policy"]).toMatch(
      /^frame-ancestors 'none'; report-uri /,
    );
    expect(main["Content-Security-Policy-Report-Only"]).toContain(
      "script-src 'sha256-A'",
    );
  });

  it("enforce: 헤더 이름이 Content-Security-Policy 하나로 바뀐다", () => {
    const main = find(
      buildHeaderConfig({ ...options, cspMode: "enforce" }, ["'sha256-A'"]),
      mainSource,
    );
    expect(main["Content-Security-Policy-Report-Only"]).toBeUndefined();
    expect(main["Content-Security-Policy"]).toContain("script-src 'sha256-A'");
    expect(main["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
  });

  it("나머지 보안 헤더와 HSTS max-age", () => {
    const main = find(
      buildHeaderConfig({ ...options, hstsMaxAge: 600 }, []),
      mainSource,
    );
    expect(main["Strict-Transport-Security"]).toBe("max-age=600");
    expect(main["X-Content-Type-Options"]).toBe("nosniff");
    expect(main["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");
    expect(main["Cross-Origin-Opener-Policy"]).toBe("same-origin");
  });

  it("임베드 규칙은 비어 있으면 'none'이고, 허용 출처를 넣어도 메인 앱은 완화되지 않는다", () => {
    const empty = buildHeaderConfig(options, []);
    expect(find(empty, embedSource)["Content-Security-Policy"]).toMatch(
      /^frame-ancestors 'none'(;|$)/,
    );
    const reserved = buildHeaderConfig(
      {
        ...options,
        cspMode: "enforce",
        embedFrameAncestors: ["https://c.example"],
      },
      [],
    );
    expect(find(reserved, embedSource)["Content-Security-Policy"]).toContain(
      "frame-ancestors https://c.example",
    );
    expect(find(reserved, mainSource)["Content-Security-Policy"]).toContain(
      "frame-ancestors 'none'",
    );
    expect(find(reserved, mainSource)["Content-Security-Policy"]).not.toContain(
      "c.example",
    );
  });

  it("모든 정책이 report-uri, report-to를 담고 Reporting-Endpoints 헤더가 같은 경로를 가리킨다", () => {
    for (const cspMode of ["report-only", "enforce"] as const) {
      const main = find(
        buildHeaderConfig({ ...options, cspMode }, ["'sha256-A'"]),
        mainSource,
      );
      expect(main["Reporting-Endpoints"]).toBe(
        'csp-endpoint="/api/csp-report"',
      );
      for (const name of [
        "Content-Security-Policy",
        "Content-Security-Policy-Report-Only",
      ])
        if (main[name]) {
          expect(main[name]).toContain("report-uri /api/csp-report");
          expect(main[name]).toContain("report-to csp-endpoint");
        }
    }
  });

  it("API가 다른 출처면 보고 경로도 그 출처의 절대 URL이다", () => {
    const main = find(
      buildHeaderConfig(
        { ...options, apiOrigin: "https://api.example.com" },
        [],
      ),
      mainSource,
    );
    expect(main["Reporting-Endpoints"]).toBe(
      'csp-endpoint="https://api.example.com/api/csp-report"',
    );
    expect(main["Content-Security-Policy-Report-Only"]).toContain(
      "report-uri https://api.example.com/api/csp-report;",
    );
  });

  it("matchRule은 가장 구체적인 규칙 하나만 고른다", () => {
    const { rules } = buildHeaderConfig(options, []);
    expect(matchRule(rules, "/")?.source).toBe(mainSource);
    expect(matchRule(rules, "/rooms/1")?.source).toBe(mainSource);
    expect(matchRule(rules, "/embed")?.source).toBe(embedSource);
    expect(matchRule(rules, "/embed/widget")?.source).toBe(embedSource);
    expect(matchRule(rules, "/embedded")?.source).toBe(mainSource);
  });

  it("_headers 파일을 규칙 단위로 렌더링한다", () => {
    const text = renderHeadersFile(buildHeaderConfig(options, ["'sha256-A'"]));
    expect(text).toMatch(/^\/\*\n {2}Content-Security-Policy: frame-ancestors/);
    expect(text).toContain("\n\n/embed/*\n");
    expect(text).toContain("  X-Content-Type-Options: nosniff");
  });
});
