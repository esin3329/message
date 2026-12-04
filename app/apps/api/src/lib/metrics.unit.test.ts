import { describe, expect, it } from "vitest";
import { errorFields } from "./errorClass.js";
import { Prisma } from "../generated/prisma/client.js";
import { Metrics, metrics as shared } from "./metrics.js";

function withHistogram(buckets: number[], unit: "ms" | "score" = "ms") {
  const metrics = new Metrics();
  metrics.define({ type: "histogram", name: "h", unit, buckets });
  return metrics;
}

describe("Metrics definitions", () => {
  it("requires strictly ascending, finite, non-negative buckets", () => {
    for (const buckets of [
      [],
      [5, 5],
      [10, 5],
      [Number.NaN],
      [-1, 1],
      [1, Infinity],
    ])
      expect(() => withHistogram(buckets)).toThrow(/buckets/);
  });

  it("rejects defining a name twice", () => {
    const metrics = new Metrics();
    metrics.define({ type: "counter", name: "c", unit: "count" });
    expect(() =>
      metrics.define({ type: "counter", name: "c", unit: "count" }),
    ).toThrow(/already defined/);
  });

  it("reports the unit of every defined metric", () => {
    const metrics = new Metrics();
    metrics.define({ type: "counter", name: "c", unit: "count" });
    metrics.define({ type: "gauge", name: "g", unit: "connections" });
    metrics.define({ type: "histogram", name: "h", unit: "ms", buckets: [1] });
    expect(metrics.snapshot().units).toEqual({
      c: "count",
      g: "connections",
      h: "ms",
    });
  });
});

describe("Metrics histogram buckets (le = inclusive upper bound)", () => {
  it("counts a value equal to a bound in that bound's bucket, not the next", () => {
    const metrics = withHistogram([100, 200, 500]);
    metrics.observe("h", 200);
    const { buckets } = metrics.snapshot().histograms.h!;
    expect(buckets).toEqual({ "100": 0, "200": 1, "500": 1, "+Inf": 1 });
  });

  it("keeps a value just above a bound out of that bucket", () => {
    const metrics = withHistogram([100, 200, 500]);
    metrics.observe("h", 200.0001);
    expect(metrics.snapshot().histograms.h!.buckets).toEqual({
      "100": 0,
      "200": 0,
      "500": 1,
      "+Inf": 1,
    });
  });

  it("puts values above the last bound only in +Inf and 0 in the first bucket", () => {
    const metrics = withHistogram([10, 20]);
    metrics.observe("h", 0);
    metrics.observe("h", 999);
    expect(metrics.snapshot().histograms.h).toMatchObject({
      count: 2,
      sum: 999,
      max: 999,
      buckets: { "10": 1, "20": 1, "+Inf": 2 },
    });
  });

  it("resets the per-snapshot max but not the cumulative counts", () => {
    const metrics = withHistogram([10]);
    metrics.observe("h", 7);
    metrics.snapshot();
    metrics.observe("h", 3);
    expect(metrics.snapshot().histograms.h).toMatchObject({
      count: 2,
      max: 3,
    });
  });

  describe("Core Web Vitals thresholds on the shared definitions", () => {
    const cases: [string, number, string, string][] = [
      // name, value on the "good" threshold, its bucket bound, unit
      ["web_vitals.inp", 200, "200", "ms"],
      ["web_vitals.cls", 0.1, "0.1", "score"],
      ["web_vitals.lcp", 2500, "2500", "ms"],
    ];
    it.each(cases)(
      "%s: %d lands in le=%s, one step above does not",
      (name, threshold, bound, unit) => {
        shared.reset();
        shared.observe(name, threshold);
        shared.observe(name, threshold + (unit === "score" ? 0.001 : 1));
        const histogram = shared.snapshot().histograms[name]!;
        expect(histogram.unit).toBe(unit);
        expect(histogram.buckets[bound]).toBe(1);
        expect(histogram.buckets["+Inf"]).toBe(2);
        shared.reset();
      },
    );

    it("keeps the poor thresholds (4000 ms, 500 ms, 0.25) as bounds too", () => {
      shared.reset();
      shared.observe("web_vitals.lcp", 4000);
      shared.observe("web_vitals.inp", 500);
      shared.observe("web_vitals.cls", 0.25);
      const { histograms } = shared.snapshot();
      expect(histograms["web_vitals.lcp"]!.buckets["4000"]).toBe(1);
      expect(histograms["web_vitals.inp"]!.buckets["500"]).toBe(1);
      expect(histograms["web_vitals.cls"]!.buckets["0.25"]).toBe(1);
      shared.reset();
    });
  });
});

describe("Metrics rejections", () => {
  function rejected(metrics: Metrics): Record<string, number> {
    return metrics.snapshot().rejected ?? {};
  }

  it("drops and counts unregistered names, wrong types and undeclared labels", () => {
    const metrics = new Metrics();
    metrics.define({
      type: "counter",
      name: "c",
      unit: "count",
      labels: ["kind"],
    });
    metrics.increment("never_defined");
    metrics.observe("c", 1);
    metrics.increment("c", { other: "x" });
    metrics.increment("c", { kind: "x".repeat(65) });
    metrics.increment("c", { kind: "ok" });
    expect(metrics.snapshot().counters).toEqual({ "c{kind=ok}": 1 });
    expect(rejected(metrics)).toEqual({
      unregistered: 1,
      wrong_type: 1,
      unknown_label: 2,
    });
  });

  it("drops values that are not finite numbers >= 0", () => {
    const metrics = withHistogram([10]);
    for (const value of [-1, Number.NaN, Infinity]) metrics.observe("h", value);
    expect(metrics.snapshot().histograms).toEqual({});
    expect(rejected(metrics)).toEqual({ invalid_value: 3 });
  });

  it("caps the series of one metric at its maxSeries and counts the overflow", () => {
    const metrics = new Metrics();
    metrics.define({
      type: "counter",
      name: "c",
      unit: "count",
      labels: ["id"],
      maxSeries: 3,
    });
    for (let index = 0; index < 5; index += 1)
      metrics.increment("c", { id: String(index) });
    metrics.increment("c", { id: "0" });
    const { counters } = metrics.snapshot();
    expect(Object.keys(counters)).toEqual(["c{id=0}", "c{id=1}", "c{id=2}"]);
    expect(counters["c{id=0}"]).toBe(2);
    expect(rejected(metrics)).toEqual({ series_limit: 2 });
  });

  it("applies the default cap of 100 series", () => {
    const metrics = new Metrics();
    metrics.define({
      type: "counter",
      name: "c",
      unit: "count",
      labels: ["id"],
    });
    for (let index = 0; index < 150; index += 1)
      metrics.increment("c", { id: String(index) });
    expect(Object.keys(metrics.snapshot().counters)).toHaveLength(100);
    expect(rejected(metrics)).toEqual({ series_limit: 50 });
  });

  it("reads gauges when the snapshot is taken", () => {
    const metrics = new Metrics();
    metrics.define({ type: "gauge", name: "g", unit: "connections" });
    let connections = 1;
    metrics.gauge("g", () => connections);
    connections = 4;
    expect(metrics.snapshot().gauges.g).toBe(4);
  });
});

describe("errorFields", () => {
  const secret = "synthetic-secret-7f3a";

  it("never echoes message, stack, name, cause or a code that is not code-shaped", () => {
    const error = Object.assign(new Error(`${secret}-message`), {
      name: `${secret}-name`,
      stack: `${secret}-stack`,
      code: `${secret}-code`,
      cause: `${secret}-cause`,
      meta: { text: `${secret}-meta` },
    });
    const fields = errorFields(error);
    expect(JSON.stringify(fields)).not.toContain(secret);
    expect(fields).toEqual({ errorKind: "error" });
  });

  it("classifies Prisma errors and keeps their code", () => {
    const known = new Prisma.PrismaClientKnownRequestError(
      `${secret}\nunique constraint on username ${secret}`,
      { code: "P2002", clientVersion: "test" },
    );
    expect(errorFields(known)).toEqual({
      errorKind: "prisma_known",
      errorCode: "P2002",
    });
    const validation = new Prisma.PrismaClientValidationError(
      `${secret} data: { text: "${secret}" }`,
      { clientVersion: "test" },
    );
    expect(errorFields(validation)).toEqual({ errorKind: "prisma_validation" });
  });

  it("keeps SQLite and system codes only in their own shape", () => {
    expect(
      errorFields(Object.assign(new Error("x"), { code: "SQLITE_BUSY" })),
    ).toEqual({ errorKind: "error", errorCode: "SQLITE_BUSY" });
    expect(
      errorFields(Object.assign(new Error("x"), { code: "ECONNRESET" })),
    ).toEqual({ errorKind: "error", errorCode: "ECONNRESET" });
  });

  it("reports non-Error throws as non_error without their value", () => {
    expect(errorFields(secret)).toEqual({ errorKind: "non_error" });
    expect(errorFields({ message: secret })).toEqual({
      errorKind: "non_error",
    });
  });
});
