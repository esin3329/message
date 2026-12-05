import { serialize } from "node:v8";
import { describe, expect, it } from "vitest";
import { HistogramWindow, WindowError } from "./histogramWindow.js";
import { metrics as shared, type HistogramSnapshot } from "./metrics.js";
import { requiredVitalBounds, vitalThresholds } from "./vitalThresholds.js";

// A cumulative `metrics` histogram holding `count` samples, all of them <= 100 ms.
function fast(count: number): HistogramSnapshot {
  return {
    unit: "ms",
    count,
    sum: count,
    max: 1,
    buckets: { "100": count, "200": count, "500": count, "+Inf": count },
  };
}

// A histogram written by bucket: `le100` samples <= 100, `total` in all.
function hist(le100: number, total: number): HistogramSnapshot {
  return {
    unit: "ms",
    count: total,
    sum: 0,
    max: 0,
    buckets: { "100": le100, "+Inf": total },
  };
}

type Series = Record<string, HistogramSnapshot>;

function line(run: string, seq: number, series: Series, startedAt = 1000) {
  return {
    event: "metrics",
    run,
    runStartedAt: startedAt,
    seq,
    counters: {},
    gauges: {},
    histograms: series,
    units: {},
  };
}

const key = "client.send_ack_rtt{outcome=ok}";
const other = "client.resync_gap_fill{outcome=ok}";

function feedAll(window: HistogramWindow, lines: object[]): void {
  for (const entry of lines) window.feed(entry);
}

function total(window: HistogramWindow, name = "client.send_ack_rtt"): number {
  return window.result().groups.find((group) => group.name === name)!.histogram
    .count;
}

describe("window inside one run", () => {
  it("takes the first snapshot as the baseline and adds what came after", () => {
    const window = new HistogramWindow();
    feedAll(window, [
      line("a", 1, { [key]: fast(10) }),
      line("a", 2, { [key]: fast(14) }),
      line("a", 3, { [key]: fast(14) }),
      line("a", 4, { [key]: fast(30) }),
    ]);
    expect(total(window)).toBe(20);
    expect(window.result()).toMatchObject({ complete: true, reasons: [] });
    expect(window.result().summary.snapshots).toBe(4);
  });

  it("counts the first snapshot too with fromStart", () => {
    const window = new HistogramWindow({ fromStart: true });
    feedAll(window, [
      line("a", 1, { [key]: fast(10) }),
      line("a", 2, { [key]: fast(14) }),
    ]);
    expect(total(window)).toBe(14);
  });

  it("a series that first shows up after the baseline counts in full", () => {
    const window = new HistogramWindow();
    feedAll(window, [line("a", 1, {}), line("a", 2, { [key]: fast(7) })]);
    expect(total(window)).toBe(7);
  });

  it("tells ordinary JSON log lines from lost ones", () => {
    const window = new HistogramWindow();
    feedAll(window, [
      { event: "http.request", status: 200 },
      { level: "info", message: "no event field" },
      line("a", 1, {
        "http.request_duration{route=/x}": fast(5),
        [key]: fast(1),
      }),
      line("a", 2, {
        "http.request_duration{route=/x}": fast(9),
        [key]: fast(3),
      }),
    ]);
    const { summary, groups, complete } = window.result();
    expect(summary.ignored).toBe(2);
    expect(summary.skipped.unparsable).toBe(0);
    expect(groups.map((group) => group.name)).toEqual(["client.send_ack_rtt"]);
    expect(complete).toBe(true);
  });

  it("JSON that is not an object cannot be a log line: it counts as unparsable", () => {
    const window = new HistogramWindow();
    feedAll(window, ["text", 42, null, [1, 2]]);
    expect(window.result().summary.skipped.unparsable).toBe(4);
    expect(window.result().complete).toBe(false);
  });
});

describe("one run only: a second run refuses the whole input", () => {
  it.each([
    ["a smaller count", 3],
    ["an EQUAL count", 20],
    ["a LARGER count", 31],
  ])("restart that comes back with %s", (_name, count) => {
    const window = new HistogramWindow();
    feedAll(window, [
      line("a", 1, { [key]: fast(10) }),
      line("a", 2, { [key]: fast(20) }),
    ]);
    expect(() =>
      window.feed(line("b", 1, { [key]: fast(count) }, 2000)),
    ).toThrow(expect.objectContaining({ code: "second_run" }));
  });

  it("whatever the start times say, in any order", () => {
    for (const startedAt of [500, 1000, 1500]) {
      const window = new HistogramWindow();
      window.feed(line("a", 1, { [key]: fast(1) }));
      expect(() =>
        window.feed(line("b", 1, { [key]: fast(1) }, startedAt)),
      ).toThrow(WindowError);
    }
  });

  it("interleaved instances are refused at the first foreign line", () => {
    const window = new HistogramWindow();
    window.feed(line("a", 1, { [key]: fast(10) }));
    expect(() => window.feed(line("b", 1, { [key]: fast(11) }, 1001))).toThrow(
      expect.objectContaining({ code: "second_run" }),
    );
  });

  it("a malformed line of another run is only skipped, it never becomes the run", () => {
    const window = new HistogramWindow();
    window.feed(line("a", 1, { [key]: fast(10) }));
    window.feed({ ...line("b", 1, { [key]: fast(11) }), seq: 0 });
    window.feed(line("a", 2, { [key]: fast(12) }));
    expect(total(window)).toBe(2);
    expect(window.result().summary.skipped.malformed).toBe(1);
  });
});

describe("what is lost makes the result incomplete", () => {
  it("duplicate and reversed lines are reported but lose nothing", () => {
    const window = new HistogramWindow();
    feedAll(window, [
      line("a", 1, { [key]: fast(10) }),
      line("a", 2, { [key]: fast(15) }),
      line("a", 2, { [key]: fast(15) }),
      line("a", 1, { [key]: fast(10) }),
      line("a", 3, { [key]: fast(18) }),
    ]);
    expect(total(window)).toBe(8);
    const { summary, complete } = window.result();
    expect(summary.skipped).toMatchObject({ duplicate: 1, out_of_order: 1 });
    expect(complete).toBe(true);
  });

  it("a seq gap is counted and the result is incomplete, totals still add up", () => {
    const window = new HistogramWindow();
    feedAll(window, [
      line("a", 1, { [key]: fast(10) }),
      line("a", 4, { [key]: fast(16) }),
      line("a", 5, { [key]: fast(20) }),
    ]);
    const result = window.result();
    expect(result.summary.gaps).toBe(2);
    expect(result).toMatchObject({ complete: false, reasons: ["gaps"] });
    expect(total(window)).toBe(10);
  });

  it("legacy lines (no run) are skipped and reported", () => {
    const window = new HistogramWindow();
    const legacy = { event: "metrics", histograms: { [key]: fast(999) } };
    feedAll(window, [
      legacy,
      line("a", 1, { [key]: fast(10) }),
      legacy,
      line("a", 2, { [key]: fast(12) }),
    ]);
    expect(total(window)).toBe(2);
    expect(window.result()).toMatchObject({
      complete: false,
      reasons: ["legacy"],
    });
    expect(window.result().summary.skipped.legacy).toBe(2);
  });

  it("a whole line is dropped when any part of it is malformed", () => {
    const window = new HistogramWindow();
    const broken = (patch: Partial<HistogramSnapshot>) =>
      line("a", 2, { [key]: fast(50), [other]: { ...fast(5), ...patch } });
    feedAll(window, [
      line("a", 1, { [key]: fast(10), [other]: fast(1) }),
      broken({
        count: 5,
        buckets: { "100": 5, "200": 5, "500": 5, "+Inf": 4 },
      }),
      broken({ buckets: { "100": 5, "200": 3, "500": 5, "+Inf": 5 } }),
      broken({ buckets: { "100": -1, "200": 5, "500": 5, "+Inf": 5 } }),
      broken({
        buckets: { "100": "5" as never, "200": 5, "500": 5, "+Inf": 5 },
      }),
      broken({
        count: 1.5,
        buckets: { "100": 1.5, "200": 1.5, "500": 1.5, "+Inf": 1.5 },
      }),
      { ...line("a", 2, { [key]: fast(60) }), seq: 0 },
      { ...line("a", 2, { [key]: fast(60) }), run: "" },
      { ...line("a", 2, { [key]: fast(60) }), seq: undefined },
    ]);
    // None of the broken lines reached the series that was fine in them.
    expect(total(window)).toBe(0);
    expect(window.result().summary.skipped.malformed).toBe(8);
    expect(window.result().reasons).toContain("malformed");
  });

  it("a run id with another start time is malformed", () => {
    const window = new HistogramWindow();
    feedAll(window, [
      line("a", 1, { [key]: fast(1) }),
      line("a", 2, { [key]: fast(50) }, 9999),
    ]);
    expect(total(window)).toBe(0);
    expect(window.result().summary.skipped.malformed).toBe(1);
  });

  it("oversized and unparsable lines reported by the reader make it incomplete", () => {
    for (const kind of ["oversized", "unparsable"] as const) {
      const window = new HistogramWindow();
      feedAll(window, [
        line("a", 1, { [key]: fast(1) }),
        line("a", 2, { [key]: fast(2) }),
      ]);
      expect(window.result().complete).toBe(true);
      window.noteSkipped(kind);
      expect(window.result()).toMatchObject({
        complete: false,
        reasons: [kind],
      });
      expect(window.result().summary.skipped[kind]).toBe(1);
    }
  });

  it("does NOT claim to see a truncated tail or a missing head: that is undetectable", () => {
    const full = [1, 2, 3, 4, 5].map((seq) =>
      line("a", seq, { [key]: fast(seq * 10) }),
    );
    const truncated = new HistogramWindow();
    feedAll(truncated, full.slice(0, 3));
    const headCut = new HistogramWindow();
    feedAll(headCut, full.slice(2));
    for (const window of [truncated, headCut])
      expect(window.result()).toMatchObject({ complete: true, reasons: [] });
  });
});

describe("a difference that is no distribution excludes its group, not the others", () => {
  it("[0,100] -> [10,100]: every counter grows, the difference is impossible", () => {
    const window = new HistogramWindow();
    feedAll(window, [
      line("a", 1, { [key]: hist(0, 100), [other]: fast(1) }),
      line("a", 2, { [key]: hist(10, 100), [other]: fast(3) }),
    ]);
    const { groups, complete, reasons } = window.result();
    expect(
      groups.find((group) => group.name === "client.send_ack_rtt")?.excluded,
    ).toBe("invalid_delta");
    expect(
      groups.find((group) => group.name === "client.resync_gap_fill")?.histogram
        .count,
    ).toBe(2);
    expect(complete).toBe(false);
    expect(reasons).toEqual(["excluded"]);
  });

  it("a smaller bound gaining more than a larger one", () => {
    const window = new HistogramWindow();
    const at = (a: number, b: number, count: number): HistogramSnapshot => ({
      ...fast(count),
      buckets: { "100": a, "200": b, "+Inf": count },
    });
    feedAll(window, [
      line("a", 1, { [key]: at(5, 10, 10) }),
      line("a", 2, { [key]: at(9, 11, 15) }),
    ]);
    expect(window.result().groups[0]!.excluded).toBe("invalid_delta");
  });

  it("stays excluded when later snapshots would be fine", () => {
    const window = new HistogramWindow();
    feedAll(window, [
      line("a", 1, { [key]: hist(0, 100) }),
      line("a", 2, { [key]: hist(10, 100) }),
      line("a", 3, { [key]: hist(20, 130) }),
    ]);
    expect(window.result().groups[0]!.excluded).toBe("invalid_delta");
  });

  it("a count that goes down", () => {
    const window = new HistogramWindow();
    feedAll(window, [
      line("a", 1, { [key]: fast(10), [other]: fast(1) }),
      line("a", 2, { [key]: fast(8), [other]: fast(2) }),
      line("a", 3, { [key]: fast(30), [other]: fast(4) }),
    ]);
    const { groups } = window.result();
    expect(
      groups.find((group) => group.name === "client.send_ack_rtt")?.excluded,
    ).toBe("counter_decrease");
    expect(
      groups.find((group) => group.name === "client.resync_gap_fill"),
    ).toMatchObject({
      histogram: { count: 3 },
    });
  });

  it("a bucket that goes down while the count does not", () => {
    const window = new HistogramWindow();
    feedAll(window, [
      line("a", 1, { [key]: fast(10) }),
      line("a", 2, {
        [key]: {
          ...fast(10),
          buckets: { "100": 5, "200": 10, "500": 10, "+Inf": 10 },
        },
      }),
    ]);
    expect(window.result().groups[0]!.excluded).toBe("counter_decrease");
  });

  it("bucket bounds that change inside the run", () => {
    const changed = {
      ...fast(10),
      buckets: { "50": 10, "100": 10, "+Inf": 10 },
    };
    const window = new HistogramWindow();
    feedAll(window, [
      line("a", 1, { [key]: fast(10) }),
      line("a", 2, { [key]: changed }),
    ]);
    expect(window.result().groups[0]!.excluded).toBe("schema_changed");
  });
});

describe("rating thresholds must be bucket bounds of their group", () => {
  // A valid cumulative histogram with the given bounds, `count` samples, all in the first one.
  function withBounds(bounds: string[], count: number): HistogramSnapshot {
    return {
      unit: "ms",
      count,
      sum: 0,
      max: 0,
      buckets: {
        ...Object.fromEntries(bounds.map((bound) => [bound, count])),
        "+Inf": count,
      },
    };
  }
  const lcp = "web_vitals.lcp{page=room}";
  const cls = "web_vitals.cls{page=room}";
  const inp = "web_vitals.inp{page=room,target=button}";
  const options = {
    fromStart: true,
    requiredBounds: requiredVitalBounds,
  };
  const kept = (window: HistogramWindow, name: string) =>
    window.result().groups.find((group) => group.name === name)!;

  it("excludes a group that lacks a threshold, large or tiny sample, and keeps the good ones", () => {
    const window = new HistogramWindow(options);
    feedAll(window, [
      line("a", 1, {
        // 4000 is missing: valid histogram, 150 samples.
        [lcp]: withBounds(["500", "2500", "6000"], 150),
        // 0.25 is missing: 3 samples.
        [cls]: withBounds(["0.1", "0.5"], 3),
        [inp]: withBounds(["200", "500", "1000"], 120),
        [key]: fast(9),
      }),
    ]);
    expect(kept(window, "web_vitals.lcp").excluded).toBe("missing_threshold");
    expect(kept(window, "web_vitals.cls").excluded).toBe("missing_threshold");
    expect(kept(window, "web_vitals.inp").excluded).toBeUndefined();
    expect(kept(window, "web_vitals.inp").histogram.count).toBe(120);
    // Another kind of metric has no required bounds and is not touched.
    expect(kept(window, "client.send_ack_rtt").excluded).toBeUndefined();
    expect(window.result()).toMatchObject({
      complete: false,
      reasons: ["excluded"],
    });
  });

  it("excludes a group with no samples at all, because its shape is already known", () => {
    const window = new HistogramWindow(options);
    window.feed(line("a", 1, { [lcp]: withBounds(["500"], 0) }));
    expect(kept(window, "web_vitals.lcp").excluded).toBe("missing_threshold");
  });

  it("checks every series when groups are series", () => {
    const window = new HistogramWindow({ ...options, bySeries: true });
    feedAll(window, [
      line("a", 1, {
        [lcp]: withBounds(["2500", "4000"], 5),
        "web_vitals.lcp{page=auth}": withBounds(["2500"], 5),
      }),
    ]);
    expect(kept(window, lcp).excluded).toBeUndefined();
    expect(kept(window, "web_vitals.lcp{page=auth}").excluded).toBe(
      "missing_threshold",
    );
  });

  it("a delta failure keeps its own reason, and without requiredBounds nothing is checked", () => {
    const bare = new HistogramWindow({ fromStart: true });
    bare.feed(line("a", 1, { [lcp]: withBounds(["500"], 5) }));
    expect(bare.result().groups[0]!.excluded).toBeUndefined();
    const checked = new HistogramWindow(options);
    feedAll(checked, [
      line("a", 1, { [lcp]: withBounds(["2500", "4000"], 10) }),
      line("a", 2, { [lcp]: withBounds(["2500", "4000"], 5) }),
    ]);
    expect(kept(checked, "web_vitals.lcp").excluded).toBe("counter_decrease");
  });

  it("the shared definitions carry every threshold as a bound", () => {
    shared.reset();
    for (const [name, { good, poor }] of Object.entries(vitalThresholds)) {
      shared.observe(
        name,
        good,
        name === "web_vitals.inp"
          ? { page: "room", target: "button" }
          : { page: "room" },
      );
      const histogram = Object.entries(shared.snapshot().histograms).find(
        ([series]) => series.startsWith(`${name}{`),
      )![1];
      for (const bound of [good, poor])
        expect(Object.hasOwn(histogram.buckets, String(bound))).toBe(true);
    }
    shared.reset();
  });
});

describe("bounded memory and group limits", () => {
  function sizeAfter(snapshots: number): number {
    const window = new HistogramWindow({ fromStart: true });
    for (let seq = 1; seq <= snapshots; seq += 1)
      window.feed(
        line("a", seq, {
          [key]: fast(seq),
          "web_vitals.lcp{page=room}": fast(seq),
        }),
      );
    return serialize(window).length;
  }

  it("state does not grow with the length of the stream", () => {
    const small = sizeAfter(50);
    const long = sizeAfter(60_000);
    expect(long).toBeLessThan(small * 1.2);
  });

  it("a very long stream still adds up exactly", () => {
    const window = new HistogramWindow({ fromStart: true });
    for (let seq = 1; seq <= 100_000; seq += 1)
      window.feed(line("a", seq, { [key]: fast(seq * 2) }));
    expect(total(window)).toBe(200_000);
    expect(window.result().complete).toBe(true);
  });

  it("refuses a snapshot with more series than the limit", () => {
    const window = new HistogramWindow({ maxSeries: 3 });
    const series: Series = {};
    for (let index = 0; index < 4; index += 1)
      series[`client.send_ack_rtt{outcome=o${index}}`] = fast(1);
    expect(() => window.feed(line("a", 1, series))).toThrow(
      expect.objectContaining({ code: "series_limit" }),
    );
  });

  it("refuses label values that keep appearing, however the groups are formed", () => {
    for (const bySeries of [true, false]) {
      const window = new HistogramWindow({ maxSeries: 3, bySeries });
      expect(() => {
        for (let seq = 1; seq <= 10; seq += 1)
          window.feed(
            line("a", seq, {
              [`client.send_ack_rtt{outcome=o${seq}}`]: fast(seq),
            }),
          );
      }).toThrow(expect.objectContaining({ code: "series_limit" }));
    }
  });
});
