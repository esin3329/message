import {
  addHistogram,
  emptyLike,
  sameBounds,
  subtractHistogram,
  type Cumulative,
} from "./histogramQuantile.js";

// E3: the distribution of the samples recorded in a window of `metrics` log lines, computed as a
// stream. Memory is bounded by the number of series (closed label sets, at most `maxSeries`)
// times their buckets: one running total per group and one previous snapshot per series of the
// CURRENT run. It never grows with the number of lines or restarts.
//
// Input contract: ONE stream of ONE API instance, in time order. Every `metrics` line carries
// `run` (random per process start), `runStartedAt` and `seq` (1, 2, 3, ... per run), see
// lib/metrics.ts. Histograms are cumulative within a run, so:
// - a window inside a run is the difference of its snapshots, added up snapshot by snapshot;
// - a new `run` is a restart: everything counted from zero, whatever the numbers look like
//   (a count that is equal to or larger than before is NOT growth). The previous run's samples
//   after its last logged snapshot are lost, at most one reporting interval per restart;
// - the first snapshot of the input is the baseline (`fromStart`: counted from zero instead).
//
// Policy for what does not fit; it is counted and reported, never mixed in:
// - no run/seq (written before this contract existed) or a malformed line: skipped (`legacy`,
//   `malformed`). A whole line is skipped, never half of it;
// - the same seq twice in a run: the repeat is skipped (`duplicate`); a seq below the last one
//   (reverse order): skipped (`out_of_order`). The cumulative values make a missing line
//   harmless: the next snapshot carries what it missed;
// - another run id that does not start after the current one (the same or an earlier
//   `runStartedAt`): two instances are mixed in one stream, or the clock went back. The input is
//   refused (`mixed_runs`): there is no way to tell their counters apart;
// - within a run a count or bucket that went down, or bucket bounds that changed: that GROUP is
//   excluded from the result (`counter_decrease`, `schema_changed`), other groups are kept. The
//   same for bounds that differ between runs (a deploy changed the buckets): the sums would not
//   be comparable;
// - more than `maxSeries` series or groups: the input is refused (`series_limit`).

export type Exclusion = "counter_decrease" | "schema_changed";
export type WindowErrorCode = "mixed_runs" | "series_limit";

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
};

export type WindowSummary = {
  snapshots: number;
  runs: number;
  restarts: number;
  skipped: {
    legacy: number;
    malformed: number;
    duplicate: number;
    out_of_order: number;
  };
};

export type GroupResult = {
  name: string;
  histogram: Cumulative;
  excluded?: Exclusion;
};

export const defaultMaxSeries = 128;
const maxBuckets = 64;
const maxKeyLength = 200;
const maxRunLength = 64;
const watched = /^(web_vitals\.|client\.)/;

type Group = { total: Cumulative; excluded?: Exclusion };
type Series = { key: string; histogram: Cumulative };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

// A cumulative histogram as `metrics` writes it: integer counts, "+Inf" equal to `count`, and
// counts that do not decrease as the bound grows.
function toHistogram(value: unknown): Cumulative | undefined {
  if (!isObject(value) || !isCount(value.count) || !isObject(value.buckets))
    return undefined;
  const entries = Object.entries(value.buckets);
  if (entries.length < 2 || entries.length > maxBuckets) return undefined;
  const buckets: Record<string, number> = {};
  const bounded: [number, number][] = [];
  for (const [bound, cumulative] of entries) {
    if (!isCount(cumulative)) return undefined;
    buckets[bound] = cumulative;
    if (bound === "+Inf") continue;
    const number = Number(bound);
    if (!Number.isFinite(number) || number < 0) return undefined;
    bounded.push([number, cumulative]);
  }
  if (buckets["+Inf"] !== value.count) return undefined;
  bounded.sort((a, b) => a[0] - b[0]);
  let last = 0;
  for (const [, cumulative] of bounded) {
    if (cumulative < last) return undefined;
    last = cumulative;
  }
  return last <= value.count ? { count: value.count, buckets } : undefined;
}

export class HistogramWindow {
  private readonly maxSeries: number;
  private readonly groups = new Map<string, Group>();
  // Previous snapshot of each series of the current run.
  private previous = new Map<string, Cumulative>();
  private run: { id: string; startedAt: number; lastSeq: number } | undefined;
  private readonly counters: WindowSummary = {
    snapshots: 0,
    runs: 0,
    restarts: 0,
    skipped: { legacy: 0, malformed: 0, duplicate: 0, out_of_order: 0 },
  };

  constructor(private readonly options: WindowOptions = {}) {
    this.maxSeries = options.maxSeries ?? defaultMaxSeries;
  }

  private groupOf(key: string): string {
    return this.options.bySeries ? key : key.split("{", 1)[0]!;
  }

  // `entry` is one parsed log line. Lines that are not `metrics` are ignored.
  feed(entry: unknown): void {
    if (!isObject(entry) || entry.event !== "metrics") return;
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
      this.counters.runs = 1;
      return true;
    }
    if (current.id === run) {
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
      current.lastSeq = seq;
      return true;
    }
    // A run that did not start after the current one cannot be its successor.
    if (startedAt <= current.startedAt)
      throw new WindowError(
        "mixed_runs",
        "another run appears that did not start after the current one: instances are mixed in one stream (or the clock went back); split the input per instance",
      );
    this.run = { id: run, startedAt, lastSeq: seq };
    this.previous = new Map();
    this.counters.runs += 1;
    this.counters.restarts += 1;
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
        `more than ${this.maxSeries} series in one run`,
      );
    this.previous.set(key, histogram);
    if (group.excluded || (baselineOnly && !before)) return;
    // A series that is new in this run (or after the baseline) started from zero.
    const delta = subtractHistogram(histogram, before ?? emptyLike(histogram));
    if (!delta) {
      group.excluded =
        before && sameBounds(before, histogram)
          ? "counter_decrease"
          : "schema_changed";
      return;
    }
    if (!sameBounds(group.total, delta)) {
      group.excluded = "schema_changed";
      return;
    }
    addHistogram(group.total, delta);
  }

  result(): { summary: WindowSummary; groups: GroupResult[] } {
    const groups = [...this.groups]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, group]) => ({
        name,
        histogram: group.total,
        ...(group.excluded ? { excluded: group.excluded } : {}),
      }));
    return { summary: structuredClone(this.counters), groups };
  }
}
