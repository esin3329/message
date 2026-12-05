import { logger } from "./logger.js";

// D4: CSP violation reports. Browsers send them either as the legacy `application/csp-report`
// object (`report-uri`) or as an `application/reports+json` array (`report-to`). A report is
// written by whoever posts it: the endpoint is unauthenticated and every field is
// attacker-controlled. So no field is ever copied into a log line. Each one is reduced to a
// member of a closed set defined here, and the set is what D4 operations count:
// - `directive`: a known CSP directive name, else "other";
// - `blockedCategory` / `documentCategory`: whose resource it is (app, external, extension,
//   or for blocked resources also inline, eval, data, blob), else "other";
// - `disposition`: enforce or report, else "unknown".
// URLs, hosts, paths, queries, script samples, referrers and source files are dropped.

export type ResourceCategory = "app" | "external" | "extension" | "other";
export type BlockedCategory =
  ResourceCategory | "inline" | "eval" | "data" | "blob";
export type CspViolation = {
  directive: string;
  blockedCategory: BlockedCategory;
  documentCategory: ResourceCategory;
  disposition: "enforce" | "report" | "unknown";
};

const directives: ReadonlySet<string> = new Set([
  "default-src",
  "script-src",
  "script-src-elem",
  "script-src-attr",
  "style-src",
  "style-src-elem",
  "style-src-attr",
  "img-src",
  "font-src",
  "connect-src",
  "media-src",
  "object-src",
  "frame-src",
  "child-src",
  "worker-src",
  "manifest-src",
  "prefetch-src",
  "base-uri",
  "form-action",
  "frame-ancestors",
  "navigate-to",
  "sandbox",
  "trusted-types",
  "require-trusted-types-for",
  "upgrade-insecure-requests",
]);

// A batch from the Reporting API is capped so one request cannot write unbounded log lines.
const maxViolationsPerRequest = 10;
const extensionScheme =
  /^(chrome|moz|safari|safari-web|ms-browser)-extension:/i;

// `violated-directive` may carry the policy text after the name ("script-src 'self'"); only the
// leading name is looked up, and only the looked-up constant is returned.
function directiveOf(value: unknown): string {
  if (typeof value !== "string") return "other";
  const name = value.trim().split(/\s/, 1)[0]!.toLowerCase();
  return directives.has(name) ? name : "other";
}

function originOf(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.origin === "null" ? undefined : url.origin;
  } catch {
    return undefined;
  }
}

// Which side a URL belongs to. Only its scheme and origin are compared with the configured web
// origins; nothing of it is returned.
function resourceCategory(
  value: unknown,
  appOrigins: readonly string[],
): ResourceCategory {
  if (typeof value !== "string") return "other";
  if (extensionScheme.test(value)) return "extension";
  const origin = originOf(value);
  if (origin === undefined) return "other";
  return appOrigins.includes(origin) ? "app" : "external";
}

function blockedCategoryOf(
  value: unknown,
  appOrigins: readonly string[],
): BlockedCategory {
  if (typeof value !== "string") return "other";
  const keyword = value.trim().toLowerCase();
  if (keyword === "inline") return "inline";
  if (keyword === "eval") return "eval";
  if (keyword === "self") return "app";
  if (keyword.startsWith("data:")) return "data";
  if (keyword.startsWith("blob:")) return "blob";
  return resourceCategory(value, appOrigins);
}

function field(source: object, ...names: string[]): unknown {
  for (const name of names)
    if (name in source) return (source as Record<string, unknown>)[name];
  return undefined;
}

function toViolation(
  fields: object,
  appOrigins: readonly string[],
): CspViolation {
  const disposition = field(fields, "disposition");
  return {
    directive: directiveOf(
      field(
        fields,
        "effectiveDirective",
        "effective-directive",
        "violated-directive",
      ),
    ),
    blockedCategory: blockedCategoryOf(
      field(fields, "blockedURL", "blocked-uri"),
      appOrigins,
    ),
    documentCategory: resourceCategory(
      field(fields, "documentURL", "document-uri"),
      appOrigins,
    ),
    disposition:
      disposition === "enforce" || disposition === "report"
        ? disposition
        : "unknown",
  };
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

// `appOrigins` are the exact origins of the web app (CORS_ORIGINS): a URL on one of them is "app".
export function extractViolations(
  payload: unknown,
  appOrigins: readonly string[],
): CspViolation[] {
  if (Array.isArray(payload))
    return payload
      .filter(
        (entry): entry is { type: string; body: object } =>
          isObject(entry) &&
          field(entry, "type") === "csp-violation" &&
          isObject(field(entry, "body")),
      )
      .slice(0, maxViolationsPerRequest)
      .map((entry) => toViolation(entry.body, appOrigins));
  if (isObject(payload)) {
    const legacy = field(payload, "csp-report");
    if (isObject(legacy)) return [toViolation(legacy, appOrigins)];
  }
  return [];
}

export function logViolation(violation: CspViolation): void {
  logger.warn("csp-violation", { ...violation });
}
