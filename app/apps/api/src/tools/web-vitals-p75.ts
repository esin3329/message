// E3 operations tool: p75 of the field metrics from the API's own `metrics` log lines.
//
//   node --import tsx/esm src/tools/web-vitals-p75.ts [--from-start] [--series] < api.log
//
// Input is the JSON log of ONE process or instance in time order (non-`metrics` lines are
// skipped). The histograms are cumulative since process start, so a window is the difference
// between its snapshots; by default the first snapshot is the baseline and only what came after
// it counts, `--from-start` counts it too (use it when the log begins at process start).
// Output is one line per metric (or per series with `--series`): samples, the p75 range, an
// interpolated estimate and the Core Web Vitals rating. Several instances: run it once per
// instance's log and compare the ratings; their histograms must not be interleaved in one input
// because the lines carry no instance id.
import { createInterface } from "node:readline";
import {
  histogramDelta,
  p75,
  rate,
  sumHistograms,
  type Cumulative,
} from "../lib/histogramQuantile.js";
import type { MetricsSnapshot } from "../lib/metrics.js";

// 75th percentile thresholds of Core Web Vitals; both are bucket bounds in metrics.ts.
const thresholds: Record<string, { good: number; poor: number }> = {
  "web_vitals.lcp": { good: 2500, poor: 4000 },
  "web_vitals.inp": { good: 200, poor: 500 },
  "web_vitals.cls": { good: 0.1, poor: 0.25 },
};

const watched = /^(web_vitals\.|client\.)/;
const fromStart = process.argv.includes("--from-start");
const bySeries = process.argv.includes("--series");

const previous = new Map<string, Cumulative>();
const windows = new Map<string, Cumulative[]>();
let first = true;

function groupOf(key: string): string {
  return bySeries ? key : key.split("{", 1)[0]!;
}

function accept(snapshot: MetricsSnapshot): void {
  for (const [key, histogram] of Object.entries(snapshot.histograms)) {
    if (!watched.test(key)) continue;
    const baseline = previous.get(key);
    const delta =
      baseline === undefined && first && !fromStart
        ? { count: 0, buckets: {} }
        : histogramDelta(baseline, histogram);
    previous.set(key, histogram);
    const list = windows.get(groupOf(key)) ?? [];
    list.push(delta);
    windows.set(groupOf(key), list);
  }
  first = false;
}

for await (const line of createInterface({ input: process.stdin })) {
  try {
    const parsed = JSON.parse(line) as { event?: string } & MetricsSnapshot;
    if (parsed.event === "metrics" && parsed.histograms) accept(parsed);
  } catch {
    // Not JSON (startup banner, partial line): ignore.
  }
}

for (const [group, parts] of [...windows].sort(([a], [b]) =>
  a.localeCompare(b),
)) {
  const total = sumHistograms(parts);
  const result = p75(total);
  if (!result) {
    console.log(`${group}\tsamples=0`);
    continue;
  }
  const limit = thresholds[group.split("{", 1)[0]!];
  const rating = limit ? rate(total, limit) : "n/a";
  const range = Number.isFinite(result.upper)
    ? `(${result.lower}, ${result.upper}]`
    : `> ${result.lower}`;
  const estimate =
    result.estimate === undefined ? "n/a" : result.estimate.toFixed(3);
  console.log(
    `${group}\tsamples=${result.count}\tp75 in ${range}\testimate=${estimate}\trating=${rating}`,
  );
}
