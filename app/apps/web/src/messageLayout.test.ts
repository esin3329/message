import { describe, expect, it } from "vitest";
import {
  continuationWindowMs,
  formatDayLabel,
  layoutMessages,
} from "./messageLayout";

// Local-time constructors: the rules follow the viewer's calendar day, whatever TZ runs the test.
const at = (day: number, hour: number, minute: number, second = 0): string =>
  new Date(2026, 10, day, hour, minute, second).toISOString();
const msg = (senderId: string, createdAt: string) =>
  ({ kind: "message", message: { senderId, createdAt } }) as const;
const marker = { kind: "unread" } as const;

describe("layoutMessages (F4)", () => {
  it("opens a date divider at the first loaded message and where the local day changes", () => {
    const result = layoutMessages([
      msg("a", at(24, 23, 58)),
      msg("b", at(24, 23, 59)),
      msg("b", at(25, 0, 1)),
    ]);
    expect(result.map((item) => item?.dayStart)).toEqual([true, false, true]);
  });

  it("continues a sender's run within five minutes, but not past the window or another sender", () => {
    const start = new Date(2026, 10, 25, 10, 0, 0).getTime();
    const iso = (offsetMs: number): string =>
      new Date(start + offsetMs).toISOString();
    const result = layoutMessages([
      msg("a", iso(0)),
      msg("a", iso(continuationWindowMs)),
      msg("a", iso(continuationWindowMs * 2 + 1)),
      msg("b", iso(continuationWindowMs * 2 + 2)),
      msg("a", iso(continuationWindowMs * 2 + 3)),
    ]);
    expect(result.map((item) => item?.continued)).toEqual([
      false,
      true,
      false,
      false,
      false,
    ]);
  });

  it("measures the window from the previous message, so a steady chat stays one run", () => {
    const rows = [0, 4, 8, 12].map((minute) => msg("a", at(25, 10, minute)));
    expect(layoutMessages(rows).map((item) => item?.continued)).toEqual([
      false,
      true,
      true,
      true,
    ]);
  });

  it("does not continue across midnight even inside the window", () => {
    const result = layoutMessages([
      msg("a", at(24, 23, 58)),
      msg("a", at(25, 0, 1)),
    ]);
    expect(result[1]).toEqual({ dayStart: true, continued: false });
  });

  it("ends a run at a marker row but keeps the date logic across it", () => {
    const result = layoutMessages([
      msg("a", at(25, 10, 0)),
      marker,
      msg("a", at(25, 10, 1)),
    ]);
    expect(result).toEqual([
      { dayStart: true, continued: false },
      null,
      { dayStart: false, continued: false },
    ]);
  });

  it("never groups a message whose time does not parse", () => {
    const result = layoutMessages([
      msg("a", "not a date"),
      msg("a", "not a date"),
      msg("a", at(25, 10, 0)),
    ]);
    expect(result.map((item) => item?.continued)).toEqual([
      false,
      false,
      false,
    ]);
  });
});

describe("formatDayLabel", () => {
  it("writes year, month, day and weekday in Korean", () => {
    expect(formatDayLabel(at(25, 12, 0))).toBe("2026년 11월 25일 (수)");
  });

  it("gives nothing for a time that does not parse", () => {
    expect(formatDayLabel("nope")).toBeNull();
  });
});
