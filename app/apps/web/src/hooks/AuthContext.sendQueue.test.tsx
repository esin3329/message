import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authSession } from "../authSession";
import {
  clearSendQueue,
  enqueueMessage,
  getSendQueueState,
} from "../sendQueue";
import { AuthProvider, useAuth } from "./AuthContext";

vi.mock("../socket", () => ({
  connectSocket: vi.fn(),
  disconnectSocket: vi.fn(),
  refreshSocketAuth: vi.fn(),
  getSocket: vi.fn(() => null),
}));

const users: Record<string, { id: string; username: string }> = {
  alice: { id: "u1", username: "alice" },
  bob: { id: "u2", username: "bob" },
};

function Probe() {
  const { login, logout } = useAuth();
  return (
    <main>
      {Object.keys(users).map((username) => (
        <button
          key={username}
          type="button"
          onClick={() =>
            void login({ username, password: "correct-horse-battery" })
          }
        >
          {username}로 로그인
        </button>
      ))}
      <button type="button" onClick={() => void logout()}>
        로그아웃
      </button>
    </main>
  );
}

// B1: the send queue lives outside React auth state. Only an explicit logout or another user
// signing in may empty it; the same user signing in again (re-login dialog) keeps it.
describe("AuthProvider and the send queue", () => {
  const queryClient = new QueryClient();

  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input), "http://localhost").pathname;
        if (path === "/api/auth/login") {
          const body = JSON.parse(String(init?.body)) as { username: string };
          return Promise.resolve(
            Response.json({
              accessToken: `access-${body.username}`,
              expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
              user: users[body.username],
            }),
          );
        }
        if (path === "/api/auth/logout")
          return Promise.resolve(new Response(null, { status: 204 }));
        return Promise.resolve(
          Response.json(
            { error: { code: "INVALID_SESSION", message: "x" } },
            { status: 401 },
          ),
        );
      }),
    );
  });
  afterEach(() => {
    cleanup();
    authSession.forget();
    queryClient.clear();
    clearSendQueue();
    vi.unstubAllGlobals();
  });

  async function signIn(name: string): Promise<void> {
    fireEvent.click(screen.getByRole("button", { name: `${name}로 로그인` }));
    // login() resolves after the dynamic socket import; give it a few ticks.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }

  it("keeps queued text for the same user, drops it for another user, and clears it on logout", async () => {
    render(
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => screen.getByRole("button", { name: "alice로 로그인" }));
    await signIn("alice");
    enqueueMessage({ roomId: "room-1", userId: "u1", text: "대기 중" });

    await signIn("alice");
    expect(getSendQueueState().items.map((item) => item.text)).toEqual([
      "대기 중",
    ]);

    await signIn("bob");
    expect(getSendQueueState().items).toHaveLength(0);

    enqueueMessage({ roomId: "room-1", userId: "u2", text: "밥의 메시지" });
    fireEvent.click(screen.getByRole("button", { name: "로그아웃" }));
    await waitFor(() => expect(getSendQueueState().items).toHaveLength(0));
  });
});
