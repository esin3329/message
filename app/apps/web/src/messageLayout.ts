// F4: how each message row is drawn relative to its neighbours — a date divider where the local
// calendar day changes, and no avatar/name for a message that continues the sender's run.
//
// The result is a property of a row, not an extra list row. The room list is virtualised and its
// `firstItemIndex` bookkeeping counts one row per prepended message; a divider that were a row of
// its own would also appear and disappear above the oldest loaded message every time an older page
// lands, and that would shift the viewport. Rendering it inside the message row keeps the row count
// equal to the message count.

// A message follows the previous one of the same sender when at most this long separates them.
export const continuationWindowMs = 5 * 60 * 1000;

export type MessageLayout = {
  // The first loaded message of a calendar day (local time): draw the date divider above it.
  dayStart: boolean;
  // Same sender as the previous message, same day, within the window, and no marker between
  // them: draw the bubble without avatar and name.
  continued: boolean;
};

type LayoutInput = {
  kind: string;
  message?: { senderId: string; createdAt: string };
};

function dayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

// Rows arrive in display order. Non-message rows (the history boundary, the unread divider) are
// skipped for date purposes but end a run: after a marker the next message shows its sender again.
// Entries for non-message rows are null.
export function layoutMessages(
  rows: readonly LayoutInput[],
): (MessageLayout | null)[] {
  let previous: { senderId: string; time: number; day: string } | null = null;
  let markerSince = false;
  return rows.map((row) => {
    if (row.kind !== "message" || !row.message) {
      markerSince = true;
      return null;
    }
    const date = new Date(row.message.createdAt);
    const time = date.getTime();
    // An unparsable time cannot be placed on a day, so it never groups with a neighbour.
    const day = Number.isNaN(time) ? "invalid" : dayKey(date);
    const dayStart = previous === null || previous.day !== day;
    const continued =
      previous !== null &&
      !markerSince &&
      !dayStart &&
      day !== "invalid" &&
      previous.senderId === row.message.senderId &&
      Math.abs(time - previous.time) <= continuationWindowMs;
    previous = { senderId: row.message.senderId, time, day };
    markerSince = false;
    return { dayStart, continued };
  });
}

// ICU writes the weekday without brackets ("… 25일 수"); the label wants "… 25일 (수)".
const dayFormat = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric",
  month: "long",
  day: "numeric",
});
const weekdayFormat = new Intl.DateTimeFormat("ko-KR", { weekday: "short" });
const fullTimeFormat = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "full",
  timeStyle: "medium",
});

// "2026년 11월 25일 (수)"; null for a time that does not parse.
export function formatDayLabel(createdAt: string): string | null {
  const date = new Date(createdAt);
  return Number.isNaN(date.getTime())
    ? null
    : `${dayFormat.format(date)} (${weekdayFormat.format(date)})`;
}

// Full date and time, for the tooltip of the clock time; undefined when it does not parse.
export function formatFullTime(createdAt: string): string | undefined {
  const date = new Date(createdAt);
  return Number.isNaN(date.getTime()) ? undefined : fullTimeFormat.format(date);
}
