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
const whole = { historyStart: true };
const partial = { historyStart: false };

describe("layoutMessages: dates (F4)", () => {
  it("draws a day change below the last message of the earlier day, not above the later one", () => {
    const result = layoutMessages(
      [
        msg("a", at(24, 23, 58)),
        msg("b", at(24, 23, 59)),
        msg("b", at(25, 0, 1)),
      ],
      whole,
    );
    expect(result.map((item) => item?.dayBreakAfter)).toEqual([
      null,
      at(25, 0, 1),
      null,
    ]);
    // Nothing above the later day's first message: its row must not change when an older page
    // is prepended.
    expect(result.map((item) => item?.dayHeader)).toEqual([true, false, false]);
  });

  it("gives the first loaded message a date only when it is the start of the whole history", () => {
    const rows = [msg("a", at(25, 10, 0)), msg("a", at(25, 10, 1))];
    expect(layoutMessages(rows, whole)[0]?.dayHeader).toBe(true);
    expect(layoutMessages(rows, partial)[0]?.dayHeader).toBe(false);
  });

  it("keeps the oldest loaded row unchanged when an older page of the same or an earlier day is prepended", () => {
    const loaded = [msg("a", at(25, 10, 0)), msg("b", at(25, 10, 1))];
    const olderSameDay = [msg("c", at(25, 9, 0)), ...loaded];
    const olderEarlierDay = [msg("c", at(24, 9, 0)), ...loaded];
    const before = layoutMessages(loaded, partial)[0];
    // Only the break *below* the new rows differs; the row that was oldest keeps its dividers.
    const sameDay = layoutMessages(olderSameDay, partial)[1];
    const earlierDay = layoutMessages(olderEarlierDay, partial)[1];
    expect(sameDay?.dayHeader).toBe(before?.dayHeader);
    expect(sameDay?.dayBreakAfter).toBe(before?.dayBreakAfter);
    expect(earlierDay?.dayHeader).toBe(before?.dayHeader);
    expect(earlierDay?.dayBreakAfter).toBe(before?.dayBreakAfter);
    // The earlier day's break is drawn by the new row above it.
    expect(layoutMessages(olderEarlierDay, partial)[0]?.dayBreakAfter).toBe(
      at(25, 10, 0),
    );
  });

  it("puts the date above the first message after a marker when the day changed across it", () => {
    const result = layoutMessages(
      [msg("a", at(24, 10, 0)), marker, msg("a", at(25, 10, 0))],
      partial,
    );
    expect(result[0]?.dayBreakAfter).toBeNull();
    expect(result[2]?.dayHeader).toBe(true);
    // The same day across a marker needs no date.
    expect(
      layoutMessages(
        [msg("a", at(25, 10, 0)), marker, msg("a", at(25, 10, 1))],
        partial,
      )[2]?.dayHeader,
    ).toBe(false);
  });
});

describe("layoutMessages: runs (F4)", () => {
  it("continues a sender's run within five minutes, but not past the window or another sender", () => {
    const start = new Date(2026, 10, 25, 10, 0, 0).getTime();
    const iso = (offsetMs: number): string =>
      new Date(start + offsetMs).toISOString();
    const result = layoutMessages(
      [
        msg("a", iso(0)),
        msg("a", iso(continuationWindowMs)),
        msg("a", iso(continuationWindowMs * 2 + 1)),
        msg("b", iso(continuationWindowMs * 2 + 2)),
        msg("a", iso(continuationWindowMs * 2 + 3)),
      ],
      partial,
    );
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
    expect(
      layoutMessages(rows, partial).map((item) => item?.continued),
    ).toEqual([false, true, true, true]);
  });

  it("does not continue across midnight even inside the window", () => {
    const result = layoutMessages(
      [msg("a", at(24, 23, 58)), msg("a", at(25, 0, 1))],
      whole,
    );
    expect(result[1]?.continued).toBe(false);
  });

  it("ends a run at a marker row", () => {
    const result = layoutMessages(
      [msg("a", at(25, 10, 0)), marker, msg("a", at(25, 10, 1))],
      partial,
    );
    expect(result.map((item) => item?.continued)).toEqual([
      false,
      undefined,
      false,
    ]);
    expect(result[1]).toBeNull();
  });

  it("never groups a message whose time does not parse", () => {
    const result = layoutMessages(
      [msg("a", "not a date"), msg("a", "not a date"), msg("a", at(25, 10, 0))],
      partial,
    );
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
