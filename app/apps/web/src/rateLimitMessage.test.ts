import { describe, expect, it } from "vitest";
import { rateLimitMessage, retryAfterSeconds } from "./rateLimitMessage";

const limited = (
  retryAfter?: string,
): Pick<Response, "status" | "headers"> => ({
  status: 429,
  headers: new Headers(
    retryAfter === undefined ? {} : { "Retry-After": retryAfter },
  ),
});

describe("rate limit notice", () => {
  it("states the wait in seconds, minutes and hours", () => {
    expect(rateLimitMessage(limited("7"))).toBe(
      "요청이 너무 많습니다. 7초 뒤에 다시 시도해 주세요",
    );
    expect(rateLimitMessage(limited("61"))).toBe(
      "요청이 너무 많습니다. 2분 뒤에 다시 시도해 주세요",
    );
    expect(rateLimitMessage(limited("3600"))).toBe(
      "요청이 너무 많습니다. 1시간 뒤에 다시 시도해 주세요",
    );
  });

  it("reads an HTTP date and falls back when the header is missing or unreadable", () => {
    const now = Date.parse("2026-12-02T00:00:00Z");
    expect(retryAfterSeconds("Wed, 02 Dec 2026 00:00:30 GMT", now)).toBe(30);
    expect(
      retryAfterSeconds("Wed, 02 Dec 2026 00:00:30 GMT", now + 60_000),
    ).toBe(0);
    expect(rateLimitMessage(limited(), now)).toBe(
      "요청이 너무 많습니다. 잠시 뒤에 다시 시도해 주세요",
    );
    expect(rateLimitMessage(limited("soon"), now)).toBe(
      "요청이 너무 많습니다. 잠시 뒤에 다시 시도해 주세요",
    );
  });

  it("ignores other statuses", () => {
    expect(
      rateLimitMessage({ status: 401, headers: new Headers() }),
    ).toBeNull();
  });
});
