import { describe, expect, it } from "vitest";
import {
  VitalsCollector,
  limits,
  normalizeSample,
  type VitalSample,
} from "./collector";

function setup() {
  const sent: string[] = [];
  const timers: { callback: () => void; delayMs: number }[] = [];
  let clock = 0;
  const collector = new VitalsCollector({
    send: (body) => sent.push(body),
    now: () => clock,
    setTimer: (callback, delayMs) => timers.push({ callback, delayMs }),
  });
  return {
    collector,
    sent,
    timers,
    advance: (ms: number) => {
      clock += ms;
    },
    runTimers: () => timers.splice(0).forEach((timer) => timer.callback()),
  };
}

const ack = (value = 10): VitalSample => ({
  metric: "ack_rtt",
  value,
  outcome: "ok",
});

// The same literal is validated by the API's contract test (apps/api/src/lib/webVitals.unit.test.ts).
const sharedFixture = {
  v: 1,
  samples: [
    { metric: "lcp", value: 1800, page: "room" },
    { metric: "cls", value: 0.0421, page: "room" },
    {
      metric: "inp",
      value: 184,
      page: "room",
      target: "text_input",
      inputDelay: 12,
      processing: 96,
      presentation: 76,
    },
    { metric: "ack_rtt", value: 64, outcome: "ok" },
    { metric: "resync", value: 820, outcome: "ok" },
  ],
};

describe("E3 collector wire format", () => {
  it("serializes samples exactly as the shared fixture", () => {
    const { collector, sent } = setup();
    for (const sample of sharedFixture.samples)
      collector.add(sample as VitalSample);
    collector.flush();
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!)).toEqual(sharedFixture);
  });

  it("copies no field that is not part of the contract, even if a caller passes one", () => {
    const { collector, sent } = setup();
    const extras = { selector: "#send", url: "/rooms/abc", userId: "u1" };
    for (const sample of sharedFixture.samples)
      collector.add({ ...sample, ...extras } as unknown as VitalSample);
    collector.flush();
    const body = sent[0]!;
    for (const leak of ["selector", "#send", "/rooms/abc", "userId", "u1"])
      expect(body).not.toContain(leak);
    expect(JSON.parse(body)).toEqual(sharedFixture);
  });
});

describe("E3 sample normalization", () => {
  it("drops non-finite values and clamps to the API ranges", () => {
    expect(normalizeSample(ack(Number.NaN))).toBeUndefined();
    expect(normalizeSample(ack(Infinity))).toBeUndefined();
    expect(normalizeSample(ack(-5))).toEqual({ ...ack(), value: 0 });
    expect(normalizeSample(ack(1e9))).toEqual({ ...ack(), value: 60_000 });
    expect(normalizeSample({ metric: "cls", value: 99, page: "room" })).toEqual(
      {
        metric: "cls",
        value: 10,
        page: "room",
      },
    );
  });

  it("rounds to 0.1 ms and to 4 decimals for scores", () => {
    expect(normalizeSample(ack(63.449))).toEqual({ ...ack(), value: 63.4 });
    expect(
      normalizeSample({ metric: "cls", value: 0.123456, page: "room" }),
    ).toEqual({
      metric: "cls",
      value: 0.1235,
      page: "room",
    });
  });

  it("treats a missing INP phase as 0 instead of dropping the interaction", () => {
    const result = normalizeSample({
      metric: "inp",
      value: 120,
      page: "room",
      target: "other",
      inputDelay: Number.NaN,
      processing: 40,
      presentation: 80,
    });
    expect(result).toMatchObject({
      inputDelay: 0,
      processing: 40,
      presentation: 80,
    });
  });
});

describe("E3 collector limits", () => {
  it("sends nothing until flushed", () => {
    const { collector, sent } = setup();
    collector.add(ack());
    expect(sent).toEqual([]);
  });

  it("flushes by itself when a request is full and never exceeds the sample cap per request", () => {
    const { collector, sent } = setup();
    for (let index = 0; index < limits.maxSamplesPerRequest; index += 1)
      collector.add(ack(index));
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!).samples).toHaveLength(
      limits.maxSamplesPerRequest,
    );
  });

  it("keeps a minimum interval between requests and sends the rest on the hold timer", () => {
    const { collector, sent, timers, advance, runTimers } = setup();
    collector.add(ack(1));
    collector.flush();
    collector.add(ack(2));
    collector.flush();
    collector.flush();
    expect(sent).toHaveLength(1);
    // One timer, however often flush was asked for.
    expect(timers).toHaveLength(1);
    advance(limits.maxHoldMs);
    runTimers();
    expect(sent).toHaveLength(2);
    expect(JSON.parse(sent[1]!).samples).toEqual([{ ...ack(2) }]);
  });

  it("sends a lone sample of a tab that stays visible after the hold time", () => {
    const { collector, sent, timers, advance, runTimers } = setup();
    collector.add(ack(1));
    expect(timers.map((timer) => timer.delayMs)).toEqual([limits.maxHoldMs]);
    advance(limits.maxHoldMs);
    runTimers();
    expect(sent).toHaveLength(1);
  });

  it("an urgent flush (page hidden) skips the interval but not the request budget", () => {
    const { collector, sent } = setup();
    collector.add(ack(1));
    collector.flush(true);
    collector.add(ack(2));
    collector.flush(true);
    expect(sent).toHaveLength(2);
    for (let index = 0; index < limits.maxRequestsPerPage * 2; index += 1) {
      collector.add(ack(index));
      collector.flush(true);
    }
    expect(sent).toHaveLength(limits.maxRequestsPerPage);
  });

  it("stops after the per-page request budget", () => {
    const { collector, sent, advance } = setup();
    for (let index = 0; index < limits.maxRequestsPerPage + 5; index += 1) {
      collector.add(ack(index));
      collector.flush();
      advance(limits.minRequestIntervalMs);
    }
    expect(sent).toHaveLength(limits.maxRequestsPerPage);
  });

  it("stops accepting samples after the per-page sample budget", () => {
    const { collector, sent, advance } = setup();
    let total = 0;
    for (let index = 0; index < limits.maxSamplesPerPage + 50; index += 1) {
      collector.add(ack(index));
      if (index % limits.maxSamplesPerRequest === 0)
        advance(limits.minRequestIntervalMs);
    }
    collector.flush();
    for (const body of sent) total += JSON.parse(body).samples.length;
    expect(total).toBeLessThanOrEqual(limits.maxSamplesPerPage);
  });

  it("never sends a body above the byte cap", () => {
    const { collector, sent, advance, runTimers } = setup();
    for (let index = 0; index < 400; index += 1) {
      collector.add({
        metric: "inp",
        value: 123456.789,
        page: "room_list",
        target: "text_input",
        inputDelay: 12345.6,
        processing: 12345.6,
        presentation: 12345.6,
      });
      advance(limits.minRequestIntervalMs);
      runTimers();
    }
    collector.flush();
    expect(sent.length).toBeGreaterThan(0);
    for (const body of sent)
      expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(
        limits.maxBodyBytes,
      );
  });
});
