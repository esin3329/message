import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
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
import {
  expiredSessionRetentionMs,
  graceWindowMs,
  purgeExpiredSessions,
} from "./lib/session.js";

// C6: expired session rows are removed, but nothing the A1 grace window or reuse detection
// can still need. Time is driven with a fake Date only, so the SQLite driver keeps real timers.
const runId = `purge-${Date.now()}`;
const password = "Integration-test-2026!";
const hour = 60 * 60 * 1000;
const startedAt = Date.now();
let counter = 0;
const setClock = (offsetMs: number): void => {
  vi.setSystemTime(startedAt + offsetMs);
};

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

async function newAccount(): Promise<{
  userId: string;
  username: string;
  cookie: string;
}> {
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
  const user = await prisma.user.findUniqueOrThrow({ where: { username } });
  return { userId: user.id, username, cookie: cookieOf(login) };
}

type Row = {
  id: string;
  familyId: string;
  userId: string;
  expiresAt: Date;
  usedAt?: Date;
  replacedById?: string;
};
const insert = (row: Row) =>
  prisma.session.create({
    data: { ...row, refreshHash: randomBytes(24).toString("base64url") },
  });
const survivors = async (userId: string): Promise<string[]> =>
  (await prisma.session.findMany({ where: { userId }, select: { id: true } }))
    .map((s) => s.id)
    .sort();

describe("expired session purge (C6)", () => {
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

  it("deletes rows more than a day past expiry, whole chains included", async () => {
    const { userId } = await newAccount();
    const now = new Date(startedAt);
    const at = (offsetMs: number) => new Date(startedAt + offsetMs);
    const tag = randomBytes(4).toString("hex");
    const id = (name: string) => `${tag}-${name}`;
    const day = expiredSessionRetentionMs;
    // Old family: rotated chain whose rows reference each other through replacedById.
    const old = at(-day - hour);
    await insert({
      id: id("old-1"),
      familyId: id("old-1"),
      userId,
      expiresAt: old,
      usedAt: at(-8 * day),
      replacedById: id("old-2"),
    });
    await insert({
      id: id("old-2"),
      familyId: id("old-1"),
      userId,
      expiresAt: old,
      usedAt: at(-7 * day),
      replacedById: id("old-3"),
    });
    await insert({
      id: id("old-3"),
      familyId: id("old-1"),
      userId,
      expiresAt: old,
    });
    // Expired less than a day ago: kept, rotated or not.
    const recent = at(-day + hour);
    await insert({
      id: id("recent-1"),
      familyId: id("recent-1"),
      userId,
      expiresAt: recent,
      usedAt: at(-6 * day),
      replacedById: id("recent-2"),
    });
    await insert({
      id: id("recent-2"),
      familyId: id("recent-1"),
      userId,
      expiresAt: recent,
    });
    // Exactly at the boundary is not older than the boundary.
    await insert({
      id: id("edge"),
      familyId: id("edge"),
      userId,
      expiresAt: at(-day),
    });
    // Still active: rotated 10 s ago (inside the grace window), and its unused successor.
    const alive = at(6 * day);
    await insert({
      id: id("live-1"),
      familyId: id("live-1"),
      userId,
      expiresAt: alive,
      usedAt: at(-10_000),
      replacedById: id("live-2"),
    });
    await insert({
      id: id("live-2"),
      familyId: id("live-1"),
      userId,
      expiresAt: alive,
    });

    const deleted = await purgeExpiredSessions(now);
    expect(deleted).toBe(3);
    const remaining = (await survivors(userId)).filter((s) =>
      s.startsWith(tag),
    );
    expect(remaining).toEqual(
      ["recent-1", "recent-2", "edge", "live-1", "live-2"].map(id).sort(),
    );
    // The account's own login session is active and untouched.
    expect((await survivors(userId)).length).toBe(6);
    // Idempotent: nothing left to delete.
    expect(await purgeExpiredSessions(now)).toBe(0);
  });

  it("keeps refresh, the grace window and reuse detection working after a purge", async () => {
    const account = await newAccount();
    const tag = randomBytes(4).toString("hex");
    const stale = new Date(startedAt - 3 * expiredSessionRetentionMs);
    await insert({
      id: `${tag}-a`,
      familyId: `${tag}-a`,
      userId: account.userId,
      expiresAt: stale,
      usedAt: stale,
      replacedById: `${tag}-b`,
    });
    await insert({
      id: `${tag}-b`,
      familyId: `${tag}-a`,
      userId: account.userId,
      expiresAt: stale,
    });

    const first = await refresh(account.cookie);
    expect(first.status).toBe(200);
    const second = cookieOf(first);

    expect(await purgeExpiredSessions()).toBeGreaterThanOrEqual(2);
    expect(
      await prisma.session.count({ where: { id: { startsWith: tag } } }),
    ).toBe(0);

    // Grace replay of the rotated token still answers with the same follow-up cookie.
    setClock(10_000);
    const replay = await refresh(account.cookie);
    expect(replay.status).toBe(200);
    expect(cookieOf(replay)).toBe(second);

    // The active token rotates on.
    const third = await refresh(second);
    expect(third.status).toBe(200);
    const thirdCookie = cookieOf(third);

    // Past the grace window the first token is a reuse: the whole family is revoked.
    setClock(graceWindowMs + 60_000);
    await purgeExpiredSessions();
    const reused = await refresh(account.cookie);
    expect(reused.status).toBe(401);
    expect((await refresh(thirdCookie)).status).toBe(401);
    const rows = await prisma.session.findMany({
      where: { userId: account.userId },
      select: { revokedAt: true },
    });
    expect(rows.length).toBe(3);
    expect(rows.every((row) => row.revokedAt !== null)).toBe(true);
  });

  it("is not rolled back with an interactive transaction that is open while it runs", async () => {
    const { userId } = await newAccount();
    const tag = randomBytes(4).toString("hex");
    const stale = new Date(startedAt - 3 * expiredSessionRetentionMs);
    await insert({
      id: `${tag}-x`,
      familyId: `${tag}-x`,
      userId,
      expiresAt: stale,
    });

    const isOpen = Promise.withResolvers<void>();
    const mayFinish = Promise.withResolvers<void>();
    const rolledBack = prisma
      .$transaction(async (tx) => {
        await tx.session.count();
        isOpen.resolve();
        await mayFinish.promise;
        throw new Error("abort the open transaction");
      })
      .catch((error: unknown) => error);
    await isOpen.promise;

    // Issued while the transaction is open; it must wait for it instead of joining it.
    const purged = purgeExpiredSessions(new Date(startedAt));
    // A real, short delay: the only way to give an implementation that wrongly joins the open
    // transaction time to run its DELETE before the rollback. The assertions below hold for a
    // correct implementation however long this takes, so the delay cannot make the test flaky.
    await sleep(50);
    mayFinish.resolve();
    expect(await rolledBack).toBeInstanceOf(Error);

    expect(await purged).toBeGreaterThanOrEqual(1);
    expect(
      await prisma.session.count({ where: { id: { startsWith: tag } } }),
    ).toBe(0);
  });
});
