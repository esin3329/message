// Pure rules for access-token refresh (A1/A2). Kept free of timers and I/O so the tables in
// the design document can be checked one row at a time.

// One refresh request may take this long before it is aborted.
export const refreshTimeoutMs = 8_000;
// Waits after a failed attempt: the 1st retry follows 0.5 s later, the 2nd 2 s later, and so on.
// Later retries keep the last value.
export const retryBackoffMs = [500, 2_000, 4_000, 8_000, 16_000, 32_000];
export const retryJitter = 0.2;
// The server accepts a replayed refresh token for 120 s after it rotated it, and a rotation can
// only have happened after the first request was sent (t0). No request is started later than
// t0 + 115 s so that the last one still lands inside the window.
export const retryDeadlineMs = 115_000;
// Refresh this long before the access token expires.
export const refreshLeadMs = 60_000;
// Returning to a tab (visible, pageshow, online) refreshes at once when the token has this
// little time left.
export const wakeThresholdMs = 120_000;

export type RefreshFailure =
  | { kind: "network" }
  | { kind: "timeout" }
  | { kind: "http"; status: number; retryAfterMs?: number };

export type FailureClass = "rejected" | "retryable";

// 401 and 403 (INVALID_SESSION, SESSION_REUSED, ORIGIN_REJECTED) mean the server refuses this
// session. Everything else may be a passing fault, so it must not end the session: network
// errors, timeouts, 5xx, 429, and any unexpected status.
export function classifyRefreshFailure(failure: RefreshFailure): FailureClass {
  if (failure.kind !== "http") return "retryable";
  return failure.status === 401 || failure.status === 403
    ? "rejected"
    : "retryable";
}

// Retry-After is either a number of seconds or an HTTP date.
export function parseRetryAfter(
  header: string | null,
  now: number,
): number | undefined {
  if (!header) return undefined;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

// Delay before the next attempt, or null when it would start after t0 + 115 s.
// `failedAttempts` counts attempts that have failed so far (at least 1).
export function nextRetryDelay(input: {
  failedAttempts: number;
  startedAt: number;
  now: number;
  retryAfterMs?: number;
  random: () => number;
}): number | null {
  const base =
    retryBackoffMs[
      Math.min(input.failedAttempts - 1, retryBackoffMs.length - 1)
    ]!;
  const delay =
    input.retryAfterMs ??
    Math.round(base * (1 + (input.random() * 2 - 1) * retryJitter));
  return input.now + delay > input.startedAt + retryDeadlineMs ? null : delay;
}
