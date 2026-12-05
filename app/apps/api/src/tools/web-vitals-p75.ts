// E3 operations tool: p75 of the field metrics from the API's own `metrics` log lines.
//
//   node --import tsx/esm src/tools/web-vitals-p75.ts [--from-start] [--series] < api.log
//
// Input: the JSON log of ONE API instance, in time order. It is read as a stream; memory depends
// on the number of metric series (a few dozen), not on the length of the log or the number of
// restarts. Lines that are not `metrics` are ignored. Each `metrics` line carries `run` (random
// per process start) and `seq`; the rules for restarts, duplicates, reversed or unidentified
// lines and counters that go down are in lib/histogramWindow.ts and docs/web-vitals.md.
//
// By default the first snapshot is the baseline and only what came after counts; `--from-start`
// counts it too (use it when the log begins at process start). `--series` reports every series
// (`name{label=value}`) instead of every metric name.
//
// Output: a `#` summary line, then one line per metric: samples, the range of p75, an
// interpolated estimate and the Core Web Vitals rating.
// Exit status: 0 complete result, 3 some group was excluded (listed in the output), 2 the input
// was refused (mixed instances, too many series) or holds no usable snapshot.
import { createInterface } from "node:readline";
import { p75, rate } from "../lib/histogramQuantile.js";
import { HistogramWindow, WindowError } from "../lib/histogramWindow.js";

// 75th percentile thresholds of Core Web Vitals; both are bucket bounds in metrics.ts.
const thresholds: Record<string, { good: number; poor: number }> = {
  "web_vitals.lcp": { good: 2500, poor: 4000 },
  "web_vitals.inp": { good: 200, poor: 500 },
  "web_vitals.cls": { good: 0.1, poor: 0.25 },
};
const maxLineLength = 1_048_576;

const aggregator = new HistogramWindow({
  fromStart: process.argv.includes("--from-start"),
  bySeries: process.argv.includes("--series"),
});

try {
  for await (const line of createInterface({ input: process.stdin })) {
    if (line.length > maxLineLength) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Not JSON (startup banner, partial line): ignore.
      continue;
    }
    aggregator.feed(parsed);
  }
} catch (error) {
  if (!(error instanceof WindowError)) throw error;
  console.error(`error: ${error.code}: ${error.message}`);
  process.exit(2);
}

const { summary, groups } = aggregator.result();
const { skipped } = summary;
console.log(
  `# snapshots=${summary.snapshots} runs=${summary.runs} restarts=${summary.restarts} skipped: legacy=${skipped.legacy} malformed=${skipped.malformed} duplicate=${skipped.duplicate} out_of_order=${skipped.out_of_order}`,
);
if (summary.snapshots === 0) {
  console.error("error: no usable metrics snapshot in the input");
  process.exit(2);
}
// Each restart loses the samples recorded after the previous run's last snapshot.
const incomplete = summary.restarts > 0 ? "\tincomplete=restart-loss" : "";
let excluded = false;
for (const { name, histogram, excluded: reason } of groups) {
  if (reason) {
    excluded = true;
    console.log(`${name}\texcluded=${reason}`);
    continue;
  }
  const result = p75(histogram);
  if (!result) {
    console.log(`${name}\tsamples=0${incomplete}`);
    continue;
  }
  const limit = thresholds[name.split("{", 1)[0]!];
  const rating = limit ? rate(histogram, limit) : "n/a";
  const range = Number.isFinite(result.upper)
    ? `(${result.lower}, ${result.upper}]`
    : `> ${result.lower}`;
  const estimate =
    result.estimate === undefined ? "n/a" : result.estimate.toFixed(3);
  console.log(
    `${name}\tsamples=${result.count}\tp75 in ${range}\testimate=${estimate}\trating=${rating}${incomplete}`,
  );
}
process.exitCode = excluded ? 3 : 0;
