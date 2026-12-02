import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authSession } from "../authSession";
import { AuthProvider, useAuth } from "./AuthContext";

vi.mock("../socket", () => ({
  connectSocket: vi.fn(),
  disconnectSocket: vi.fn(),
  refreshSocketAuth: vi.fn(),
  getSocket: vi.fn(() => null),
}));

const second = 1000;
const alice = { id: "u1", username: "alice" };

function Probe() {
  const { user, ready, sessionHealth, endedReason, login } = useAuth();
  return (
    <main>
      <p data-testid="state">
        {ready ? "ready" : "loading"}|{user?.username ?? "-"}|{sessionHealth}|
        {endedReason ?? "-"}
      </p>
      <textarea aria-label="draft" />
      <button
        type="button"
        onClick={() =>
          void login({ username: "alice", password: "correct-horse-battery" })
        }
      >
        시작
      </button>
    </main>
  );
}

const state = (): string => screen.getByTestId("state").textContent ?? "";
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

describe("AuthProvider: long outage keeps the screen and asks for a new login", () => {
  const queryClient = new QueryClient();
  let refreshBehaviour: (signal: AbortSignal) => Promise<Response>;
  let logins = 0;

  beforeEach(() => {
    logins = 0;
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-02T09:00:00Z"));
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input), "http://localhost").pathname;
        if (path === "/api/auth/login") {
          logins += 1;
          return Promise.resolve(
            Response.json({
              accessToken: `access-${logins}`,
              // The first login is due for refresh at once, so the outage starts right after it.
              expiresAt: new Date(
                Date.now() + (logins === 1 ? 60 : 15 * 60) * second,
              ).toISOString(),
              user: alice,
            }),
          );
        }
        if (path === "/api/auth/refresh")
          return refreshBehaviour(init!.signal!);
        return Promise.resolve(new Response("{}", { status: 404 }));
      }),
    );
  });
  afterEach(() => {
    cleanup();
    authSession.forget();
    queryClient.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("keeps the user, the cache and the typed text, then signs in again in place", async () => {
    const outageEndsAt = Date.now() + 130 * second;
    // Before the restore finds a cookie: none. Then every refresh hangs until aborted, and after
    // the outage the server answers that the session is gone.
    refreshBehaviour = (signal) =>
      Date.now() < outageEndsAt
        ? new Promise((_resolve, reject) =>
            signal.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            ),
          )
        : Promise.resolve(
            Response.json(
              { error: { code: "SESSION_REUSED", message: "x" } },
              { status: 401 },
            ),
          );
    render(
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </QueryClientProvider>,
    );
    await advance(0);
    // The restore attempt hangs too; let it time out once, then it is simply logged out.
    await advance(8 * second);
    expect(state()).toBe("ready|-|ok|-");

    fireEvent.click(screen.getByRole("button", { name: "시작" }));
    await advance(0);
    expect(state()).toContain("alice");
    queryClient.setQueryData(["rooms"], [{ id: "r1" }]);
    fireEvent.change(screen.getByLabelText("draft"), {
      target: { value: "작성 중인 메시지" },
    });

    // The refresh at t0 hangs and retries until t0 + 115 s: degraded, then stalled, never out.
    await advance(10 * second);
    expect(state()).toBe("ready|alice|degraded|-");
    await advance(115 * second);
    expect(state()).toBe("ready|alice|stalled|-");
    expect(screen.queryByText(/연결이 오래 끊겨/)).toBeNull();

    // The network is back after 130 s, but the server already rotated the token away.
    await advance(10 * second);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(
      screen.getByText(/연결이 오래 끊겨 다시 로그인이 필요합니다/),
    ).toBeTruthy();
    expect(state()).toContain("alice");
    expect(state()).toBe("ready|alice|ok|-");
    expect((screen.getByLabelText("draft") as HTMLTextAreaElement).value).toBe(
      "작성 중인 메시지",
    );
    expect(queryClient.getQueryData(["rooms"])).toEqual([{ id: "r1" }]);

    // Signing in again from the dialog keeps the cache for the same user.
    fireEvent.change(screen.getByLabelText("비밀번호"), {
      target: { value: "correct-horse-battery" },
    });
    await act(async () => {
      fireEvent.submit(
        screen.getByLabelText("비밀번호").closest("form") as HTMLFormElement,
      );
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.queryByText(/연결이 오래 끊겨/)).toBeNull();
    expect(queryClient.getQueryData(["rooms"])).toEqual([{ id: "r1" }]);
    expect((screen.getByLabelText("draft") as HTMLTextAreaElement).value).toBe(
      "작성 중인 메시지",
    );
  });

  it("a refused refresh signs out and marks the session as expired", async () => {
    refreshBehaviour = () =>
      Promise.resolve(
        Response.json(
          { error: { code: "INVALID_SESSION", message: "x" } },
          { status: 401 },
        ),
      );
    render(
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </QueryClientProvider>,
    );
    await advance(0);
    fireEvent.click(screen.getByRole("button", { name: "시작" }));
    await advance(0);
    // The login is due for refresh at once and the server refuses it.
    await advance(10);
    expect(state()).toBe("ready|-|ok|expired");
    expect(screen.queryByText(/연결이 오래 끊겨/)).toBeNull();
  });
});
