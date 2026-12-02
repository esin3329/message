// D4: CSP violation reports. Browsers send them either as the legacy `application/csp-report`
// object (`report-uri`) or as an `application/reports+json` array (`report-to`). Only the
// directive, blocked URI, document URI and disposition survive; everything else in a report
// (script samples, referrers, source files) is attacker-influenced and is dropped.

export type CspViolation = {
  directive?: string;
  blockedUri?: string;
  documentUri?: string;
  disposition?: "enforce" | "report";
};

const directiveMax = 64;
const uriMax = 200;
// A batch from the Reporting API is capped so one request cannot write unbounded log lines.
const maxViolationsPerRequest = 10;

// Control characters could forge extra log lines; query and fragment may carry tokens or ids.
function clean(
  value: unknown,
  max: number,
  dropQuery: boolean,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = (dropQuery ? value.split(/[?#]/, 1)[0]! : value)
    .replace(/\p{Cc}/gu, "")
    .slice(0, max);
  return text === "" ? undefined : text;
}

function field(source: object, ...names: string[]): unknown {
  for (const name of names)
    if (name in source) return (source as Record<string, unknown>)[name];
  return undefined;
}

function toViolation(fields: object): CspViolation {
  const disposition = field(fields, "disposition");
  return {
    directive: clean(
      field(
        fields,
        "effectiveDirective",
        "effective-directive",
        "violated-directive",
      ),
      directiveMax,
      false,
    ),
    blockedUri: clean(field(fields, "blockedURL", "blocked-uri"), uriMax, true),
    documentUri: clean(
      field(fields, "documentURL", "document-uri"),
      uriMax,
      true,
    ),
    disposition:
      disposition === "enforce" || disposition === "report"
        ? disposition
        : undefined,
  };
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

export function extractViolations(payload: unknown): CspViolation[] {
  if (Array.isArray(payload))
    return payload
      .filter(
        (entry): entry is { type: string; body: object } =>
          isObject(entry) &&
          field(entry, "type") === "csp-violation" &&
          isObject(field(entry, "body")),
      )
      .slice(0, maxViolationsPerRequest)
      .map((entry) => toViolation(entry.body));
  if (isObject(payload)) {
    const legacy = field(payload, "csp-report");
    if (isObject(legacy)) return [toViolation(legacy)];
  }
  return [];
}

export function logViolation(violation: CspViolation): void {
  console.warn(JSON.stringify({ event: "csp-violation", ...violation }));
}
