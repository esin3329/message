import { describe, expect, it } from "vitest";
import { serializeError } from "./logger.js";
import { Metrics } from "./metrics.js";

describe("Metrics", () => {
  it("keys series by name and sorted labels", () => {
    const metrics = new Metrics();
    metrics.increment("auth.failures", { source: "http", code: "A" });
    metrics.increment("auth.failures", { code: "A", source: "http" });
    metrics.increment("auth.failures", { source: "http", code: "B" });
    expect(metrics.snapshot().counters).toEqual({
      "auth.failures{code=A,source=http}": 2,
      "auth.failures{code=B,source=http}": 1,
    });
  });

  it("keeps cumulative buckets and a per-snapshot maximum for durations", () => {
    const metrics = new Metrics();
    for (const value of [3, 30, 700]) metrics.observe("latency", value);
    const first = metrics.snapshot().histograms.latency;
    expect(first).toMatchObject({ count: 3, sumMs: 733, maxMs: 700 });
    expect(first.buckets).toMatchObject({
      "5": 1,
      "50": 2,
      "1000": 3,
      "+Inf": 3,
    });
    metrics.observe("latency", 8);
    const second = metrics.snapshot().histograms.latency;
    expect(second).toMatchObject({ count: 4, maxMs: 8 });
  });

  it("reads gauges when the snapshot is taken", () => {
    const metrics = new Metrics();
    let connections = 1;
    metrics.gauge("socket.connections", () => connections);
    connections = 4;
    expect(metrics.snapshot().gauges["socket.connections"]).toBe(4);
  });

  it("stops creating series past the cap and reports how many it dropped", () => {
    const metrics = new Metrics();
    for (let index = 0; index < 600; index += 1)
      metrics.increment("unbounded", { id: String(index) });
    const { counters } = metrics.snapshot();
    expect(Object.keys(counters).length).toBe(501);
    expect(counters["metrics.dropped_series"]).toBe(100);
  });
});

describe("serializeError", () => {
  it("keeps only the first line of a Prisma error and drops its stack", () => {
    const error = new Error(
      'Invalid `prisma.message.create()` invocation:\n{ data: { text: "private words" } }',
    );
    error.name = "PrismaClientValidationError";
    const serialized = serializeError(error);
    expect(JSON.stringify(serialized)).not.toContain("private words");
    expect(serialized.message).toBe(
      "Invalid `prisma.message.create()` invocation:",
    );
    expect(serialized).not.toHaveProperty("stack");
  });

  it("keeps message and stack of other errors", () => {
    const serialized = serializeError(new TypeError("boom"));
    expect(serialized).toMatchObject({ type: "TypeError", message: "boom" });
    expect(serialized.stack).toEqual(expect.any(String));
  });
});
