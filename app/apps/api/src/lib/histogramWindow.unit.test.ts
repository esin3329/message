import { serialize } from "node:v8";
import { describe, expect, it } from "vitest";
import { HistogramWindow, WindowError } from "./histogramWindow.js";
import type { HistogramSnapshot } from "./metrics.js";

// A cumulative `metrics` histogram holding `count` samples, all of them <= 100 ms.
function fast(
  count: number,
  extra: Record<string, number> = {},
): HistogramSnapshot {
  return {
    unit: "ms",
    count,
    sum: count,
    max: 1,
    buckets: {
      "100": count,
      "200": count,
      "500": count,
      "+Inf": count,
      ...extra,
    },
  };
}

type Series = Record<string, HistogramSnapshot>;

function line(run: string, startedAt: number, seq: number, series: Series) {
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
      line("a", 1000, 1, { [key]: fast(10) }),
      line("a", 1000, 2, { [key]: fast(14) }),
      line("a", 1000, 3, { [key]: fast(14) }),
      line("a", 1000, 4, { [key]: fast(30) }),
    ]);
    expect(total(window)).toBe(20);
    expect(window.result().summary).toMatchObject({
      snapshots: 4,
      runs: 1,
      restarts: 0,
    });
  });

  it("counts the first snapshot too with fromStart", () => {
    const window = new HistogramWindow({ fromStart: true });
    feedAll(window, [
      line("a", 1000, 1, { [key]: fast(10) }),
      line("a", 1000, 2, { [key]: fast(14) }),
    ]);
    expect(total(window)).toBe(14);
  });

  it("a series that first shows up after the baseline counts in full", () => {
    const window = new HistogramWindow();
    feedAll(window, [
      line("a", 1000, 1, {}),
      line("a", 1000, 2, { [key]: fast(7) }),
    ]);
    expect(total(window)).toBe(7);
  });

  it("ignores lines that are not metrics and everything outside web_vitals./client.", () => {
    const window = new HistogramWindow();
    feedAll(window, [
      { event: "http.request" },
      "text",
      null,
      line("a", 1000, 1, {
        "http.request_duration{route=/x}": fast(5),
        [key]: fast(1),
      }),
      line("a", 1000, 2, {
        "http.request_duration{route=/x}": fast(9),
        [key]: fast(3),
      }),
    ]);
    expect(window.result().groups.map((group) => group.name)).toEqual([
      "client.send_ack_rtt",
    ]);
  });
});

describe("restarts are told by the run id, not by the numbers", () => {
  // Run a counted 10 -> 20; run b restarts and counts 0 -> 20 -> 25 within its life.
  function twoRuns(firstOfB: number, secondOfB: number): HistogramWindow {
    const window = new HistogramWindow();
    feedAll(window, [
      line("a", 1000, 1, { [key]: fast(10) }),
      line("a", 1000, 2, { [key]: fast(20) }),
      line("b", 2000, 1, { [key]: fast(firstOfB) }),
      line("b", 2000, 2, { [key]: fast(secondOfB) }),
    ]);
    return window;
  }

  it.each([
    ["a smaller count", 3, 8],
    ["an EQUAL count", 20, 25],
    ["a LARGER count", 31, 40],
  ])(
    "keeps the distribution across a restart that comes back with %s",
    (_name, first, second) => {
      const window = twoRuns(first, second);
      // 10 from run a after its baseline, then everything run b counted (it started from zero).
      expect(total(window)).toBe(10 + second);
      expect(window.result().summary).toMatchObject({ runs: 2, restarts: 1 });
    },
  );

  it("loses only what the old run counted after its last snapshot", () => {
    // Run a really counted 25 by the time it died, but logged 20: those 5 are gone.
    const window = twoRuns(0, 5);
    expect(total(window)).toBe(10 + 5);
  });

  it("is not fooled by many restarts", () => {
    const window = new HistogramWindow({ fromStart: true });
    for (let index = 1; index <= 500; index += 1)
      feedAll(window, [
        line(`r${index}`, index, 1, { [key]: fast(3) }),
        line(`r${index}`, index, 2, { [key]: fast(4) }),
      ]);
    expect(total(window)).toBe(500 * 4);
    expect(window.result().summary.restarts).toBe(499);
  });
});

describe("lines that do not fit are skipped and counted, never mixed in", () => {
  it("skips a repeated seq and a reversed one", () => {
    const window = new HistogramWindow();
    feedAll(window, [
      line("a", 1000, 1, { [key]: fast(10) }),
      line("a", 1000, 3, { [key]: fast(15) }),
      line("a", 1000, 3, { [key]: fast(15) }),
      line("a", 1000, 2, { [key]: fast(12) }),
      line("a", 1000, 4, { [key]: fast(18) }),
    ]);
    expect(total(window)).toBe(8);
    expect(window.result().summary.skipped).toMatchObject({
      duplicate: 1,
      out_of_order: 1,
    });
  });

  it("skips lines without a run (written before this contract) and keeps the rest", () => {
    const window = new HistogramWindow();
    const legacy = { event: "metrics", histograms: { [key]: fast(999) } };
    feedAll(window, [
      legacy,
      line("a", 1000, 1, { [key]: fast(10) }),
      legacy,
      line("a", 1000, 2, { [key]: fast(12) }),
    ]);
    expect(total(window)).toBe(2);
    expect(window.result().summary.skipped.legacy).toBe(2);
  });

  it("skips a whole line when any part of it is malformed", () => {
    const window = new HistogramWindow();
    const broken = (patch: object) =>
      line("a", 1000, 2, {
        [key]: fast(50),
        "client.resync_gap_fill{outcome=ok}": { ...fast(5), ...patch } as never,
      });
    feedAll(window, [
      line("a", 1000, 1, {
        [key]: fast(10),
        "client.resync_gap_fill{outcome=ok}": fast(1),
      }),
      broken({
        count: 5,
        buckets: { "100": 5, "200": 5, "500": 5, "+Inf": 4 },
      }),
      broken({ buckets: { "100": 5, "200": 3, "500": 5, "+Inf": 5 } }),
      broken({ buckets: { "100": -1, "200": 5, "500": 5, "+Inf": 5 } }),
      broken({ buckets: { "100": "5", "200": 5, "500": 5, "+Inf": 5 } }),
      broken({
        count: 1.5,
        buckets: { "100": 1.5, "200": 1.5, "500": 1.5, "+Inf": 1.5 },
      }),
      { ...line("a", 1000, 2, { [key]: fast(60) }), seq: 0 },
      { ...line("a", 1000, 2, { [key]: fast(60) }), run: "" },
      { ...line("a", 1000, 2, { [key]: fast(60) }), seq: undefined },
    ]);
    // None of the broken lines reached the key that was fine in them.
    expect(total(window)).toBe(0);
    expect(window.result().summary.skipped.malformed).toBe(8);
  });

  it("a run id with another start time is malformed", () => {
    const window = new HistogramWindow();
    feedAll(window, [
      line("a", 1000, 1, { [key]: fast(1) }),
      line("a", 9999, 2, { [key]: fast(50) }),
    ]);
    expect(total(window)).toBe(0);
    expect(window.result().summary.skipped.malformed).toBe(1);
  });
});

describe("instances mixed in one stream are refused", () => {
  const interleaved = [
    line("a", 1000, 1, { [key]: fast(10) }),
    line("b", 2000, 1, { [key]: fast(11) }),
  ];

  it("a return to an earlier run", () => {
    const window = new HistogramWindow();
    feedAll(window, interleaved);
    expect(() => window.feed(line("a", 1000, 2, { [key]: fast(12) }))).toThrow(
      expect.objectContaining({ code: "mixed_runs" }),
    );
  });

  it("another run that started at the same time or earlier", () => {
    for (const startedAt of [1000, 999]) {
      const window = new HistogramWindow();
      window.feed(line("a", 1000, 1, { [key]: fast(10) }));
      expect(() =>
        window.feed(line("c", startedAt, 1, { [key]: fast(1) })),
      ).toThrow(WindowError);
    }
  });
});

describe("values that cannot be right exclude their group, not the others", () => {
  it("a count that goes down inside a run", () => {
    const window = new HistogramWindow();
    const other = "client.resync_gap_fill{outcome=ok}";
    feedAll(window, [
      line("a", 1000, 1, { [key]: fast(10), [other]: fast(1) }),
      line("a", 1000, 2, { [key]: fast(8), [other]: fast(2) }),
      line("a", 1000, 3, { [key]: fast(30), [other]: fast(4) }),
    ]);
    const { groups } = window.result();
    expect(
      groups.find((group) => group.name === "client.send_ack_rtt")?.excluded,
    ).toBe("counter_decrease");
    // Later growth does not revive it.
    expect(
      groups.find((group) => group.name === "client.resync_gap_fill"),
    ).toMatchObject({
      histogram: { count: 3 },
    });
  });

  it("a bucket that goes down while the count does not", () => {
    const window = new HistogramWindow();
    feedAll(window, [
      line("a", 1000, 1, { [key]: fast(10) }),
      line("a", 1000, 2, {
        [key]: {
          ...fast(10),
          buckets: { "100": 5, "200": 10, "500": 10, "+Inf": 10 },
        },
      }),
    ]);
    expect(window.result().groups[0]!.excluded).toBe("counter_decrease");
  });

  it("bucket bounds that change inside a run or between runs", () => {
    const changed = {
      ...fast(10),
      buckets: { "50": 10, "100": 10, "+Inf": 10 },
    };
    const inRun = new HistogramWindow();
    feedAll(inRun, [
      line("a", 1000, 1, { [key]: fast(10) }),
      line("a", 1000, 2, { [key]: changed }),
    ]);
    expect(inRun.result().groups[0]!.excluded).toBe("schema_changed");

    const betweenRuns = new HistogramWindow({ fromStart: true });
    feedAll(betweenRuns, [
      line("a", 1000, 1, { [key]: fast(10) }),
      line("b", 2000, 1, { [key]: changed }),
    ]);
    expect(betweenRuns.result().groups[0]!.excluded).toBe("schema_changed");
  });
});

describe("bounded memory and group limits", () => {
  function sizeAfter(snapshots: number, restartEvery: number): number {
    const window = new HistogramWindow({ fromStart: true });
    for (let index = 1; index <= snapshots; index += 1) {
      const run = Math.ceil(index / restartEvery);
      const seq = index - (run - 1) * restartEvery;
      window.feed(
        line(`run-${run}`, run, seq, {
          [key]: fast(seq),
          "web_vitals.lcp{page=room}": fast(seq),
        }),
      );
    }
    return serialize(window).length;
  }

  it("state does not grow with the length of the stream or the number of restarts", () => {
    const small = sizeAfter(50, 25);
    const long = sizeAfter(60_000, 3);
    // Same series: the same state, up to the digits of the counters.
    expect(long).toBeLessThan(small * 1.2);
  });

  it("a very long stream still adds up exactly", () => {
    const window = new HistogramWindow({ fromStart: true });
    for (let index = 1; index <= 100_000; index += 1)
      window.feed(line("a", 1000, index, { [key]: fast(index * 2) }));
    expect(total(window)).toBe(200_000);
  });

  it("refuses a snapshot with more series than the limit", () => {
    const window = new HistogramWindow({ maxSeries: 3 });
    const series: Series = {};
    for (let index = 0; index < 4; index += 1)
      series[`client.send_ack_rtt{outcome=o${index}}`] = fast(1);
    expect(() => window.feed(line("a", 1000, 1, series))).toThrow(
      expect.objectContaining({ code: "series_limit" }),
    );
  });

  it("refuses label values that keep appearing, however the groups are formed", () => {
    for (const bySeries of [true, false]) {
      const window = new HistogramWindow({ maxSeries: 3, bySeries });
      expect(() => {
        for (let index = 1; index <= 10; index += 1)
          window.feed(
            line("a", 1000, index, {
              [`client.send_ack_rtt{outcome=o${index}}`]: fast(index),
            }),
          );
      }).toThrow(expect.objectContaining({ code: "series_limit" }));
    }
  });

  it("with many restarts, new series per run still count against the limit", () => {
    const window = new HistogramWindow({ maxSeries: 3, bySeries: true });
    expect(() => {
      for (let index = 1; index <= 10; index += 1)
        window.feed(
          line(`r${index}`, index, 1, {
            [`client.send_ack_rtt{outcome=o${index}}`]: fast(1),
          }),
        );
    }).toThrow(expect.objectContaining({ code: "series_limit" }));
  });
});
