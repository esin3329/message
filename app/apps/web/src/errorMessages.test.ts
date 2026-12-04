import { describe, expect, it } from "vitest";
import {
  ApiRequestError,
  errorCode,
  errorCodeOf,
  errorMessage,
  messageForCode,
  requestError,
} from "./errorMessages";

const envelope = (code: string, status: number, headers?: HeadersInit) =>
  Response.json({ error: { code, message: "서버 문구" } }, { status, headers });

describe("errorCodeOf", () => {
  it("reads the code of the documented error envelope", async () => {
    expect(await errorCodeOf(envelope("ROOM_FORBIDDEN", 403))).toBe(
      "ROOM_FORBIDDEN",
    );
  });

  it("derives a code from the status when the body is not the envelope", async () => {
    expect(await errorCodeOf(new Response("<html>", { status: 502 }))).toBe(
      "INTERNAL_ERROR",
    );
    expect(await errorCodeOf(new Response("{}", { status: 401 }))).toBe(
      "UNAUTHENTICATED",
    );
    expect(await errorCodeOf(new Response("", { status: 418 }))).toBe(
      "UNKNOWN",
    );
  });
});

describe("requestError", () => {
  it("never shows the server's wording, only the mapped sentence", async () => {
    const error = await requestError(envelope("USERNAME_TAKEN", 409));
    expect(error).toBeInstanceOf(ApiRequestError);
    expect(error.code).toBe("USERNAME_TAKEN");
    expect(error.message).toBe("이미 사용 중인 사용자명입니다");
  });

  it("keeps the wait time of a 429", async () => {
    const error = await requestError(
      envelope("RATE_LIMITED", 429, { "Retry-After": "30" }),
    );
    expect(error.code).toBe("RATE_LIMITED");
    expect(error.message).toContain("30초");
  });
});

describe("errorMessage", () => {
  it("maps a failed fetch (TypeError) to the network sentence", () => {
    expect(errorMessage(new TypeError("Failed to fetch"))).toBe(
      messageForCode("NETWORK_ERROR"),
    );
  });

  it("maps a timeout to the timeout sentence", () => {
    expect(errorMessage(new DOMException("timed out", "TimeoutError"))).toBe(
      messageForCode("TIMEOUT"),
    );
  });

  it("gives every documented server code its own sentence", () => {
    const codes = [
      "INVALID_INPUT",
      "INVALID_CURSOR",
      "UNAUTHENTICATED",
      "INVALID_CREDENTIALS",
      "INVALID_SESSION",
      "SESSION_REUSED",
      "USERNAME_TAKEN",
      "ROOM_NOT_FOUND",
      "ROOM_FORBIDDEN",
      "ROOM_OWNER_ONLY",
      "RATE_LIMITED",
      "CLIENT_ID_CONFLICT",
      "SESSION_SETUP_PENDING",
      "INTERNAL_ERROR",
    ];
    for (const code of codes)
      expect(messageForCode(code), code).not.toBe(messageForCode("UNKNOWN"));
  });

  it("does not leak the text of an unexpected error", () => {
    expect(errorMessage(new Error("TypeError: x is undefined in foo.ts"))).toBe(
      messageForCode("UNKNOWN"),
    );
    expect(errorCode(new Error("x"))).toBeNull();
  });
});
