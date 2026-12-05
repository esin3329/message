import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import app from "./app.js";
import { prisma } from "./lib/db.js";
import { verifyAccessToken } from "./lib/session.js";

// E2: REST authentication may answer from a short-lived session cache, but a revocation decided
// by this process, and session expiry, must take effect exactly as before. Only the clock's Date
// is faked, so the SQLite driver keeps its real timers.
const runId = `cache-${Date.now()}`;
const password = "Integration-test-2026!";
const second = 1000;
let counter = 0;
const startedAt = Date.now();
const setClock = (offsetMs: number): void => {
  vi.setSystemTime(startedAt + offsetMs);
};

const json = { "Content-Type": "application/json" };
const origin = "http://localhost:5173";
type Account = { cookie: string; accessToken: string; sessionId: string };
const cookieOf = (response: Response): string => {
  const value = response.headers
    .get("set-cookie")
    ?.match(/refreshToken=([^;,]*)/)?.[1];
  if (!value) throw new Error("response carried no refresh cookie");
  return value;
};
const refresh = (cookie: string): Promise<Response> =>
  app.request("/api/auth/refresh", {
    method: "POST",
    headers: { Cookie: `refreshToken=${cookie}`, Origin: origin },
  });
const logout = (cookie: string): Promise<Response> =>
  app.request("/api/auth/logout", {
    method: "POST",
    headers: { Cookie: `refreshToken=${cookie}`, Origin: origin },
  });
const me = (accessToken: string): Promise<Response> =>
  app.request("/api/auth/me", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

async function newAccount(): Promise<Account> {
  const credentials = JSON.stringify({
    username: `${runId}-${counter++}`,
    password,
  });
  const registered = await app.request("/api/auth/register", {
    method: "POST",
    headers: json,
    body: credentials,
  });
  expect(registered.status).toBe(201);
  const login = await app.request("/api/auth/login", {
    method: "POST",
    headers: json,
    body: credentials,
  });
  expect(login.status).toBe(200);
  const body = (await login.json()) as { accessToken: string };
  const { sessionId } = await verifyAccessToken(body.accessToken);
  return { cookie: cookieOf(login), accessToken: body.accessToken, sessionId };
}

// Counts the `Session` reads that authenticate an access token (by id); the refresh and logout
// paths look sessions up by token hash and are not counted.
const accessReads = (spy: { mock: { calls: unknown[][] } }): number =>
  spy.mock.calls.filter(
    ([args]) =>
      (args as { where?: { id?: string } } | undefined)?.where?.id !==
      undefined,
  ).length;

describe("session cache for REST authentication (E2)", () => {
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setClock(0);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    setClock(0);
  });
  afterAll(async () => {
    vi.useRealTimers();
    await prisma.user.deleteMany({
      where: { username: { startsWith: runId } },
    });
    await prisma.$disconnect();
  });

  it("reads the session once and answers repeated requests from the cache", async () => {
    const account = await newAccount();
    const reads = vi.spyOn(prisma.session, "findUnique");
    for (let request = 0; request < 5; request += 1)
      expect((await me(account.accessToken)).status).toBe(200);
    expect(accessReads(reads)).toBe(1);
  });

  it("rejects the very next request after logout although the session was cached", async () => {
    const account = await newAccount();
    expect((await me(account.accessToken)).status).toBe(200);
    expect((await me(account.accessToken)).status).toBe(200);
    expect((await logout(account.cookie)).status).toBe(204);
    expect((await me(account.accessToken)).status).toBe(401);
  });

  it("rejects a cached access token the moment refresh-token reuse revokes its family", async () => {
    const account = await newAccount();
    expect((await me(account.accessToken)).status).toBe(200);
    // Rotate twice so the first successor is used, then replay the first token: reuse.
    const second1 = await refresh(account.cookie);
    expect(second1.status).toBe(200);
    expect((await refresh(cookieOf(second1))).status).toBe(200);
    const replay = await refresh(account.cookie);
    expect(replay.status).toBe(401);
    expect(await replay.json()).toMatchObject({
      error: { code: "SESSION_REUSED" },
    });
    expect((await me(account.accessToken)).status).toBe(401);
  });

  it("does not let a session read that started before a revocation authenticate or be cached", async () => {
    const account = await newAccount();
    // Hold the first read after the database answered, so the answer is "alive" but old.
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const query = prisma.session.findUnique.bind(prisma.session);
    const spy = vi
      .spyOn(prisma.session, "findUnique")
      .mockImplementation((async (args: unknown) => {
        const input = args as Parameters<typeof query>[0];
        const result = await query(input);
        if (input.where.id === account.sessionId) {
          entered.resolve();
          await release.promise;
        }
        return result;
      }) as typeof prisma.session.findUnique);
    try {
      const pending = me(account.accessToken);
      await entered.promise;
      // Logout completes entirely while that read is parked.
      expect((await logout(account.cookie)).status).toBe(204);
      release.resolve();
      expect((await pending).status).toBe(401);
    } finally {
      release.resolve();
      spy.mockRestore();
    }
    expect((await me(account.accessToken)).status).toBe(401);
  });

  it("stops accepting a session at its own expiry, before the cache TTL ends", async () => {
    const account = await newAccount();
    await prisma.session.update({
      where: { id: account.sessionId },
      data: { expiresAt: new Date(Date.now() + 10 * second) },
    });
    expect((await me(account.accessToken)).status).toBe(200);
    setClock(10 * second - 1);
    expect((await me(account.accessToken)).status).toBe(200);
    setClock(10 * second);
    expect((await me(account.accessToken)).status).toBe(401);
  });

  it("sees a revocation written outside this process after at most 30 seconds", async () => {
    const account = await newAccount();
    expect((await me(account.accessToken)).status).toBe(200);
    await prisma.session.updateMany({
      where: { id: account.sessionId },
      data: { revokedAt: new Date() },
    });
    setClock(30 * second);
    expect((await me(account.accessToken)).status).toBe(401);
  });
});
