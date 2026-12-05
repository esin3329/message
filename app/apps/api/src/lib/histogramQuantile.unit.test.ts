import { describe, expect, it } from "vitest";
import {
  addHistogram,
  emptyLike,
  isCumulative,
  p75,
  rate,
  subtractHistogram,
  type Cumulative,
} from "./histogramQuantile.js";
import { Metrics, metrics as shared } from "./metrics.js";

// Deterministic pseudo-random numbers (mulberry32) so a failure reproduces.
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function record(buckets: number[], values: number[]): Cumulative {
  const metrics = new Metrics();
  metrics.define({ type: "histogram", name: "h", unit: "ms", buckets });
  for (const value of values) metrics.observe("h", value);
  return metrics.snapshot().histograms.h!;
}

function nearestRankP75(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.75) - 1]!;
}

const lcpBuckets = [500, 1000, 1500, 2000, 2500, 3000, 4000, 6000];

describe("p75 from cumulative buckets", () => {
  it("brackets the true p75 inside one bucket, for many random distributions", () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const next = random(seed);
      const size = 20 + Math.floor(next() * 500);
      const scale = 300 + next() * 4000;
      const values = Array.from({ length: size }, () =>
        Math.round(-Math.log(1 - next()) * scale),
      );
      const result = p75(record(lcpBuckets, values))!;
      const truth = nearestRankP75(values);
      if (result.lower > 0) expect(truth).toBeGreaterThan(result.lower);
      else expect(truth).toBeGreaterThanOrEqual(0);
      expect(truth).toBeLessThanOrEqual(result.upper);
      if (result.estimate !== undefined) {
        expect(result.estimate).toBeGreaterThan(result.lower);
        expect(result.estimate).toBeLessThanOrEqual(result.upper);
        // The interpolation error can never exceed the bucket width: the documented limit.
        expect(Math.abs(result.estimate - truth)).toBeLessThanOrEqual(
          result.upper - result.lower,
        );
      }
    }
  });

  it("rates exactly like the raw samples do when the thresholds are bucket bounds", () => {
    const thresholds = { good: 2500, poor: 4000 };
    for (let seed = 1; seed <= 300; seed += 1) {
      const next = random(seed * 7919);
      const size = 100 + Math.floor(next() * 400);
      const scale = 500 + next() * 5000;
      const values = Array.from({ length: size }, () =>
        Math.round(-Math.log(1 - next()) * scale),
      );
      const truth = nearestRankP75(values);
      const expected =
        truth <= thresholds.good
          ? "good"
          : truth <= thresholds.poor
            ? "needs-improvement"
            : "poor";
      expect(rate(record(lcpBuckets, values), thresholds)).toBe(expected);
    }
  });

  it("p75 equal to the threshold is good, one step above is not", () => {
    const thresholds = { good: 2500, poor: 4000 };
    // 100 samples: the 75th smallest decides.
    const at = [...Array(75).fill(2500), ...Array(25).fill(6000)];
    const above = [...Array(74).fill(2500), ...Array(26).fill(2501)];
    expect(rate(record(lcpBuckets, at), thresholds)).toBe("good");
    expect(rate(record(lcpBuckets, above), thresholds)).toBe(
      "needs-improvement",
    );
  });

  it("keeps the rating of a slow tail honest: 25 % bad samples do not make p75 bad", () => {
    const thresholds = { good: 200, poor: 500 };
    const buckets = [50, 100, 150, 200, 300, 500, 1000];
    const values = [...Array(75).fill(120), ...Array(25).fill(900)];
    expect(rate(record(buckets, values), thresholds)).toBe("good");
    expect(
      rate(
        record(buckets, [...Array(74).fill(120), ...Array(26).fill(900)]),
        thresholds,
      ),
    ).toBe("poor");
  });

  it("gives only a lower bound when p75 falls in the +Inf bucket", () => {
    const result = p75(record([100, 200], [50, 300, 400, 500]))!;
    expect(result).toEqual({
      count: 4,
      lower: 200,
      upper: Infinity,
      estimate: undefined,
    });
  });

  it("gives no verdict below the minimum sample count", () => {
    const thresholds = { good: 200, poor: 500 };
    const histogram = record([50, 100, 150, 200, 300, 500, 1000], [10, 20, 30]);
    expect(rate(histogram, thresholds)).toBe("insufficient");
    expect(rate(histogram, thresholds, 3)).toBe("good");
  });

  it("refuses thresholds that are not bucket bounds instead of guessing", () => {
    const histogram = record([100, 200], Array(200).fill(50));
    expect(() => rate(histogram, { good: 150, poor: 200 })).toThrow(
      /bucket bounds/,
    );
  });

  it("the shared Core Web Vitals histograms carry their good and poor thresholds as bounds", () => {
    shared.reset();
    for (const [name, good, poor] of [
      ["web_vitals.lcp", 2500, 4000],
      ["web_vitals.inp", 200, 500],
      ["web_vitals.cls", 0.1, 0.25],
    ] as const) {
      shared.observe(name, good, { page: "room" });
      const histogram = shared.snapshot().histograms[`${name}{page=room}`]!;
      const padded: Cumulative = { ...histogram, count: 100 };
      // rate() throws when a threshold is missing from the bucket bounds.
      expect(() => rate(padded, { good, poor })).not.toThrow();
    }
    shared.reset();
  });

  it("answers an empty histogram with undefined", () => {
    expect(p75({ count: 0, buckets: { "100": 0, "+Inf": 0 } })).toBeUndefined();
  });
});

// A cumulative histogram written by hand: bucket counts by bound, "+Inf" = count.
const hand = (count: number, buckets: Record<string, number>): Cumulative => ({
  count,
  buckets: { ...buckets, "+Inf": count },
});

describe("differences of cumulative snapshots of one stream", () => {
  it("subtracts bucket-wise and adds deltas in place", () => {
    const buckets = [100, 200];
    const early = record(buckets, [50, 150]);
    const late = record(buckets, [50, 150, 150, 250]);
    const result = subtractHistogram(late, early);
    expect(result).toEqual({
      delta: { count: 2, buckets: { "100": 0, "200": 1, "+Inf": 2 } },
    });
    const { delta } = result as { delta: Cumulative };
    const total = emptyLike(early);
    addHistogram(total, delta);
    addHistogram(total, delta);
    expect(total).toEqual({
      count: 4,
      buckets: { "100": 0, "200": 2, "+Inf": 4 },
    });
  });

  it("counter_decrease: a count or a bucket went down", () => {
    const buckets = [100, 200];
    const before = record(buckets, [50, 150, 150]);
    // Same count, but samples moved between buckets: that is not growth either.
    const moved = record(buckets, [150, 150, 150]);
    expect(subtractHistogram(record(buckets, [50]), before)).toEqual({
      failure: "counter_decrease",
    });
    expect(subtractHistogram(moved, before)).toEqual({
      failure: "counter_decrease",
    });
  });

  it("invalid_delta: every counter grows but the difference is no distribution", () => {
    // le=100 goes 0 -> 10 while the count stays 100: 10 new samples <= 100 out of 0 new ones.
    const earlier = hand(100, { "100": 0 });
    const later = hand(100, { "100": 10 });
    expect(isCumulative(earlier) && isCumulative(later)).toBe(true);
    expect(subtractHistogram(later, earlier)).toEqual({
      failure: "invalid_delta",
    });
  });

  it("invalid_delta: a larger bound gains less than a smaller one", () => {
    const earlier = hand(10, { "100": 5, "200": 10 });
    // le=100 +4, le=200 +1, count +5: each only grows, but 4 > 1 cannot be.
    const later = hand(15, { "100": 9, "200": 11 });
    expect(subtractHistogram(later, earlier)).toEqual({
      failure: "invalid_delta",
    });
  });

  it("schema_changed: bounds differ, or an operand is not a cumulative histogram", () => {
    expect(
      subtractHistogram(record([100, 300], [50]), record([100, 200], [50])),
    ).toEqual({ failure: "schema_changed" });
    const broken: Cumulative = { count: 5, buckets: { "100": 3, "+Inf": 4 } };
    expect(subtractHistogram(broken, hand(1, { "100": 1 }))).toEqual({
      failure: "schema_changed",
    });
  });

  it("an identical snapshot is an empty delta", () => {
    const same = record([100], [50, 60]);
    expect(subtractHistogram(same, same)).toEqual({
      delta: { count: 0, buckets: { "100": 0, "+Inf": 0 } },
    });
  });
});

describe("isCumulative", () => {
  it.each([
    ["valid", hand(3, { "100": 1, "200": 3 }), true],
    ["negative bucket", hand(3, { "100": -1, "200": 3 }), false],
    ["decreasing with the bound", hand(3, { "100": 3, "200": 1 }), false],
    ["bucket above the count", hand(3, { "100": 4 }), false],
    [
      "+Inf not equal to count",
      { count: 3, buckets: { "100": 1, "+Inf": 2 } },
      false,
    ],
    ["no +Inf", { count: 3, buckets: { "100": 1 } }, false],
    ["non-integer", hand(1.5, { "100": 1.5 }), false],
    ["negative bound", hand(1, { "-5": 1 }), false],
    ["non-numeric bound", hand(1, { abc: 1 }), false],
  ])("%s", (_name, histogram, expected) => {
    expect(isCumulative(histogram)).toBe(expected);
  });
});
