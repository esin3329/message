import { createServer } from "node:http";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  io as createSocketClient,
  type Socket as ClientSocket,
} from "socket.io-client";
import app from "./app.js";
import { prisma } from "./lib/db.js";
import { logger, setLogSink } from "./lib/logger.js";
import { metrics } from "./lib/metrics.js";
import { setRealtimeServer } from "./lib/realtime.js";
import type {
  ClientToServerEvents,
  ServerToClientEvents,
} from "./ws/events.js";
import { attachSocketServer } from "./ws/socket.js";

// A1: grace window for already-rotated refresh tokens. Time is driven with a fake clock that
// only replaces Date, so the SQLite driver and socket.io keep their real timers.
const runId = `grace-${Date.now()}`;
const password = "Integration-test-2026!";
const second = 1000;
let counter = 0;
const startedAt = Date.now();
let clock = startedAt;
const setClock = (offsetMs: number): void => {
  clock = startedAt + offsetMs;
  vi.setSystemTime(clock);
};

type Account = { cookie: string; accessToken: string; username: string };
const cookieOf = (response: Response): string => {
  const value = response.headers
    .get("set-cookie")
    ?.match(/refreshToken=([^;,]*)/)?.[1];
  if (!value) throw new Error("response carried no refresh cookie");
  return value;
};
const refresh = (cookieValue: string): Promise<Response> =>
  app.request("/api/auth/refresh", {
    method: "POST",
    headers: {
      Cookie: `refreshToken=${cookieValue}`,
      Origin: "http://localhost:5173",
    },
  });

async function newAccount(): Promise<Account> {
  const username = `${runId}-${counter++}`;
  const credentials = JSON.stringify({ username, password });
  const headers = { "Content-Type": "application/json" };
  const registered = await app.request("/api/auth/register", {
    method: "POST",
    headers,
    body: credentials,
  });
  expect(registered.status).toBe(201);
  const login = await app.request("/api/auth/login", {
    method: "POST",
    headers,
    body: credentials,
  });
  expect(login.status).toBe(200);
  const body = (await login.json()) as {
    accessToken: string;
    expiresAt: string;
  };
  expect(Date.parse(body.expiresAt)).toBe(
    Math.floor(clock / 1000) * 1000 + 900_000,
  );
  return { cookie: cookieOf(login), accessToken: body.accessToken, username };
}

const familyRevoked = async (username: string): Promise<boolean> => {
  const sessions = await prisma.session.findMany({
    where: { user: { username } },
    select: { revokedAt: true },
  });
  return sessions.length > 0 && sessions.every((s) => s.revokedAt !== null);
};

describe("refresh grace window (A1)", () => {
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setClock(0);
  });
  afterEach(() => setClock(0));
  afterAll(async () => {
    vi.useRealTimers();
    await prisma.user.deleteMany({
      where: { username: { startsWith: runId } },
    });
    await prisma.$disconnect();
  });

  it.each([2, 5])(
    "answers %i concurrent refreshes with the same cookie and keeps the family alive",
    async (count) => {
      const account = await newAccount();
      const responses = await Promise.all(
        Array.from({ length: count }, () => refresh(account.cookie)),
      );
      expect(responses.map((r) => r.status)).toEqual(Array(count).fill(200));
      const cookies = new Set(responses.map(cookieOf));
      expect(cookies.size).toBe(1);
      expect(cookies.has(account.cookie)).toBe(false);
      for (const response of responses) {
        const body = (await response.json()) as { accessToken: string };
        const me = await app.request("/api/auth/me", {
          headers: { Authorization: `Bearer ${body.accessToken}` },
        });
        expect(me.status).toBe(200);
      }
      expect(await familyRevoked(account.username)).toBe(false);
      // Exactly one rotation happened: the original plus a single successor.
      expect(
        await prisma.session.count({
          where: { user: { username: account.username } },
        }),
      ).toBe(2);
      const next = await refresh([...cookies][0]!);
      expect(next.status).toBe(200);
    },
  );

  it("logs a grace refresh as a fixed event without address, User-Agent or session family", async () => {
    const account = await newAccount();
    const lines: string[] = [];
    const previousLevel = logger.level;
    logger.level = "warn";
    setLogSink((line) => lines.push(line));
    metrics.reset();
    try {
      expect((await refresh(account.cookie)).status).toBe(200);
      const graceResponse = await app.request(
        "/api/auth/refresh",
        {
          method: "POST",
          headers: {
            Cookie: `refreshToken=${account.cookie}`,
            Origin: "http://localhost:5173",
            "User-Agent": "synthetic-secret-agent",
            "X-Forwarded-For": "203.0.113.99",
          },
        },
        { incoming: { socket: { remoteAddress: "203.0.113.98" } } },
      );
      expect(graceResponse.status).toBe(200);
      const familyId = (
        await prisma.session.findFirst({
          where: { user: { username: account.username } },
          select: { familyId: true },
        })
      )?.familyId;
      expect(familyId).toBeTruthy();

      const output = lines.join("");
      for (const secret of [
        "synthetic-secret-agent",
        "203.0.113.99",
        "203.0.113.98",
        familyId!,
        account.cookie,
        account.username,
      ])
        expect(output).not.toContain(secret);
      const graceLines = lines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((line) => line.event === "refresh.grace");
      expect(graceLines).toEqual([
        {
          level: "warn",
          time: expect.any(String),
          event: "refresh.grace",
          requestId: graceResponse.headers.get("X-Request-Id"),
        },
      ]);
      expect(metrics.snapshot().counters["auth.refresh_grace"]).toBe(1);
    } finally {
      logger.level = previousLevel;
      setLogSink(undefined);
    }
  });

  it("recovers a lost first response and rotates on to R3", async () => {
    const account = await newAccount();
    const lost = await refresh(account.cookie);
    const r2 = cookieOf(lost);
    const retry = await refresh(account.cookie);
    expect(retry.status).toBe(200);
    expect(cookieOf(retry)).toBe(r2);
    const next = await refresh(r2);
    expect(next.status).toBe(200);
    expect(cookieOf(next)).not.toBe(r2);
  });

  it("recovers on the first retry and at t0 + 115 s with the A2 schedule", async () => {
    const timeoutMs = 8 * second;
    // First retry: after the 8 s timeout plus the 0.5 s backoff.
    const first = await newAccount();
    const lostFirst = await refresh(first.cookie);
    setClock(timeoutMs + 500);
    const firstRetry = await refresh(first.cookie);
    expect(firstRetry.status).toBe(200);
    expect(cookieOf(firstRetry)).toBe(cookieOf(lostFirst));

    // Each retry time of the schedule (8 s timeout, then 0.5, 2, 4, 8, 16, 32 s) is the first
    // moment the network reaches the server again for some outage, so each gets its own
    // account. Requests that never reached the server do not count against the reuse caps.
    let offset = 0;
    for (const backoff of [500, 2000, 4000, 8000, 16_000, 32_000]) {
      offset += timeoutMs + backoff;
      setClock(0);
      const account = await newAccount();
      const lost = await refresh(account.cookie);
      setClock(offset);
      const retry = await refresh(account.cookie);
      expect(retry.status).toBe(200);
      expect(cookieOf(retry)).toBe(cookieOf(lost));
    }
    setClock(0);
    // First reach at t0 + 115 s: a fresh account whose only attempt was lost.
    const late = await newAccount();
    const lostLate = await refresh(late.cookie);
    setClock(115 * second);
    const recovered = await refresh(late.cookie);
    expect(recovered.status).toBe(200);
    expect(cookieOf(recovered)).toBe(cookieOf(lostLate));
  });

  it("revokes the family and disconnects its sockets when R1 returns after 121 s", async () => {
    const account = await newAccount();
    const httpServer = createServer();
    const realtime = attachSocketServer(httpServer);
    setRealtimeServer(realtime);
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(0, resolve);
    });
    let socket:
      ClientSocket<ServerToClientEvents, ClientToServerEvents> | undefined;
    try {
      const address = httpServer.address();
      if (!address || typeof address === "string")
        throw new Error("test server did not bind a TCP port");
      socket = createSocketClient<ServerToClientEvents, ClientToServerEvents>(
        `http://127.0.0.1:${address.port}`,
        {
          auth: { token: account.accessToken },
          reconnection: false,
          transports: ["websocket"],
        },
      );
      await new Promise<void>((resolve, reject) => {
        socket!.once("connect", resolve);
        socket!.once("connect_error", reject);
      });
      expect((await refresh(account.cookie)).status).toBe(200);
      setClock(121 * second);
      const reused = await refresh(account.cookie);
      expect(reused.status).toBe(401);
      expect(await reused.json()).toMatchObject({
        error: { code: "SESSION_REUSED" },
      });
      expect(await familyRevoked(account.username)).toBe(true);
      if (socket.connected)
        await new Promise<void>((resolve) =>
          socket!.once("disconnect", resolve),
        );
      expect(socket.connected).toBe(false);
    } finally {
      socket?.disconnect();
      setRealtimeServer(undefined);
      await new Promise<void>((resolve) => realtime.close(() => resolve()));
    }
  }, 15_000);

  it("revokes the third consecutive rotation that needed the grace path", async () => {
    const account = await newAccount();
    const r2 = cookieOf(await refresh(account.cookie));
    expect((await refresh(account.cookie)).status).toBe(200); // grace on R1
    const r3 = cookieOf(await refresh(r2));
    expect((await refresh(r2)).status).toBe(200); // grace on R2
    cookieOf(await refresh(r3));
    const third = await refresh(r3); // grace on R3: third consecutive
    expect(third.status).toBe(401);
    expect(await familyRevoked(account.username)).toBe(true);
  });

  it("does not count rotations without grace towards the streak", async () => {
    const account = await newAccount();
    const r2 = cookieOf(await refresh(account.cookie));
    expect((await refresh(account.cookie)).status).toBe(200); // grace on R1
    const r3 = cookieOf(await refresh(r2)); // R2 rotated without grace
    const r4 = cookieOf(await refresh(r3));
    expect((await refresh(r3)).status).toBe(200); // grace on R3, streak restarted
    expect(cookieOf(await refresh(r4))).toBeTruthy();
    expect(await familyRevoked(account.username)).toBe(false);
  });

  it("revokes when a token two steps back is presented", async () => {
    const account = await newAccount();
    const r2 = cookieOf(await refresh(account.cookie));
    cookieOf(await refresh(r2)); // R3 exists
    const twoBack = await refresh(account.cookie);
    expect(twoBack.status).toBe(401);
    expect(await familyRevoked(account.username)).toBe(true);
  });

  it("revokes on the sixth grace reuse of one token", async () => {
    const account = await newAccount();
    cookieOf(await refresh(account.cookie));
    for (let reuse = 1; reuse <= 5; reuse++)
      expect((await refresh(account.cookie)).status).toBe(200);
    const sixth = await refresh(account.cookie);
    expect(sixth.status).toBe(401);
    expect(await familyRevoked(account.username)).toBe(true);
  });

  it("does not revive a logged-out family inside the window", async () => {
    const account = await newAccount();
    cookieOf(await refresh(account.cookie));
    const r2 = cookieOf(await refresh(account.cookie));
    const logout = await app.request("/api/auth/logout", {
      method: "POST",
      headers: {
        Cookie: `refreshToken=${r2}`,
        Origin: "http://localhost:5173",
      },
    });
    expect(logout.status).toBe(204);
    const afterLogout = await refresh(account.cookie);
    expect(afterLogout.status).toBe(401);
    // The family was revoked by the logout, so the old token is a reuse, not an unknown token.
    expect(await afterLogout.json()).toMatchObject({
      error: { code: "SESSION_REUSED" },
    });
  });

  it("reports an unknown refresh token as INVALID_SESSION", async () => {
    const response = await refresh("does-not-exist");
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      error: { code: "INVALID_SESSION" },
    });
  });
});
