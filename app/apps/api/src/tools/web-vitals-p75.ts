// E3 operations tool: p75 of the field metrics from the API's own `metrics` log lines.
//
//   node --import tsx/esm src/tools/web-vitals-p75.ts [--from-start] [--series] < api.log
//
// INPUT: the `metrics` lines of ONE process lifetime (one `run`), in time order, from a log
// source you trust and have already split per instance and per restart. A second run id in the
// input refuses it. The `run` id is text in a log, not proof of where the line came from.
// Details, and what is not detectable, are in lib/histogramWindow.ts and docs/web-vitals.md.
//
// The input is read as a byte stream with a hard limit per line (lib/boundedLines.ts): a line
// longer than 1 MiB is dropped while it is read (never buffered) and counted. Memory depends on
// the number of metric series, not on the length of the log.
//
// By default the first snapshot is the baseline and only what came after counts; `--from-start`
// counts it too (the log begins at process start). `--series` reports every series
// (`name{label=value}`) instead of every metric name.
//
// OUTPUT: a `#` summary line with what was processed and skipped, a `# complete=...` line, then
// one line per metric: samples, the range of p75, an interpolated estimate and the Core Web
// Vitals rating, or `excluded=<reason>` for a group whose differences are not a measurement.
// EXIT STATUS: 0 complete; 3 a result was produced but it is INCOMPLETE (lines were lost:
// oversized, unparsable, legacy, malformed, or missing from the seq sequence, or a group was
// excluded); 2 the input was refused (second run, too many series) or holds no usable snapshot.
import { BoundedLines } from "../lib/boundedLines.js";
import { p75, rate } from "../lib/histogramQuantile.js";
import { HistogramWindow, WindowError } from "../lib/histogramWindow.js";
import {
  requiredVitalBounds,
  vitalThresholds,
} from "../lib/vitalThresholds.js";

const maxLineBytes = 1_048_576;

// The rating thresholds are bucket bounds by definition (lib/vitalThresholds.ts feeds the bucket
// definitions in lib/metrics.ts). A group without them, for instance from a log of another
// version, is excluded before anything is printed instead of being rated.
const aggregator = new HistogramWindow({
  fromStart: process.argv.includes("--from-start"),
  bySeries: process.argv.includes("--series"),
  requiredBounds: requiredVitalBounds,
});

const lines = new BoundedLines(maxLineBytes, {
  line(text) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      aggregator.noteSkipped("unparsable");
      return;
    }
    aggregator.feed(parsed);
  },
  oversized: () => aggregator.noteSkipped("oversized"),
  bad: () => aggregator.noteSkipped("unparsable"),
});

try {
  for await (const chunk of process.stdin) lines.push(chunk as Uint8Array);
  lines.end();
} catch (error) {
  if (!(error instanceof WindowError)) throw error;
  console.error(`error: ${error.code}: ${error.message}`);
  process.exit(2);
}

const { summary, groups, complete, reasons } = aggregator.result();
const { skipped } = summary;
console.log(
  `# snapshots=${summary.snapshots} gaps=${summary.gaps} ignored=${summary.ignored} skipped: legacy=${skipped.legacy} malformed=${skipped.malformed} oversized=${skipped.oversized} unparsable=${skipped.unparsable} duplicate=${skipped.duplicate} out_of_order=${skipped.out_of_order}`,
);
console.log(
  `# complete=${complete}${complete ? "" : ` incomplete=${reasons.join(",")}`}`,
);
if (summary.snapshots === 0) {
  console.error("error: no usable metrics snapshot in the input");
  process.exit(2);
}
const marker = complete ? "" : "\tincomplete";
for (const { name, histogram, excluded } of groups) {
  if (excluded) {
    console.log(`${name}\texcluded=${excluded}`);
    continue;
  }
  const result = p75(histogram);
  if (!result) {
    console.log(`${name}\tsamples=0${marker}`);
    continue;
  }
  const limit = vitalThresholds[name.split("{", 1)[0]!];
  const rating = limit ? rate(histogram, limit) : "n/a";
  const range = Number.isFinite(result.upper)
    ? `(${result.lower}, ${result.upper}]`
    : `> ${result.lower}`;
  const estimate =
    result.estimate === undefined ? "n/a" : result.estimate.toFixed(3);
  console.log(
    `${name}\tsamples=${result.count}\tp75 in ${range}\testimate=${estimate}\trating=${rating}${marker}`,
  );
}
process.exitCode = complete ? 0 : 3;
