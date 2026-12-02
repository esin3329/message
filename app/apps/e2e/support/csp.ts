import type { BrowserContext } from "@playwright/test";

const bridge = "reportCspViolation";

/**
 * Collects every Content-Security-Policy violation in all pages of the context: the DOM
 * `securitypolicyviolation` event (installed before any page script runs, so it survives
 * navigations and reloads) and the console's "Refused to ..." messages. Returns the live list.
 */
export async function collectCspViolations(
  context: BrowserContext,
): Promise<string[]> {
  const violations: string[] = [];
  await context.exposeFunction(bridge, (description: string) => {
    violations.push(description);
  });
  await context.addInitScript((name: string) => {
    document.addEventListener("securitypolicyviolation", (event) => {
      const report: unknown = Reflect.get(window, name);
      if (typeof report === "function")
        report(
          `${event.effectiveDirective} blocked ${event.blockedURI || "inline"} (${event.disposition})`,
        );
    });
  }, bridge);
  context.on("console", (message) => {
    if (/Content Security Policy|Refused to/i.test(message.text()))
      violations.push(`console: ${message.text()}`);
  });
  return violations;
}
