import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Plugin } from "vite";

// D4: security headers for the static web document.
//
// Build: the entry `<script type="module" src>` is replaced by a tiny inline loader, and the
// SHA-256 of that loader and of the inline theme script go into a hash based strict CSP
// (`'strict-dynamic'` carries the trust on to the entry module and the chunks it imports).
// The result is written to `dist/_headers` (Netlify/Cloudflare Pages format) and
// `dist/security-headers.json` (framework-neutral copy that `vite preview` also serves).
// `vite dev` is left alone: HMR needs inline scripts and eval-like helpers that this policy forbids.

export type CspMode = "report-only" | "enforce";

export type SecurityHeaderOptions = {
  cspMode: CspMode;
  hstsMaxAge: number;
  // Absolute API origin, or empty when the API is reached through the page's own origin.
  apiOrigin: string;
  // Origins allowed to frame the `/embed/*` responses. Empty: nothing may frame them.
  embedFrameAncestors: readonly string[];
};

export type HeaderRule = { source: string; headers: Record<string, string> };

export type HeaderConfig = { cspMode: CspMode; rules: HeaderRule[] };

export const mainSource = "/*";
// Reserved response rule for the embeddable widget (PR #2 research). The main app policy is
// never relaxed for it; customer origins go to `embedFrameAncestors` when the embed ships.
export const embedSource = "/embed/*";

const cspHeader = "Content-Security-Policy";
const cspReportOnlyHeader = "Content-Security-Policy-Report-Only";

// Browsers normalize CRLF and lone CR to LF while parsing HTML, and the CSP hash covers the
// parsed text. A Windows checkout of index.html (CRLF) would otherwise never match.
export function sha256Source(content: string): string {
  const parsed = content.replace(/\r\n?/g, "\n");
  return `'sha256-${createHash("sha256").update(parsed, "utf8").digest("base64")}'`;
}

function toOrigin(value: string, what: string): string {
  const origin = new URL(value).origin;
  if (origin === "null" || origin !== value.replace(/\/+$/, ""))
    throw new Error(`${what} must be an origin without a path: ${value}`);
  return origin;
}

// Same origin: `'self'` already covers ws/wss to the same host (CSP3), so no host-less `ws:`/`wss:`
// that would let injected code open a socket anywhere. Safari releases before 15.4 and other
// browsers that predate that rule do not match ws(s) against `'self'`; for them set VITE_API_ORIGIN.
function connectSources(apiOrigin: string): string[] {
  if (!apiOrigin) return ["'self'"];
  const origin = toOrigin(apiOrigin, "VITE_API_ORIGIN");
  const socket = origin.replace(/^http/, "ws");
  return [origin, socket];
}

// Violation reports go to the API (apps/api/src/lib/securityHeaders.ts `cspReportPath`).
const reportPath = "/api/csp-report";
const reportGroup = "csp-endpoint";
function reportUrl(apiOrigin: string): string {
  return apiOrigin
    ? `${toOrigin(apiOrigin, "VITE_API_ORIGIN")}${reportPath}`
    : reportPath;
}

function frameAncestorsFor(origins: readonly string[]): string[] {
  return origins.length === 0
    ? ["'none'"]
    : origins.map((origin) => toOrigin(origin, "embed frame ancestor"));
}

// The inline scripts allowed by hash. `'unsafe-inline' https:` only matters to browsers without
// hash/`'strict-dynamic'` support; modern browsers ignore both when a hash or strict-dynamic is present.
function scriptSources(hashes: readonly string[]): string[] {
  return [...hashes, "'strict-dynamic'", "'unsafe-inline'", "https:"];
}

// `document` is the policy without `frame-ancestors`, `frameAncestors` the enforced-only part
// and `enforced` both together. Every variant names the report endpoint, so violations of the
// Report-Only policy and blocked framing end up in the same log.
export function buildWebPolicy(options: {
  scriptHashes: readonly string[];
  apiOrigin: string;
  frameAncestors: readonly string[];
}): { document: string; frameAncestors: string; enforced: string } {
  const frameAncestors = `frame-ancestors ${frameAncestorsFor(options.frameAncestors).join(" ")}`;
  const directives = [
    "default-src 'none'",
    `script-src ${scriptSources(options.scriptHashes).join(" ")}`,
    // The app CSS is an external file; React and the theme script only set styles through the
    // CSSOM (`element.style.x = ...`), which style-src does not govern. No inline <style> or style="".
    "style-src 'self'",
    "img-src 'self'",
    `connect-src ${connectSources(options.apiOrigin).join(" ")}`,
    "form-action 'self'",
    "object-src 'none'",
    "base-uri 'none'",
  ];
  const reporting = [
    `report-uri ${reportUrl(options.apiOrigin)}`,
    `report-to ${reportGroup}`,
  ];
  return {
    document: [...directives, ...reporting].join("; "),
    frameAncestors: [frameAncestors, ...reporting].join("; "),
    enforced: [...directives, frameAncestors, ...reporting].join("; "),
  };
}

function rule(
  source: string,
  options: SecurityHeaderOptions,
  scriptHashes: readonly string[],
  frameAncestors: readonly string[],
): HeaderRule {
  const policy = buildWebPolicy({
    scriptHashes,
    apiOrigin: options.apiOrigin,
    frameAncestors,
  });
  // Browsers ignore `frame-ancestors` in Report-Only, so clickjacking protection is enforced
  // from day one; the rest of the policy follows CSP_MODE.
  const csp: Record<string, string> =
    options.cspMode === "enforce"
      ? { [cspHeader]: policy.enforced }
      : {
          [cspHeader]: policy.frameAncestors,
          [cspReportOnlyHeader]: policy.document,
        };
  return {
    source,
    headers: {
      ...csp,
      "Reporting-Endpoints": `${reportGroup}="${reportUrl(options.apiOrigin)}"`,
      "Strict-Transport-Security": `max-age=${options.hstsMaxAge}`,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "Cross-Origin-Opener-Policy": "same-origin",
    },
  };
}

export function buildHeaderConfig(
  options: SecurityHeaderOptions,
  scriptHashes: readonly string[],
): HeaderConfig {
  return {
    cspMode: options.cspMode,
    rules: [
      // The main app can never be framed, whatever the embed rule below allows.
      rule(mainSource, options, scriptHashes, []),
      rule(embedSource, options, scriptHashes, options.embedFrameAncestors),
    ],
  };
}

// Most specific rule wins, rules are never merged (hosts that merge `_headers` rules would
// concatenate the two CSPs, which is only safe while the embed list is empty).
export function matchRule(
  rules: readonly HeaderRule[],
  pathname: string,
): HeaderRule | undefined {
  let best: HeaderRule | undefined;
  for (const candidate of rules) {
    const prefix = candidate.source.slice(0, -1); // "/embed/*" -> "/embed/"
    const hit =
      pathname.startsWith(prefix) || pathname === prefix.replace(/\/$/, "");
    if (hit && (!best || candidate.source.length > best.source.length))
      best = candidate;
  }
  return best;
}

export function renderHeadersFile(config: HeaderConfig): string {
  return `${config.rules
    .map(
      (entry) =>
        `${entry.source}\n${Object.entries(entry.headers)
          .map(([name, value]) => `  ${name}: ${value}`)
          .join("\n")}`,
    )
    .join("\n\n")}\n`;
}

const entryScript =
  /<script\b[^>]*\btype="module"[^>]*\bsrc="([^"]+)"[^>]*><\/script>/g;
const inlineScript = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g;

export function hardenHtml(html: string): {
  html: string;
  scriptHashes: string[];
} {
  const entries = [...html.matchAll(entryScript)];
  if (entries.length !== 1)
    throw new Error(
      `Expected exactly one module entry script in index.html, found ${entries.length}`,
    );
  if (!html.includes("</body>"))
    throw new Error("index.html needs a </body> to place the entry loader");
  // The loader goes last in <body>. A module script created from <head> is async and can run
  // before the parser has reached <div id="root">; here the root is always parsed already.
  const loader = `(()=>{const s=document.createElement("script");s.type="module";s.src=${JSON.stringify(entries[0][1])};document.head.append(s)})()`;
  const result = html
    .replace(entryScript, "")
    .replace("</body>", () => `<script>${loader}</script>\n</body>`);
  const scriptHashes = [...result.matchAll(inlineScript)]
    .filter((match) => !/\bsrc=/.test(match[0].slice(0, match[0].indexOf(">"))))
    .map((match) => sha256Source(match[1]));
  return { html: result, scriptHashes: [...new Set(scriptHashes)] };
}

function readOptions(
  env: NodeJS.ProcessEnv,
  apiOrigin: string,
  embedFrameAncestors: readonly string[],
): SecurityHeaderOptions {
  const cspMode = env.CSP_MODE || "report-only";
  if (cspMode !== "report-only" && cspMode !== "enforce")
    throw new Error(`CSP_MODE must be report-only or enforce, got: ${cspMode}`);
  const hstsMaxAge = Number(env.HSTS_MAX_AGE ?? 31_536_000);
  if (!Number.isInteger(hstsMaxAge) || hstsMaxAge < 0)
    throw new Error(
      `HSTS_MAX_AGE must be a non-negative integer, got: ${env.HSTS_MAX_AGE}`,
    );
  return { cspMode, hstsMaxAge, apiOrigin, embedFrameAncestors };
}

const configFile = "security-headers.json";

export function securityHeadersPlugin(
  settings: { embedFrameAncestors?: readonly string[] } = {},
): Plugin {
  let outDir = "";
  let building = false;
  let options: SecurityHeaderOptions | undefined;
  const scriptHashes = new Set<string>();

  return {
    name: "moa-security-headers",
    configResolved(config) {
      building = config.command === "build";
      outDir = resolve(config.root, config.build.outDir);
      if (building)
        options = readOptions(
          process.env,
          String(config.env.VITE_API_ORIGIN ?? ""),
          settings.embedFrameAncestors ?? [],
        );
    },
    transformIndexHtml: {
      order: "post",
      handler(html) {
        if (!building) return html;
        const hardened = hardenHtml(html);
        for (const hash of hardened.scriptHashes) scriptHashes.add(hash);
        return hardened.html;
      },
    },
    writeBundle() {
      if (!options) return;
      const config = buildHeaderConfig(options, [...scriptHashes]);
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, "_headers"), renderHeadersFile(config));
      writeFileSync(
        join(outDir, configFile),
        `${JSON.stringify(config, null, 2)}\n`,
      );
    },
    configurePreviewServer(server) {
      // Re-read on every request so a rebuild never leaves stale hashes next to a new index.html;
      // the first read fails fast when `vite build` has not run.
      const load = () =>
        JSON.parse(
          readFileSync(join(outDir, configFile), "utf8"),
        ) as HeaderConfig;
      load();
      // Proxied API responses carry their own headers (see apps/api securityHeaders.ts).
      const proxied = Object.keys(server.config.preview.proxy ?? {});
      server.middlewares.use((request, response, next) => {
        const pathname = new URL(request.url ?? "/", "http://preview").pathname;
        if (!proxied.some((prefix) => pathname.startsWith(prefix))) {
          const matched = matchRule(load().rules, pathname);
          for (const [name, value] of Object.entries(matched?.headers ?? {}))
            response.setHeader(name, value);
        }
        next();
      });
    },
  };
}
