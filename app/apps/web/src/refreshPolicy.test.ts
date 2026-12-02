import { describe, expect, it } from "vitest";
import {
  classifyRefreshFailure,
  nextRetryDelay,
  parseRetryAfter,
  retryDeadlineMs,
  type FailureClass,
  type RefreshFailure,
} from "./refreshPolicy";

describe("classifyRefreshFailure (A2 table)", () => {
  const rows: [string, RefreshFailure, FailureClass][] = [
    [
      "401 INVALID_SESSION / SESSION_REUSED",
      { kind: "http", status: 401 },
      "rejected",
    ],
    ["403 ORIGIN_REJECTED", { kind: "http", status: 403 }, "rejected"],
    ["network error (fetch TypeError)", { kind: "network" }, "retryable"],
    ["timeout", { kind: "timeout" }, "retryable"],
    ["500", { kind: "http", status: 500 }, "retryable"],
    ["502", { kind: "http", status: 502 }, "retryable"],
    ["503", { kind: "http", status: 503 }, "retryable"],
    ["429", { kind: "http", status: 429, retryAfterMs: 3000 }, "retryable"],
    [
      "unexpected 404 never ends a session",
      { kind: "http", status: 404 },
      "retryable",
    ],
    [
      "unexpected 400 never ends a session",
      { kind: "http", status: 400 },
      "retryable",
    ],
    ["a 200 with an unusable body", { kind: "http", status: 200 }, "retryable"],
  ];
  it.each(rows)("%s", (_name, failure, expected) => {
    expect(classifyRefreshFailure(failure)).toBe(expected);
  });
});

describe("parseRetryAfter", () => {
  const now = Date.parse("2026-12-02T00:00:00Z");
  it.each([
    [null, undefined],
    ["", undefined],
    ["3", 3000],
    [" 120 ", 120_000],
    ["Wed, 02 Dec 2026 00:00:07 GMT", 7000],
    ["Tue, 01 Dec 2026 00:00:00 GMT", 0],
    ["soon", undefined],
  ])("%j -> %j", (header, expected) => {
    expect(parseRetryAfter(header, now)).toBe(expected);
  });
});

describe("nextRetryDelay", () => {
  const base = { startedAt: 0, now: 0, random: () => 0.5 };
  it("walks the 0.5, 2, 4, 8, 16, 32 s table and then repeats 32 s", () => {
    const delays = [1, 2, 3, 4, 5, 6, 7].map((failedAttempts) =>
      nextRetryDelay({ ...base, failedAttempts }),
    );
    expect(delays).toEqual([500, 2000, 4000, 8000, 16_000, 32_000, 32_000]);
  });
  it("applies ±20% jitter", () => {
    expect(
      nextRetryDelay({ ...base, failedAttempts: 3, random: () => 0 }),
    ).toBe(3200);
    expect(
      nextRetryDelay({ ...base, failedAttempts: 3, random: () => 1 }),
    ).toBe(4800);
  });
  it("follows Retry-After instead of the table", () => {
    expect(
      nextRetryDelay({ ...base, failedAttempts: 1, retryAfterMs: 7000 }),
    ).toBe(7000);
  });
  it("starts nothing after t0 + 115 s", () => {
    const at = (now: number, failedAttempts = 7) =>
      nextRetryDelay({ ...base, now, failedAttempts });
    expect(at(retryDeadlineMs - 32_000)).toBe(32_000);
    expect(at(retryDeadlineMs - 31_999)).toBeNull();
    expect(
      nextRetryDelay({
        ...base,
        now: 100_000,
        failedAttempts: 1,
        retryAfterMs: 16_000,
      }),
    ).toBeNull();
  });
});
