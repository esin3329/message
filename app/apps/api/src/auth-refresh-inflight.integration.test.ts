import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type * as Jose from "jose";
import app from "./app.js";
import { prisma } from "./lib/db.js";

// Refresh requests that are really in flight: token signing is the last step before the answer
// is sent (after the rotation committed), so holding it keeps a request open on the server.
//  - The better-sqlite3 adapter only serializes transaction starts; queries outside a
//    transaction run on the same connection immediately, i.e. inside an open BEGIN. A real wait
//    inside the rotation transaction would let unrelated writes join it and vanish on rollback.
//  - A held answer that is applied by the client late is the "late response" case of A1.
const signing = vi.hoisted(() => ({
  held: null as null | {
    // Only the first signing call is held; later ones (other requests) pass through.
    taken: boolean;
    // What happens to the held call once released.
    failWith: Error | null;
    reached: Promise<void>;
    markReached: () => void;
    release: () => void;
    released: Promise<void>;
  },
}));
vi.mock("jose", async (importOriginal) => {
  const actual = await importOriginal<typeof Jose>();
  class HeldSignJWT extends actual.SignJWT {
    override async sign(
      ...args: Parameters<Jose.SignJWT["sign"]>
    ): Promise<string> {
      const held = signing.held;
      if (!held || held.taken) return super.sign(...args);
      held.taken = true;
      held.markReached();
      await held.released;
      if (held.failWith) throw held.failWith;
      return super.sign(...args);
    }
  }
  return { ...actual, SignJWT: HeldSignJWT };
});

const runId = `inflight-${Date.now()}`;
const password = "Integration-test-2026!";
const headers = { "Content-Type": "application/json" };
const second = 1000;
let counter = 0;
const startedAt = Date.now();

type Account = { cookie: string; username: string };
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
  const body = JSON.stringify({ username, password });
  const registered = await app.request("/api/auth/register", {
    method: "POST",
    headers,
    body,
  });
  expect(registered.status).toBe(201);
  const login = await app.request("/api/auth/login", {
    method: "POST",
    headers,
    body,
  });
  expect(login.status).toBe(200);
  return { cookie: cookieOf(login), username };
}

function hold(failWith: Error | null): NonNullable<typeof signing.held> {
  let markReached: () => void = () => undefined;
  let release: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => (markReached = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  return { taken: false, failWith, reached, markReached, release, released };
}

const familyRevoked = async (username: string): Promise<boolean> => {
  const sessions = await prisma.session.findMany({
    where: { user: { username } },
    select: { revokedAt: true },
  });
  return sessions.length > 0 && sessions.every((s) => s.revokedAt !== null);
};

describe("refresh requests held in flight", () => {
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(startedAt);
  });
  afterEach(() => {
    signing.held = null;
    vi.setSystemTime(startedAt);
  });
  afterAll(async () => {
    vi.useRealTimers();
    await prisma.user.deleteMany({
      where: { username: { startsWith: runId } },
    });
    await prisma.$disconnect();
  });

  it("keeps another family's logout when the rotation request fails while it is in flight", async () => {
    const rotating = await newAccount();
    const leaving = await newAccount();

    const held = (signing.held = hold(new Error("injected signing failure")));
    const rotation = app.request("/api/auth/refresh", {
      method: "POST",
      headers: {
        Cookie: `refreshToken=${rotating.cookie}`,
        Origin: "http://localhost:5173",
      },
    });
    await held.reached;
    const logout = await app.request("/api/auth/logout", {
      method: "POST",
      headers: {
        Cookie: `refreshToken=${leaving.cookie}`,
        Origin: "http://localhost:5173",
      },
    });
    expect(logout.status).toBe(204);
    held.release();
    expect((await rotation).status).toBe(500);

    expect(await familyRevoked(leaving.username)).toBe(true);
    expect((await refresh(leaving.cookie)).status).toBe(401);
  });

  it("lets the client recover a rotation whose answer failed after the commit through the grace window", async () => {
    const account = await newAccount();
    const held = (signing.held = hold(new Error("injected signing failure")));
    const rotation = refresh(account.cookie);
    await held.reached;
    held.release();
    expect((await rotation).status).toBe(500);

    const retry = await refresh(account.cookie);
    expect(retry.status).toBe(200);
    expect(await familyRevoked(account.username)).toBe(false);
  });

  describe("a late response sets the cookie back to R2", () => {
    // Request #1 commits R1 -> R2 and is held before it answers. #2 (same R1, grace) gets R2 and
    // the client moves on to R3. Then #1's answer, `Set-Cookie: R2`, is finally delivered.
    async function lateResponse(account: Account) {
      const held = (signing.held = hold(null));
      const first = refresh(account.cookie);
      await held.reached;
      const second = await refresh(account.cookie);
      expect(second.status).toBe(200);
      const r2 = cookieOf(second);
      const third = await refresh(r2);
      expect(third.status).toBe(200);
      const r3 = cookieOf(third);
      held.release();
      const late = await first;
      expect(late.status).toBe(200);
      expect(cookieOf(late)).toBe(r2);
      return { r2, r3 };
    }

    it("recovers within 120 s: R2 is answered with R3 and the family lives", async () => {
      const account = await newAccount();
      const { r2, r3 } = await lateResponse(account);
      vi.setSystemTime(startedAt + 60 * second);
      const next = await refresh(r2);
      expect(next.status).toBe(200);
      expect(cookieOf(next)).toBe(r3);
      expect(await familyRevoked(account.username)).toBe(false);
    });

    it("revokes the family when the rolled-back cookie is used after 121 s", async () => {
      const account = await newAccount();
      const { r2 } = await lateResponse(account);
      vi.setSystemTime(startedAt + 121 * second);
      const next = await refresh(r2);
      expect(next.status).toBe(401);
      expect(await familyRevoked(account.username)).toBe(true);
    });
  });
});
