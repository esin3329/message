// D1: turns a 429 response into the user-facing wait notice. `Retry-After` is either a number of
// seconds or an HTTP date (MDN); anything unreadable falls back to a generic wait notice.
export function retryAfterSeconds(
  header: string | null,
  now: number = Date.now(),
): number | null {
  if (header === null || header.trim() === "") return null;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Number(value);
  const date = Date.parse(value);
  return Number.isNaN(date)
    ? null
    : Math.max(0, Math.ceil((date - now) / 1000));
}

export function waitMessage(seconds: number | null): string {
  if (seconds === null || seconds < 1) return "잠시 뒤에 다시 시도해 주세요";
  if (seconds < 60) return `${seconds}초 뒤에 다시 시도해 주세요`;
  if (seconds < 3600)
    return `${Math.ceil(seconds / 60)}분 뒤에 다시 시도해 주세요`;
  return `${Math.ceil(seconds / 3600)}시간 뒤에 다시 시도해 주세요`;
}

// Returns the notice for a 429 response, or null for any other status.
export function rateLimitMessage(
  response: Pick<Response, "status" | "headers">,
  now: number = Date.now(),
): string | null {
  if (response.status !== 429) return null;
  return `요청이 너무 많습니다. ${waitMessage(retryAfterSeconds(response.headers.get("Retry-After"), now))}`;
}
