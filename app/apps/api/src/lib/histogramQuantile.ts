import type { HistogramSnapshot } from "./metrics.js";

// E3: reading the 75th percentile (p75) out of the cumulative histograms that the `metrics` log
// line carries (`le` buckets plus "+Inf" = count). Pure functions so that the operations recipe
// in docs/web-vitals.md and its approximation limits are covered by tests.
//
// What the buckets can and cannot tell:
// - Exact: whether p75 is within a bucket bound T, i.e. at least 75 % of the samples are <= T.
//   The "good" and "poor" thresholds of Core Web Vitals are bucket bounds, so the rating of
//   a window is exact (apart from the client's rounding of the value, see the docs).
// - Bounded: the p75 value lies in (lower, upper], the bucket that contains the nearest-rank
//   sample. The width of that bucket is the largest possible error of any p75 number.
// - Unknown: a p75 in the "+Inf" bucket only has a lower bound.

export type Cumulative = Pick<HistogramSnapshot, "count" | "buckets">;
export type Rating = "good" | "needs-improvement" | "poor" | "insufficient";
export type P75 = {
  count: number;
  // The p75 sample is greater than `lower` and at most `upper` (Infinity for the "+Inf" bucket).
  lower: number;
  upper: number;
  // Linear interpolation inside (lower, upper]; undefined when `upper` is infinite.
  estimate: number | undefined;
};

const quantile = 0.75;

function bounds(histogram: Cumulative): [number, number][] {
  return Object.entries(histogram.buckets)
    .filter(([bound]) => bound !== "+Inf")
    .map(([bound, cumulative]): [number, number] => [Number(bound), cumulative])
    .sort((a, b) => a[0] - b[0]);
}

export function sameBounds(a: Cumulative, b: Cumulative): boolean {
  const keys = Object.keys(a.buckets);
  return (
    keys.length === Object.keys(b.buckets).length &&
    keys.every((key) => Object.hasOwn(b.buckets, key))
  );
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

// A well-formed cumulative histogram: safe non-negative integer counts, a "+Inf" bucket equal
// to `count`, finite non-negative bounds, and counts that never decrease as the bound grows.
// A snapshot AND every difference of two snapshots must satisfy it: per-bucket counters that
// each only grow can still give a difference that is no distribution (see `subtractHistogram`).
export function isCumulative(histogram: Cumulative): boolean {
  if (
    !isCount(histogram.count) ||
    histogram.buckets["+Inf"] !== histogram.count
  )
    return false;
  const bounded: [number, number][] = [];
  for (const [bound, cumulative] of Object.entries(histogram.buckets)) {
    if (!isCount(cumulative)) return false;
    if (bound === "+Inf") continue;
    const number = Number(bound);
    if (!Number.isFinite(number) || number < 0) return false;
    bounded.push([number, cumulative]);
  }
  bounded.sort((a, b) => a[0] - b[0]);
  let last = 0;
  for (const [, cumulative] of bounded) {
    if (cumulative < last) return false;
    last = cumulative;
  }
  return last <= histogram.count;
}

export type DeltaFailure =
  "schema_changed" | "counter_decrease" | "invalid_delta";

// Samples recorded between two snapshots of the same stream (`later` minus `earlier`), or why
// the pair is not a measurement. Checked in this order:
// - both are well-formed cumulative histograms, with the same set of bucket bounds, else
//   `schema_changed` (the pair cannot be compared);
// - the count and every bucket only grow, else `counter_decrease`;
// - the difference is itself a well-formed cumulative histogram (its buckets do not decrease
//   as the bound grows and its "+Inf" equals its count), else `invalid_delta`. Example:
//   le=100 going 0 -> 10 while "+Inf" stays 100 -> 100 grows every counter and still claims
//   10 new samples <= 100 out of 0 new samples.
// Whether two snapshots belong to the same process is NOT decided here (nor can it be from the
// numbers); that is the caller's input contract, see histogramWindow.ts.
export function subtractHistogram(
  later: Cumulative,
  earlier: Cumulative,
): { delta: Cumulative } | { failure: DeltaFailure } {
  if (
    !isCumulative(later) ||
    !isCumulative(earlier) ||
    !sameBounds(later, earlier)
  )
    return { failure: "schema_changed" };
  const buckets: Record<string, number> = {};
  for (const [bound, cumulative] of Object.entries(later.buckets)) {
    const delta = cumulative - earlier.buckets[bound]!;
    if (delta < 0) return { failure: "counter_decrease" };
    buckets[bound] = delta;
  }
  const delta = { count: later.count - earlier.count, buckets };
  return isCumulative(delta) ? { delta } : { failure: "invalid_delta" };
}

// Adds `delta` into `total` in place. Both must have the same bucket bounds.
export function addHistogram(total: Cumulative, delta: Cumulative): void {
  total.count += delta.count;
  for (const [bound, cumulative] of Object.entries(delta.buckets))
    total.buckets[bound] = (total.buckets[bound] ?? 0) + cumulative;
}

export function emptyLike(shape: Cumulative): Cumulative {
  return {
    count: 0,
    buckets: Object.fromEntries(
      Object.keys(shape.buckets).map((key) => [key, 0]),
    ),
  };
}

// Samples at or below `bound`. `bound` must be one of the bucket bounds: for any other number
// the answer would be a guess, so it is undefined.
export function countWithin(
  histogram: Cumulative,
  bound: number,
): number | undefined {
  return histogram.buckets[String(bound)];
}

export function p75(histogram: Cumulative): P75 | undefined {
  if (histogram.count <= 0) return undefined;
  // Nearest rank: the p75 sample is the ceil(0.75 * count)-th smallest.
  const rank = Math.ceil(histogram.count * quantile);
  let lower = 0;
  let before = 0;
  for (const [bound, cumulative] of bounds(histogram)) {
    if (cumulative >= rank) {
      const inBucket = cumulative - before;
      return {
        count: histogram.count,
        lower,
        upper: bound,
        estimate: lower + ((bound - lower) * (rank - before)) / inBucket,
      };
    }
    lower = bound;
    before = cumulative;
  }
  return {
    count: histogram.count,
    lower,
    upper: Infinity,
    estimate: undefined,
  };
}

// "good" when p75 <= good, "poor" when p75 > poor. Both thresholds must be bucket bounds.
// Fewer than `minSamples` samples give no verdict: a p75 of a handful of page loads is noise.
export function rate(
  histogram: Cumulative,
  thresholds: { good: number; poor: number },
  minSamples = 100,
): Rating {
  if (histogram.count < minSamples) return "insufficient";
  const rank = Math.ceil(histogram.count * quantile);
  const withinGood = countWithin(histogram, thresholds.good);
  const withinPoor = countWithin(histogram, thresholds.poor);
  if (withinGood === undefined || withinPoor === undefined)
    throw new Error("thresholds must be bucket bounds of the histogram");
  if (withinGood >= rank) return "good";
  return withinPoor >= rank ? "needs-improvement" : "poor";
}
