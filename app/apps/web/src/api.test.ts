import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, RefreshUnavailableError } from "./api";
import { authSession } from "./authSession";
import type { User } from "./types";

const authorizationOf = (call: unknown[]): string | null =>
  new Headers((call[1] as RequestInit).headers).get("Authorization");

describe("api fetch wrapper: 401 -> refresh -> one retry", () => {
  const fetchMock = vi.fn<typeof fetch>();
  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    authSession.signIn({ id: "u1", username: "alice" } as User, {
      accessToken: "old",
      expiresAt: Date.now() + 15 * 60_000,
    });
  });
  afterEach(() => {
    authSession.forget();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    fetchMock.mockReset();
  });

  it("retries the original request once with the refreshed token", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response("{}", { status: 401 }))
      .mockResolvedValueOnce(Response.json([]));
    vi.spyOn(authSession, "recoverFromUnauthorized").mockResolvedValue({
      status: "ok",
      session: { accessToken: "new", expiresAt: Date.now() + 900_000 },
    });

    const response = await api.api.rooms.$get({ query: {} });
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(authorizationOf(fetchMock.mock.calls[0]!)).toBe("Bearer old");
    expect(authorizationOf(fetchMock.mock.calls[1]!)).toBe("Bearer new");
    expect(authSession.recoverFromUnauthorized).toHaveBeenCalledWith("old");
  });

  it("does not retry a second time when the retry is also refused", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 401 }));
    vi.spyOn(authSession, "recoverFromUnauthorized").mockResolvedValue({
      status: "ok",
      session: { accessToken: "new", expiresAt: Date.now() + 900_000 },
    });
    const response = await api.api.rooms.$get({ query: {} });
    expect(response.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("hands the 401 back when the server refused the session", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 401 }));
    vi.spyOn(authSession, "recoverFromUnauthorized").mockResolvedValue({
      status: "rejected",
      reason: "expired",
    });
    const response = await api.api.rooms.$get({ query: {} });
    expect(response.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("raises a retryable error when refresh is temporarily unavailable", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 401 }));
    vi.spyOn(authSession, "recoverFromUnauthorized").mockResolvedValue({
      status: "unavailable",
    });
    await expect(api.api.rooms.$get({ query: {} })).rejects.toBeInstanceOf(
      RefreshUnavailableError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("leaves the auth endpoints' own 401 alone", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 401 }));
    const recover = vi.spyOn(authSession, "recoverFromUnauthorized");
    const response = await api.api.auth.login.$post({
      json: { username: "alice", password: "wrong-password-123" },
    });
    expect(response.status).toBe(401);
    expect(recover).not.toHaveBeenCalled();
  });
});
