import { createServer } from "node:http";
import {
  afterAll,
  afterEach,
  beforeEach,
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
import { setRealtimeServer } from "./lib/realtime.js";
import type {
  Ack,
  ChatMessage,
  ClientToServerEvents,
  ServerToClientEvents,
} from "./ws/events.js";
import { attachSocketServer } from "./ws/socket.js";

// D1. Time is driven through a fake Date only, so sockets, SQLite and argon2 keep real timers.
// Every scenario uses its own usernames and peer addresses, so limiter state never leaks
// between tests (the limiters are process-wide singletons).
const runId = `rl-${Date.now()}`;
const password = "Integration-test-2026!";

type Session = { accessToken: string; cookie: string; userId: string };
type TestSocket = ClientSocket<ServerToClientEvents, ClientToServerEvents>;

function post(
  path: string,
  body: unknown,
  options: { token?: string; cookie?: string; address?: string } = {},
): Response | Promise<Response> {
  // D3: refresh and logout only answer requests from an allowed origin, as a browser sends them.
  const headers = new Headers({
    "Content-Type": "application/json",
    Origin: "http://localhost:5173",
  });
  if (options.token) headers.set("Authorization", `Bearer ${options.token}`);
  if (options.cookie) headers.set("Cookie", options.cookie);
  return app.request(
    path,
    { method: "POST", headers, body: JSON.stringify(body) },
    options.address
      ? { incoming: { socket: { remoteAddress: options.address } } }
      : undefined,
  );
}

const cookieOf = (response: Response): string => {
  const value = response.headers
    .get("set-cookie")
    ?.match(/refreshToken=([^;,]+)/)?.[1];
  if (!value) throw new Error("response did not set the refresh cookie");
  return `refreshToken=${value}`;
};

async function signUp(username: string, address: string): Promise<Session> {
  const registered = await post(
    "/api/auth/register",
    { username, password },
    { address },
  );
  expect(registered.status).toBe(201);
  return signIn(username, address);
}

async function signIn(username: string, address: string): Promise<Session> {
  const response = await post(
    "/api/auth/login",
    { username, password },
    { address },
  );
  expect(response.status).toBe(200);
  const data = (await response.json()) as {
    accessToken: string;
    user: { id: string };
  };
  return {
    accessToken: data.accessToken,
    cookie: cookieOf(response),
    userId: data.user.id,
  };
}

async function expectRateLimited(
  response: Response,
  maxRetryAfterSeconds: number,
): Promise<number> {
  expect(response.status).toBe(429);
  expect((await response.json()) as unknown).toMatchObject({
    error: { code: "RATE_LIMITED" },
  });
  const retryAfter = Number(response.headers.get("Retry-After"));
  expect(Number.isInteger(retryAfter)).toBe(true);
  expect(retryAfter).toBeGreaterThanOrEqual(1);
  expect(retryAfter).toBeLessThanOrEqual(maxRetryAfterSeconds);
  return retryAfter;
}

const advance = (ms: number): void => {
  vi.setSystemTime(Date.now() + ms);
};

describe("D1 abuse limits", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date());
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  afterAll(async () => {
    await prisma.room.deleteMany({ where: { name: { startsWith: runId } } });
    await prisma.user.deleteMany({
      where: { username: { startsWith: runId } },
    });
    await prisma.$disconnect();
  });

  it("limits POST /rooms to 10 per user per hour with Retry-After", async () => {
    const owner = await signUp(`${runId}-rooms`, "10.1.0.1");
    const other = await signUp(`${runId}-rooms-other`, "10.1.0.2");
    for (let created = 0; created < 10; created += 1) {
      const response = await post(
        "/api/rooms",
        { name: `${runId}-room-${created}` },
        { token: owner.accessToken },
      );
      expect(response.status).toBe(201);
    }
    const retryAfter = await expectRateLimited(
      await post(
        "/api/rooms",
        { name: `${runId}-room-11` },
        { token: owner.accessToken },
      ),
      3600,
    );
    // The limit is per user, and other endpoints of the limited user keep working.
    const otherRoom = await post(
      "/api/rooms",
      { name: `${runId}-room-other` },
      { token: other.accessToken },
    );
    expect(otherRoom.status).toBe(201);
    const listed = await app.request("/api/rooms", {
      headers: { Authorization: `Bearer ${owner.accessToken}` },
    });
    expect(listed.status).toBe(200);

    advance(retryAfter * 1000);
    // The 15 minute access token has expired by now; the session itself is still valid.
    const renewed = await signIn(`${runId}-rooms`, "10.1.0.1");
    const again = await post(
      "/api/rooms",
      { name: `${runId}-room-after` },
      { token: renewed.accessToken },
    );
    expect(again.status).toBe(201);
  });

  it("limits registration to 5 per address per hour", async () => {
    const address = "10.2.0.1";
    for (let account = 0; account < 5; account += 1) {
      const response = await post(
        "/api/auth/register",
        { username: `${runId}-reg${account}`, password },
        { address },
      );
      expect(response.status).toBe(201);
    }
    // Invalid input is rejected before it is counted.
    const invalid = await post(
      "/api/auth/register",
      { username: "x", password: "short" },
      { address },
    );
    expect(invalid.status).toBe(400);
    const retryAfter = await expectRateLimited(
      await post(
        "/api/auth/register",
        { username: `${runId}-reg5`, password },
        { address },
      ),
      3600,
    );
    const elsewhere = await post(
      "/api/auth/register",
      { username: `${runId}-reg-elsewhere`, password },
      { address: "10.2.0.2" },
    );
    expect(elsewhere.status).toBe(201);

    advance(retryAfter * 1000);
    const afterWindow = await post(
      "/api/auth/register",
      { username: `${runId}-reg5`, password },
      { address },
    );
    expect(afterWindow.status).toBe(201);
  });

  it("limits refresh to 10 per minute per session family", async () => {
    const account = await signUp(`${runId}-refresh`, "10.3.0.1");
    const second = await signIn(`${runId}-refresh`, "10.3.0.1");
    let cookie = account.cookie;
    for (let refreshed = 0; refreshed < 10; refreshed += 1) {
      const response = await post("/api/auth/refresh", {}, { cookie });
      expect(response.status).toBe(200);
      cookie = cookieOf(response);
    }
    const retryAfter = await expectRateLimited(
      await post("/api/auth/refresh", {}, { cookie }),
      60,
    );
    // A different family of the same user is not affected.
    const sibling = await post(
      "/api/auth/refresh",
      {},
      { cookie: second.cookie },
    );
    expect(sibling.status).toBe(200);

    advance(retryAfter * 1000);
    // The rejected request did not consume the cookie, so it still rotates after the window.
    const resumed = await post("/api/auth/refresh", {}, { cookie });
    expect(resumed.status).toBe(200);
  });

  it("limits cookie-less refresh attempts per address", async () => {
    const address = "10.3.0.9";
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await post("/api/auth/refresh", {}, { address });
      expect(response.status).toBe(401);
    }
    const retryAfter = await expectRateLimited(
      await post("/api/auth/refresh", {}, { address }),
      60,
    );
    expect(
      (await post("/api/auth/refresh", {}, { address: "10.3.0.10" })).status,
    ).toBe(401);
    advance(retryAfter * 1000);
    expect((await post("/api/auth/refresh", {}, { address })).status).toBe(401);
  });

  it("keeps the per-username-and-address login limit and adds Retry-After", async () => {
    const username = `${runId}-loginip`;
    await signUp(username, "10.4.0.1");
    // signUp already used one login attempt of this username from this address.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const response = await post(
        "/api/auth/login",
        { username, password: "Wrong-password-2026!" },
        { address: "10.4.0.1" },
      );
      expect(response.status).toBe(401);
    }
    const retryAfter = await expectRateLimited(
      await post(
        "/api/auth/login",
        { username, password },
        { address: "10.4.0.1" },
      ),
      60,
    );
    advance(retryAfter * 1000);
    const response = await post(
      "/api/auth/login",
      { username, password },
      { address: "10.4.0.1" },
    );
    expect(response.status).toBe(200);
  });

  it("delays logins per account after 20 failures even when the address changes", async () => {
    const username = `${runId}-victim`;
    await signUp(username, "10.5.0.1");
    const attempt = (secret: string, address: string) =>
      post("/api/auth/login", { username, password: secret }, { address });
    for (let failure = 0; failure < 20; failure += 1) {
      const response = await attempt(
        "Wrong-password-2026!",
        `10.5.1.${failure}`,
      );
      expect(response.status).toBe(401);
    }
    // Blocked even with the right password: the delay applies before any verification.
    const first = await expectRateLimited(
      await attempt(password, "10.5.2.1"),
      2,
    );
    expect(first).toBe(1);

    advance(1000);
    expect((await attempt("Wrong-password-2026!", "10.5.2.2")).status).toBe(
      401,
    );
    const second = await expectRateLimited(
      await attempt(password, "10.5.2.3"),
      4,
    );
    expect(second).toBe(2);

    advance(2000);
    expect((await attempt(password, "10.5.2.4")).status).toBe(200);
    // Success cleared the counter: one failure is cheap again and does not block the next login.
    expect((await attempt("Wrong-password-2026!", "10.5.2.5")).status).toBe(
      401,
    );
    expect((await attempt(password, "10.5.2.6")).status).toBe(200);
  }, 30_000);

  it("rejects the 11th message:send of a burst over a real socket, then refills", async () => {
    const owner = await signUp(`${runId}-socket`, "10.6.0.1");
    const httpServer = createServer();
    const realtime = attachSocketServer(httpServer);
    setRealtimeServer(realtime);
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(0, resolve);
    });
    const address = httpServer.address();
    if (!address || typeof address === "string")
      throw new Error("socket test server did not bind a TCP port");
    const socket: TestSocket = createSocketClient(
      `http://127.0.0.1:${address.port}`,
      {
        auth: { token: owner.accessToken },
        reconnection: false,
        transports: ["websocket"],
      },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("connect_error", reject);
      });
      // Every accepted message goes to its own room: the room's `seq` assignment is B1's
      // concern, and this test only exercises the per-user send limit.
      const roomIds = (
        await Promise.all(
          Array.from({ length: 17 }, (_, index) =>
            prisma.room.create({
              data: {
                name: `${runId}-socket-room-${index}`,
                members: { create: { userId: owner.userId } },
              },
              select: { id: true },
            }),
          ),
        )
      ).map((room) => room.id);
      // Sends before the post-connection validation finished are rejected and still cost a token.
      for (;;) {
        const sockets = await realtime.fetchSockets();
        if (sockets.some((entry) => entry.data.validated)) break;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      let sent = 0;
      const send = (): Promise<Ack<ChatMessage>> => {
        const roomId = roomIds[sent++ % roomIds.length]!;
        return new Promise((resolve) => {
          socket.emit(
            "message:send",
            { roomId, text: `send ${sent}` },
            resolve,
          );
        });
      };
      // Sequential acks keep SQLite writes serial; the frozen fake Date means no token refills
      // while the burst runs.
      const burst: Ack<ChatMessage>[] = [];
      for (let index = 0; index < 11; index += 1) burst.push(await send());
      for (const result of burst.slice(0, 10))
        expect(result).toMatchObject({ senderId: owner.userId });
      const rejected = burst[10]!;
      if (!("error" in rejected)) throw new Error("11th send was accepted");
      expect(rejected.error.code).toBe("RATE_LIMITED");
      expect(rejected.error.retryAfterMs).toBeGreaterThan(0);
      expect(rejected.error.retryAfterMs).toBeLessThanOrEqual(200);

      // One second refills five tokens: five more sends pass, the sixth is rejected again.
      advance(1000);
      const refill: Ack<ChatMessage>[] = [];
      for (let index = 0; index < 6; index += 1) refill.push(await send());
      for (const result of refill.slice(0, 5))
        expect(result).toMatchObject({ senderId: owner.userId });
      expect(refill[5]).toMatchObject({ error: { code: "RATE_LIMITED" } });
    } finally {
      socket.disconnect();
      setRealtimeServer(undefined);
      await new Promise<void>((resolve) => realtime.close(() => resolve()));
    }
  }, 15_000);
});
