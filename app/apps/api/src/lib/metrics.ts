import { randomUUID } from "node:crypto";
import { logger } from "./logger.js";
import { vitalThresholds } from "./vitalThresholds.js";

// G3: in-process metrics. There is no scrape endpoint on purpose (nothing to expose or protect):
// the numbers leave the process as periodic `metrics` log lines (see startMetricsReporter) that
// a log pipeline can read. State is per process; with several instances, aggregate downstream.
//
// Every metric must be defined before use, with an explicit unit; a histogram also declares its
// bucket upper bounds in that unit. A name that was never defined, a label the definition does
// not list, or a value that is not a finite number >= 0 is not recorded (it only increments
// `metrics.rejected{reason}`), so a typo or a client-controlled label cannot create series.

export type MetricUnit = "count" | "connections" | "ms" | "score";
export type Labels = Readonly<Record<string, string>>;

type Common = {
  name: string;
  unit: MetricUnit;
  // The only label names this metric accepts.
  labels?: readonly string[];
  // Distinct label combinations kept for this metric (default 100); further ones are rejected.
  maxSeries?: number;
};
export type MetricDefinition =
  | (Common & { type: "counter" | "gauge" })
  // `buckets` are inclusive upper bounds (`le`) in `unit`, strictly ascending. A value equal to
  // a bound counts in that bucket: 200 is in `le=200`, 0.1 is in `le=0.1`.
  | (Common & { type: "histogram"; buckets: readonly number[] });

export type HistogramSnapshot = {
  unit: MetricUnit;
  count: number;
  sum: number;
  // Largest value since the previous snapshot.
  max: number;
  // Cumulative: observations <= each bound; "+Inf" equals count.
  buckets: Record<string, number>;
};
export type MetricsSnapshot = {
  run: string;
  runStartedAt: number;
  seq: number;
  counters: Record<string, number>;
  gauges: Record<string, number>;
  histograms: Record<string, HistogramSnapshot>;
  units: Record<string, MetricUnit>;
  rejected?: Record<string, number>;
};

const defaultMaxSeries = 100;
const maxLabelValueLength = 64;
type RejectReason =
  | "unregistered"
  | "wrong_type"
  | "unknown_label"
  | "invalid_value"
  | "series_limit";

function seriesKey(name: string, labels?: Labels): string {
  if (!labels) return name;
  const parts = Object.keys(labels)
    .sort()
    .map((key) => `${key}=${labels[key]}`);
  return parts.length === 0 ? name : `${name}{${parts.join(",")}}`;
}

const round = (value: number): number => Math.round(value * 1e6) / 1e6;

type Series = {
  count: number;
  sum: number;
  windowMax: number;
  buckets: number[];
};

export class Metrics {
  readonly #definitions = new Map<string, MetricDefinition>();
  readonly #counters = new Map<string, Map<string, number>>();
  readonly #gauges = new Map<string, Map<string, () => number>>();
  readonly #histograms = new Map<string, Map<string, Series>>();
  readonly #rejected = new Map<RejectReason, number>();
  // Epoch of the values held here: `run` is random per process start (it names nothing about
  // a browser, user or host), `runStartedAt` is the start time in ms since the Unix epoch and
  // `seq` counts snapshots from 1 (a reader can see missing, repeated and reversed lines).
  // Histograms are cumulative within one run. `run` is plain text in a log: it labels a
  // process lifetime for a reader that gets its input from a trusted, per-lifetime source; it
  // does not authenticate that source and cannot tell instances apart on its own
  // (docs/web-vitals.md).
  #run = "";
  #runStartedAt = 0;
  #seq = 0;

  constructor() {
    this.#startEpoch();
  }

  #startEpoch(): void {
    this.#run = randomUUID();
    this.#runStartedAt = Date.now();
    this.#seq = 0;
  }

  define(definition: MetricDefinition): void {
    if (this.#definitions.has(definition.name))
      throw new Error(`metric ${definition.name} is already defined`);
    if (definition.type === "histogram") {
      const { buckets } = definition;
      const valid =
        buckets.length > 0 &&
        buckets.every(
          (bound, index) =>
            Number.isFinite(bound) &&
            bound >= 0 &&
            (index === 0 || bound > buckets[index - 1]!),
        );
      if (!valid)
        throw new Error(
          `metric ${definition.name}: buckets must be finite, >= 0 and strictly ascending`,
        );
    }
    this.#definitions.set(definition.name, definition);
  }

  #reject(reason: RejectReason): undefined {
    this.#rejected.set(reason, (this.#rejected.get(reason) ?? 0) + 1);
    return undefined;
  }

  // Resolves the definition and the series key, or counts a rejection and returns undefined.
  #series(
    name: string,
    type: MetricDefinition["type"],
    store: Map<string, Map<string, unknown>>,
    labels?: Labels,
  ):
    | { definition: MetricDefinition; key: string; map: Map<string, unknown> }
    | undefined {
    const definition = this.#definitions.get(name);
    if (!definition) return this.#reject("unregistered");
    if (definition.type !== type) return this.#reject("wrong_type");
    const allowed = definition.labels ?? [];
    for (const [label, value] of Object.entries(labels ?? {})) {
      if (!allowed.includes(label) || value.length > maxLabelValueLength)
        return this.#reject("unknown_label");
    }
    const key = seriesKey(name, labels);
    let map = store.get(name);
    if (!map) {
      map = new Map();
      store.set(name, map);
    }
    if (!map.has(key) && map.size >= (definition.maxSeries ?? defaultMaxSeries))
      return this.#reject("series_limit");
    return { definition, key, map };
  }

  increment(name: string, labels?: Labels, by = 1): void {
    if (!Number.isFinite(by) || by < 0) return this.#reject("invalid_value");
    const found = this.#series(name, "counter", this.#counters, labels);
    if (!found) return;
    const map = found.map as Map<string, number>;
    map.set(found.key, (map.get(found.key) ?? 0) + by);
  }

  // Registers the function a gauge series is read from at snapshot time.
  gauge(name: string, read: () => number, labels?: Labels): void {
    const found = this.#series(name, "gauge", this.#gauges, labels);
    if (found) (found.map as Map<string, () => number>).set(found.key, read);
  }

  observe(name: string, value: number, labels?: Labels): void {
    if (!Number.isFinite(value) || value < 0)
      return this.#reject("invalid_value");
    const found = this.#series(name, "histogram", this.#histograms, labels);
    if (!found || found.definition.type !== "histogram") return;
    const { buckets } = found.definition;
    const map = found.map as Map<string, Series>;
    let series = map.get(found.key);
    if (!series) {
      series = {
        count: 0,
        sum: 0,
        windowMax: 0,
        buckets: buckets.map(() => 0),
      };
      map.set(found.key, series);
    }
    series.count += 1;
    series.sum += value;
    series.windowMax = Math.max(series.windowMax, value);
    buckets.forEach((bound, index) => {
      if (value <= bound) series.buckets[index]! += 1;
    });
  }

  snapshot(): MetricsSnapshot {
    const units: Record<string, MetricUnit> = {};
    for (const [name, definition] of this.#definitions)
      units[name] = definition.unit;
    const counters: Record<string, number> = {};
    for (const map of this.#counters.values())
      for (const [key, value] of map) counters[key] = value;
    const gauges: Record<string, number> = {};
    for (const map of this.#gauges.values())
      for (const [key, read] of map) gauges[key] = read();
    const histograms: Record<string, HistogramSnapshot> = {};
    for (const [name, map] of this.#histograms) {
      const definition = this.#definitions.get(name);
      if (definition?.type !== "histogram") continue;
      for (const [key, series] of map) {
        const buckets: Record<string, number> = {};
        definition.buckets.forEach((bound, index) => {
          buckets[String(bound)] = series.buckets[index]!;
        });
        buckets["+Inf"] = series.count;
        histograms[key] = {
          unit: definition.unit,
          count: series.count,
          sum: round(series.sum),
          max: round(series.windowMax),
          buckets,
        };
        series.windowMax = 0;
      }
    }
    this.#seq += 1;
    return {
      run: this.#run,
      runStartedAt: this.#runStartedAt,
      seq: this.#seq,
      counters,
      gauges,
      histograms,
      units,
      ...(this.#rejected.size > 0
        ? { rejected: Object.fromEntries(this.#rejected) }
        : {}),
    };
  }

  // Clears recorded values and gauge readers; definitions stay (they are code, not state).
  // Cleared values are a new epoch: a fresh run id and sequence, so that a reader never sees the
  // counters of one run go backwards.
  reset(): void {
    this.#counters.clear();
    this.#gauges.clear();
    this.#histograms.clear();
    this.#rejected.clear();
    this.#startEpoch();
  }
}

export const metrics = new Metrics();

// Latency buckets in ms. 200 and 2500 are bounds because they are the Core Web Vitals
// "good" thresholds for INP and LCP, so the same scale reads for server and client numbers.
const latencyBucketsMs = [5, 10, 25, 50, 100, 200, 500, 1000, 2500, 5000];

metrics.define({
  type: "histogram",
  name: "http.request_duration",
  unit: "ms",
  buckets: latencyBucketsMs,
  labels: ["route"],
});
metrics.define({
  type: "histogram",
  name: "socket.event_duration",
  unit: "ms",
  buckets: latencyBucketsMs,
  labels: ["event"],
});
metrics.define({
  type: "counter",
  name: "socket.acks",
  unit: "count",
  labels: ["event", "outcome"],
});
metrics.define({ type: "counter", name: "socket.connects", unit: "count" });
metrics.define({
  type: "counter",
  name: "socket.disconnects",
  unit: "count",
  labels: ["reason"],
});
metrics.define({
  type: "gauge",
  name: "socket.connections",
  unit: "connections",
});
metrics.define({
  type: "counter",
  name: "auth.failures",
  unit: "count",
  labels: ["source", "code"],
});
// A1: refresh requests answered from the grace window (no client identifiers are attached).
metrics.define({ type: "counter", name: "auth.refresh_grace", unit: "count" });

// E3: field Core Web Vitals and app-specific client timings, reported by browsers through
// POST /api/web-vitals (routes/web-vitals.ts) and read back from the same `metrics` log lines.
// Every label value comes from a closed set that the route validates before recording
// (lib/webVitals.ts), so the series count is bounded by the product of those sets:
// page (4) x target (4) at most. Operators sum series with the same metric name for the overall
// distribution (docs/web-vitals.md).
//
// Bounds include the "good" and "poor" thresholds at the 75th percentile (lib/vitalThresholds.ts,
// the single definition the reader tool uses too): LCP 2500 / 4000 ms, INP 200 / 500 ms,
// CLS 0.1 / 0.25 (unitless score). Because a threshold is a bound, "is p75
// within the threshold" is answered exactly from the buckets (`le=threshold` holds at least
// 75 % of the samples); only the p75 value itself is an interpolation inside one bucket.
metrics.define({
  type: "histogram",
  name: "web_vitals.lcp",
  unit: "ms",
  buckets: [
    500,
    1000,
    1500,
    2000,
    vitalThresholds["web_vitals.lcp"]!.good,
    3000,
    vitalThresholds["web_vitals.lcp"]!.poor,
    6000,
  ],
  labels: ["page"],
  maxSeries: 4,
});
metrics.define({
  type: "histogram",
  name: "web_vitals.inp",
  unit: "ms",
  buckets: [
    50,
    100,
    150,
    vitalThresholds["web_vitals.inp"]!.good,
    300,
    vitalThresholds["web_vitals.inp"]!.poor,
    1000,
  ],
  labels: ["page", "target"],
  maxSeries: 16,
});
metrics.define({
  type: "histogram",
  name: "web_vitals.cls",
  unit: "score",
  buckets: [
    0.01,
    0.05,
    vitalThresholds["web_vitals.cls"]!.good,
    0.15,
    vitalThresholds["web_vitals.cls"]!.poor,
    0.5,
    1,
  ],
  labels: ["page"],
  maxSeries: 4,
});
// The three INP phases of the slowest interaction (input delay, processing, presentation),
// attributed to a UI category only; never to a selector.
metrics.define({
  type: "histogram",
  name: "web_vitals.inp_phase",
  unit: "ms",
  buckets: [10, 25, 50, 100, 200, 500, 1000],
  labels: ["phase", "target"],
  maxSeries: 12,
});
// B1/B2 effect on real devices: message:send to ack, and socket reconnect to a caught-up room.
// `timeout` samples carry the ack timeout (10 s), so they sit in the last bucket.
metrics.define({
  type: "histogram",
  name: "client.send_ack_rtt",
  unit: "ms",
  buckets: [25, 50, 100, 200, 500, 1000, 2500, 5000, 10_000],
  labels: ["outcome"],
  maxSeries: 3,
});
metrics.define({
  type: "histogram",
  name: "client.resync_gap_fill",
  unit: "ms",
  buckets: [100, 250, 500, 1000, 2500, 5000, 10_000, 30_000, 60_000],
  labels: ["outcome"],
  maxSeries: 2,
});
// Outcome of every POST /api/web-vitals that reached the handler.
metrics.define({
  type: "counter",
  name: "web_vitals.batches",
  unit: "count",
  labels: ["result"],
  maxSeries: 8,
});

// Logs one `metrics` line per interval. Returns the function that stops it. The timer is
// unref'd so it never keeps the process alive, and shutdown clears it explicitly.
export function startMetricsReporter(intervalMs: number): () => void {
  if (intervalMs <= 0) return () => {};
  const timer = setInterval(() => {
    logger.metrics(metrics.snapshot());
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
