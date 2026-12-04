import { logger } from "./logger.js";

// G3: in-process metrics. There is no scrape endpoint on purpose (nothing to expose or protect):
// the numbers leave the process as periodic `metrics` log lines (see startMetricsReporter) that
// a log pipeline can read. State is per process; with several instances, aggregate downstream.
//
// A series is a name plus optional labels. Label values MUST come from a small fixed set (error
// codes, event names, outcomes) and never from user input, ids or free text: every distinct
// label combination is a series that stays in memory.

export type Labels = Record<string, string>;
export type HistogramSnapshot = {
  count: number;
  sumMs: number;
  // Largest value since the previous snapshot.
  maxMs: number;
  // Cumulative counts: how many observations were <= each bound (ms), "+Inf" is the count.
  buckets: Record<string, number>;
};
export type MetricsSnapshot = {
  counters: Record<string, number>;
  gauges: Record<string, number>;
  histograms: Record<string, HistogramSnapshot>;
};

const bucketBoundsMs = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];
// Upper bound on distinct series; further new series are dropped and counted instead of growing
// memory without limit if a caller ever passes an unbounded label.
const maxSeries = 500;

function seriesKey(name: string, labels?: Labels): string {
  if (!labels) return name;
  const parts = Object.keys(labels)
    .sort()
    .map((key) => `${key}=${labels[key]}`);
  return parts.length === 0 ? name : `${name}{${parts.join(",")}}`;
}

type Histogram = {
  count: number;
  sum: number;
  windowMax: number;
  buckets: number[];
};

export class Metrics {
  readonly #counters = new Map<string, number>();
  readonly #gauges = new Map<string, () => number>();
  readonly #histograms = new Map<string, Histogram>();
  #dropped = 0;

  #canAdd(key: string, existing: Map<string, unknown>): boolean {
    if (existing.has(key)) return true;
    const total =
      this.#counters.size + this.#gauges.size + this.#histograms.size;
    if (total < maxSeries) return true;
    this.#dropped += 1;
    return false;
  }

  increment(name: string, labels?: Labels, by = 1): void {
    const key = seriesKey(name, labels);
    if (!this.#canAdd(key, this.#counters)) return;
    this.#counters.set(key, (this.#counters.get(key) ?? 0) + by);
  }

  // Registers a gauge read at snapshot time (for example the current socket count).
  gauge(name: string, read: () => number, labels?: Labels): void {
    const key = seriesKey(name, labels);
    if (!this.#canAdd(key, this.#gauges)) return;
    this.#gauges.set(key, read);
  }

  removeGauge(name: string, labels?: Labels): void {
    this.#gauges.delete(seriesKey(name, labels));
  }

  // Records a duration in milliseconds.
  observe(name: string, valueMs: number, labels?: Labels): void {
    const key = seriesKey(name, labels);
    if (!this.#canAdd(key, this.#histograms)) return;
    let histogram = this.#histograms.get(key);
    if (!histogram) {
      histogram = {
        count: 0,
        sum: 0,
        windowMax: 0,
        buckets: bucketBoundsMs.map(() => 0),
      };
      this.#histograms.set(key, histogram);
    }
    histogram.count += 1;
    histogram.sum += valueMs;
    histogram.windowMax = Math.max(histogram.windowMax, valueMs);
    bucketBoundsMs.forEach((bound, index) => {
      if (valueMs <= bound) histogram.buckets[index] += 1;
    });
  }

  snapshot(): MetricsSnapshot {
    const histograms: Record<string, HistogramSnapshot> = {};
    for (const [key, histogram] of this.#histograms) {
      const buckets: Record<string, number> = {};
      bucketBoundsMs.forEach((bound, index) => {
        buckets[String(bound)] = histogram.buckets[index];
      });
      buckets["+Inf"] = histogram.count;
      histograms[key] = {
        count: histogram.count,
        sumMs: Math.round(histogram.sum * 10) / 10,
        maxMs: Math.round(histogram.windowMax * 10) / 10,
        buckets,
      };
      histogram.windowMax = 0;
    }
    const gauges: Record<string, number> = {};
    for (const [key, read] of this.#gauges) gauges[key] = read();
    const counters = Object.fromEntries(this.#counters);
    if (this.#dropped > 0) counters["metrics.dropped_series"] = this.#dropped;
    return { counters, gauges, histograms };
  }

  reset(): void {
    this.#counters.clear();
    this.#gauges.clear();
    this.#histograms.clear();
    this.#dropped = 0;
  }
}

export const metrics = new Metrics();

// Logs one `metrics` line per interval. Returns the function that stops it. The timer is
// unref'd so it never keeps the process alive, and shutdown clears it explicitly.
export function startMetricsReporter(intervalMs: number): () => void {
  if (intervalMs <= 0) return () => {};
  const timer = setInterval(() => {
    logger.info({ event: "metrics", ...metrics.snapshot() });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
