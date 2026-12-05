import {
  addHistogram,
  emptyLike,
  isCumulative,
  sameBounds,
  subtractHistogram,
  type Cumulative,
  type DeltaFailure,
} from "./histogramQuantile.js";

// E3: the distribution of the samples recorded in a window of `metrics` log lines, computed as a
// stream. Memory is bounded by the number of series (closed label sets, at most `maxSeries`)
// times their buckets: one running total per group and one previous snapshot per series. It
// never grows with the number of lines.
//
// INPUT CONTRACT: the `metrics` lines of ONE process lifetime ("run"), in time order. The window
// accepts exactly one run: the first line with a valid `run` id fixes it, and a line of any
// other run refuses the whole input (`second_run`). Nothing is merged across runs.
//
// What the contract does and does not give:
// - `run` is a random id the process writes about itself; it is plain text in a log, not an
//   authenticated source. It can separate processes only if the log pipeline that supplies the
//   input is trusted and has already split the log per process lifetime (per instance, and per
//   restart). Telling instances or restarts apart from the numbers is impossible (a restarted
//   counter can equal or exceed the old one), and this window does not try;
// - one run id in the input does NOT prove that the input holds one process: two instances
//   cannot be told apart if the second never writes a different `run`; a refused input is
//   evidence of mixing, an accepted one is not evidence of purity;
// - a window across a restart is computed per run by the operator and not added up here (each
//   restart loses what the old run counted after its last logged snapshot, at most one
//   reporting interval).
//
// A window is the sum of the differences of consecutive snapshots (the first snapshot is the
// baseline; `fromStart` counts it from zero). Every difference must itself be a well-formed
// cumulative histogram (see `subtractHistogram`); otherwise its GROUP is excluded from the
// result, for good. A group of a metric with `requiredBounds` (the rating thresholds) that does
// not have all of them as bucket bounds is excluded too (`missing_threshold`), whatever its
// sample count. Other groups are kept.
//
// Handled input is counted, and any LOSS makes the result incomplete (`complete: false`):
// - lost, each counted in `skipped`: `legacy` (no run/seq), `malformed` (field/histogram of a
//   `metrics` line is wrong; the whole line is dropped), `oversized` and `unparsable` (reported
//   by the reader, see tools/web-vitals-p75.ts; `unparsable` here also covers JSON that is not
//   an object). A dropped line may have been a `metrics` line;
// - `gaps`: snapshots missing from the `seq` sequence between two accepted lines. The totals
//   stay right (values are cumulative) but the window is coarser than it should be;
// - `duplicate` and `out_of_order` lines are dropped and reported, they lose nothing;
// - JSON objects that are not `metrics` lines are ordinary log lines: `ignored`, not a loss.
//
// NOT detectable, so NOT guaranteed: snapshots lost before the first or after the last accepted
// line (a truncated log looks complete), and a whole lifetime that is absent from the input.

export type Exclusion = DeltaFailure | "missing_threshold";
export type WindowErrorCode = "second_run" | "series_limit";

export class WindowError extends Error {
  constructor(
    readonly code: WindowErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export type WindowOptions = {
  // Count the first snapshot from zero instead of taking it as the baseline (the log starts at
  // process start).
  fromStart?: boolean;
  // Groups are series (`name{label=value}`) instead of metric names.
  bySeries?: boolean;
  maxSeries?: number;
  // Bucket bounds a group must have, by metric name (lib/vitalThresholds.ts for the Core Web
  // Vitals). A group of that metric without all of them is excluded as `missing_threshold`.
  requiredBounds?: Readonly<Record<string, readonly number[]>>;
};

export type SkipKind =
  | "legacy"
  | "malformed"
  | "duplicate"
  | "out_of_order"
  | "oversized"
  | "unparsable";

export type WindowSummary = {
  snapshots: number;
  // Snapshots missing from the seq sequence between accepted lines.
  gaps: number;
  // JSON objects that are not `metrics` lines.
  ignored: number;
  skipped: Record<SkipKind, number>;
};

export type GroupResult = {
  name: string;
  histogram: Cumulative;
  excluded?: Exclusion;
};

export type WindowResult = {
  summary: WindowSummary;
  groups: GroupResult[];
  complete: boolean;
  // Why the result is incomplete (empty when complete): skip kinds that lose data, "gaps", and
  // "excluded" for a group that was left out.
  reasons: string[];
};

export const defaultMaxSeries = 128;
const maxBuckets = 64;
const maxKeyLength = 200;
const maxRunLength = 64;
const watched = /^(web_vitals\.|client\.)/;
const lossKinds: readonly SkipKind[] = [
  "legacy",
  "malformed",
  "oversized",
  "unparsable",
];

type Group = { total: Cumulative; excluded?: Exclusion };
type Series = { key: string; histogram: Cumulative };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

// A cumulative histogram as `metrics` writes it, within the structural limits of this reader.
function toHistogram(value: unknown): Cumulative | undefined {
  if (!isObject(value) || !isObject(value.buckets)) return undefined;
  const entries = Object.entries(value.buckets);
  if (entries.length < 2 || entries.length > maxBuckets) return undefined;
  const histogram = {
    count: value.count as number,
    buckets: Object.fromEntries(entries) as Record<string, number>,
  };
  return isCumulative(histogram) ? histogram : undefined;
}

export class HistogramWindow {
  private readonly maxSeries: number;
  private readonly groups = new Map<string, Group>();
  private readonly previous = new Map<string, Cumulative>();
  private run: { id: string; startedAt: number; lastSeq: number } | undefined;
  private readonly counters: WindowSummary = {
    snapshots: 0,
    gaps: 0,
    ignored: 0,
    skipped: {
      legacy: 0,
      malformed: 0,
      duplicate: 0,
      out_of_order: 0,
      oversized: 0,
      unparsable: 0,
    },
  };

  constructor(private readonly options: WindowOptions = {}) {
    this.maxSeries = options.maxSeries ?? defaultMaxSeries;
  }

  private groupOf(key: string): string {
    return this.options.bySeries ? key : key.split("{", 1)[0]!;
  }

  // For the reader: a line it could not hand over as parsed JSON.
  noteSkipped(kind: "oversized" | "unparsable"): void {
    this.counters.skipped[kind] += 1;
  }

  // `entry` is one parsed log line.
  feed(entry: unknown): void {
    if (!isObject(entry)) {
      this.counters.skipped.unparsable += 1;
      return;
    }
    if (entry.event !== "metrics") {
      this.counters.ignored += 1;
      return;
    }
    const { run, runStartedAt, seq } = entry;
    if (run === undefined && runStartedAt === undefined && seq === undefined) {
      this.counters.skipped.legacy += 1;
      return;
    }
    if (
      typeof run !== "string" ||
      run === "" ||
      run.length > maxRunLength ||
      !isCount(runStartedAt) ||
      !isCount(seq) ||
      seq < 1 ||
      !isObject(entry.histograms)
    ) {
      this.counters.skipped.malformed += 1;
      return;
    }
    // The whole line is checked before anything is applied.
    const series: Series[] = [];
    for (const [key, value] of Object.entries(entry.histograms)) {
      if (!watched.test(key)) continue;
      const histogram = toHistogram(value);
      if (!histogram || key.length > maxKeyLength) {
        this.counters.skipped.malformed += 1;
        return;
      }
      series.push({ key, histogram });
    }
    if (series.length > this.maxSeries)
      throw new WindowError(
        "series_limit",
        `a snapshot has ${series.length} series, more than the limit of ${this.maxSeries}`,
      );
    if (!this.enter(run, runStartedAt, seq)) return;
    this.counters.snapshots += 1;
    const baselineOnly =
      this.counters.snapshots === 1 && !this.options.fromStart;
    for (const { key, histogram } of series)
      this.apply(key, histogram, baselineOnly);
  }

  // Makes (run, seq) the position of the stream. False when the line must be skipped.
  private enter(run: string, startedAt: number, seq: number): boolean {
    const current = this.run;
    if (!current) {
      this.run = { id: run, startedAt, lastSeq: seq };
      return true;
    }
    if (current.id !== run)
      throw new WindowError(
        "second_run",
        "the input holds more than one run id: it spans a restart or several instances; give the window one run at a time, split by a trusted source",
      );
    if (startedAt !== current.startedAt) {
      this.counters.skipped.malformed += 1;
      return false;
    }
    if (seq === current.lastSeq) {
      this.counters.skipped.duplicate += 1;
      return false;
    }
    if (seq < current.lastSeq) {
      this.counters.skipped.out_of_order += 1;
      return false;
    }
    this.counters.gaps += seq - current.lastSeq - 1;
    current.lastSeq = seq;
    return true;
  }

  private apply(
    key: string,
    histogram: Cumulative,
    baselineOnly: boolean,
  ): void {
    const name = this.groupOf(key);
    let group = this.groups.get(name);
    if (!group) {
      if (this.groups.size >= this.maxSeries)
        throw new WindowError(
          "series_limit",
          `more than ${this.maxSeries} groups`,
        );
      group = { total: emptyLike(histogram) };
      this.groups.set(name, group);
    }
    const before = this.previous.get(key);
    if (!before && this.previous.size >= this.maxSeries)
      throw new WindowError(
        "series_limit",
        `more than ${this.maxSeries} series`,
      );
    this.previous.set(key, histogram);
    if (group.excluded || (baselineOnly && !before)) return;
    // A series that is new after the baseline started from zero.
    const difference = subtractHistogram(
      histogram,
      before ?? emptyLike(histogram),
    );
    if ("failure" in difference) {
      group.excluded = difference.failure;
      return;
    }
    // Series of one group must share bucket bounds to be added up.
    if (!sameBounds(group.total, difference.delta)) {
      group.excluded = "schema_changed";
      return;
    }
    addHistogram(group.total, difference.delta);
  }

  // A group of a metric with `requiredBounds` that lacks any of them cannot be rated: it is
  // excluded whatever its sample count (a tiny sample included), checked here so that nothing
  // is printed before it. Other kinds of metrics have no required bounds and are not touched.
  private missingBounds(name: string, group: Group): Exclusion | undefined {
    const metric = name.split("{", 1)[0]!;
    const required = Object.hasOwn(this.options.requiredBounds ?? {}, metric)
      ? this.options.requiredBounds![metric]
      : undefined;
    return required?.some(
      (bound) => !Object.hasOwn(group.total.buckets, String(bound)),
    )
      ? "missing_threshold"
      : undefined;
  }

  result(): WindowResult {
    const groups = [...this.groups]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, group]) => {
        const excluded = group.excluded ?? this.missingBounds(name, group);
        return {
          name,
          histogram: group.total,
          ...(excluded ? { excluded } : {}),
        };
      });
    const summary = structuredClone(this.counters);
    const reasons: string[] = lossKinds.filter(
      (kind) => summary.skipped[kind] > 0,
    );
    if (summary.gaps > 0) reasons.push("gaps");
    if (groups.some((group) => group.excluded)) reasons.push("excluded");
    return { summary, groups, complete: reasons.length === 0, reasons };
  }
}
