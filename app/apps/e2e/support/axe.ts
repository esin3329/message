import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";

// F7/G4: automated accessibility check with axe-core in the real Chromium.
//
// What it covers: the axe rules tagged WCAG 2.0/2.1/2.2 A and AA plus axe's best practices, on the
// DOM and computed styles of the screen as it is rendered right now (including colour contrast of
// the active light or dark theme, names and roles of controls, form labels, landmarks, headings).
//
// What it cannot tell: axe finds only the issues that can be decided from one DOM snapshot, which is
// a minority of the WCAG criteria. It does not know whether the focus order is sensible, whether a
// live region is announced once and read well, whether a transition moved focus somewhere useful,
// whether the text alternatives make sense, whether the page works at 200 % zoom/reflow or with
// forced colours, or whether touch targets are comfortable. Those stay with the keyboard checks in
// these scenarios and with a manual pass with NVDA/VoiceOver. A clean axe run is therefore "no
// automatically detectable violation", not "accessible".
const standards = [
  "wcag2a",
  "wcag2aa",
  "wcag21a",
  "wcag21aa",
  "wcag22aa",
  "best-practice",
];

/**
 * A violation the app has today and this suite does not fix (the E2E package changes no app code).
 * It is matched by rule and element, and it must still occur: when the app is fixed the run fails
 * until the entry is deleted, so the list never goes stale and never hides a different problem.
 */
export type KnownViolation = { rule: string; target: string; reason: string };

export async function expectNoAxeViolations(
  page: Page,
  where: string,
  known: readonly KnownViolation[] = [],
): Promise<void> {
  const { violations } = await new AxeBuilder({ page })
    .withTags(standards)
    .analyze();
  const seen = new Set<KnownViolation>();
  const unexpected: string[] = [];
  for (const violation of violations) {
    const nodes = violation.nodes.filter((node) => {
      const entry = known.find(
        (item) =>
          item.rule === violation.id && node.target.join(" ") === item.target,
      );
      if (entry) seen.add(entry);
      return !entry;
    });
    if (!nodes.length) continue;
    unexpected.push(
      `${violation.id} (${violation.impact ?? "n/a"}): ${violation.help}\n` +
        nodes
          .map(
            (node) =>
              `    ${node.target.join(" ")}\n      ${(node.failureSummary ?? "").replaceAll("\n", "\n      ")}`,
          )
          .join("\n"),
    );
  }
  expect(unexpected, `axe violations on ${where}`).toEqual([]);
  const stale = known.filter((entry) => !seen.has(entry));
  expect(
    stale.map((entry) => `${entry.rule} ${entry.target}`),
    `known axe violations on ${where} that no longer occur: delete them from the test`,
  ).toEqual([]);
}
