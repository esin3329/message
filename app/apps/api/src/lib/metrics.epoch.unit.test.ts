import { afterEach, describe, expect, it, vi } from "vitest";
import { logger, setLogSink } from "./logger.js";
import { Metrics, startMetricsReporter } from "./metrics.js";

const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterEach(() => {
  vi.useRealTimers();
  setLogSink(undefined);
});

describe("E3: every snapshot names its epoch", () => {
  it("carries a random run id, the start time and a sequence that counts from 1", () => {
    const before = Date.now();
    const metrics = new Metrics();
    const first = metrics.snapshot();
    const second = metrics.snapshot();
    expect(first.run).toMatch(uuid);
    expect(second.run).toBe(first.run);
    expect(first.runStartedAt).toBeGreaterThanOrEqual(before);
    expect(first.runStartedAt).toBeLessThanOrEqual(Date.now());
    expect([first.seq, second.seq]).toEqual([1, 2]);
  });

  it("each process start (instance) gets its own run id", () => {
    expect(new Metrics().snapshot().run).not.toBe(new Metrics().snapshot().run);
  });

  it("reset() starts a new epoch, so cleared counters are never a decrease inside a run", () => {
    const metrics = new Metrics();
    metrics.define({ type: "counter", name: "c", unit: "count" });
    metrics.increment("c", undefined, 5);
    const before = metrics.snapshot();
    metrics.reset();
    const after = metrics.snapshot();
    expect(after.run).not.toBe(before.run);
    expect(after.seq).toBe(1);
    expect(after.runStartedAt).toBeGreaterThanOrEqual(before.runStartedAt);
  });

  it("the epoch carries nothing about a browser, user or host", () => {
    const { run, runStartedAt } = new Metrics().snapshot();
    // A random UUID and a number: no hostname, pid, address or other identifier is in them.
    expect(run).toMatch(uuid);
    expect(Number.isSafeInteger(runStartedAt)).toBe(true);
  });

  it("the periodic metrics log line has run, runStartedAt and a rising seq", () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    setLogSink((line) => lines.push(line));
    const previous = logger.level;
    logger.level = "info";
    const stop = startMetricsReporter(1000);
    vi.advanceTimersByTime(3000);
    stop();
    logger.level = previous;
    const parsed = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.event === "metrics");
    expect(parsed).toHaveLength(3);
    expect(new Set(parsed.map((line) => line.run)).size).toBe(1);
    expect(parsed[0]!.run).toMatch(uuid);
    const seqs = parsed.map((line) => line.seq as number);
    expect(seqs[1]).toBe(seqs[0]! + 1);
    expect(seqs[2]).toBe(seqs[1]! + 1);
    expect(typeof parsed[0]!.runStartedAt).toBe("number");
  });
});
