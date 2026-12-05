// F4: how each message row is drawn relative to its neighbours — date dividers where the local
// calendar day changes, and no avatar/name for a message that continues the sender's run.
//
// The result is a property of a row, not an extra list row. The room list is virtualised and its
// `firstItemIndex` bookkeeping counts one row per prepended message; a divider that were a row of
// its own would also appear and disappear every time an older page lands and shift the viewport.
//
// Where a divider lives matters for the same reason. When an older page is prepended, the message
// that was the oldest loaded row gets a neighbour above it. If its own date divider sat above it,
// the divider would vanish with that page and the row would shrink under the reader's eyes (measured
// in Chrome: a 16 px jump at the seam). So a day change is drawn *below* the last message of the
// earlier day: the seam row keeps its height. The first message of the whole history, which has no
// earlier day, carries its own divider on top, and so does a message that follows a marker row.

// A message follows the previous one of the same sender when at most this long separates them.
export const continuationWindowMs = 5 * 60 * 1000;

export type MessageLayout = {
  // Draw this message's own date above it: the first message of the whole history, or the first
  // message after a marker row when the day changed across it.
  dayHeader: boolean;
  // Draw a date divider below this message: the next message belongs to a later local day. The
  // value is that next message's time.
  dayBreakAfter: string | null;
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
// `historyStart` says that nothing older exists, so the first loaded message opens the history.
// Entries for non-message rows are null.
export function layoutMessages(
  rows: readonly LayoutInput[],
  { historyStart }: { historyStart: boolean },
): (MessageLayout | null)[] {
  const layouts: (MessageLayout | null)[] = rows.map(() => null);
  let previous: {
    index: number;
    senderId: string;
    time: number;
    day: string;
  } | null = null;
  let markerSince = false;
  rows.forEach((row, index) => {
    if (row.kind !== "message" || !row.message) {
      markerSince = true;
      return;
    }
    const date = new Date(row.message.createdAt);
    const time = date.getTime();
    // An unparsable time cannot be placed on a day, so it never groups with a neighbour.
    const day = Number.isNaN(time) ? "invalid" : dayKey(date);
    const dayChanged = previous !== null && previous.day !== day;
    const layout: MessageLayout = {
      dayHeader: previous === null ? historyStart : dayChanged && markerSince,
      dayBreakAfter: null,
      continued:
        previous !== null &&
        !markerSince &&
        !dayChanged &&
        day !== "invalid" &&
        previous.senderId === row.message.senderId &&
        Math.abs(time - previous.time) <= continuationWindowMs,
    };
    layouts[index] = layout;
    if (previous !== null && dayChanged && !markerSince)
      layouts[previous.index]!.dayBreakAfter = row.message.createdAt;
    previous = { index, senderId: row.message.senderId, time, day };
    markerSince = false;
  });
  return layouts;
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
