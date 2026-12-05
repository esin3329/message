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

// D1/H1 characterization: the login attempt limit moved behind `RateLimitStore` without changing
// what clients see. It is hono-rate-limiter's fixed window (5 attempts per 60 s per username and
// address, counted from the first attempt of a window), with `RateLimit-*` headers on every answer
// and `Retry-After` on 429. A sliding-window replacement would fail the window-boundary test.
// Only the clock's Date is faked: the store reads Date.now, and the SQLite driver keeps real timers.
const runId = `login-limit-${Date.now()}`;
const password = "Integration-test-2026!";
const second = 1000;
const startedAt = Date.now();
const setClock = (offsetMs: number): void => {
  vi.setSystemTime(startedAt + offsetMs);
};
let counter = 0;

const json = { "Content-Type": "application/json" };
const register = async (): Promise<string> => {
  const username = `${runId}-${counter++}`;
  const response = await app.request("/api/auth/register", {
    method: "POST",
    headers: json,
    body: JSON.stringify({ username, password }),
  });
  expect(response.status).toBe(201);
  return username;
};
const login = (username: string, secret = password): Promise<Response> =>
  app.request("/api/auth/login", {
    method: "POST",
    headers: json,
    body: JSON.stringify({ username, password: secret }),
  });
const wrong = "Wrong-password-2026!";

const rateHeaders = (response: Response) => ({
  policy: response.headers.get("RateLimit-Policy"),
  limit: response.headers.get("RateLimit-Limit"),
  remaining: response.headers.get("RateLimit-Remaining"),
  reset: response.headers.get("RateLimit-Reset"),
  retryAfter: response.headers.get("Retry-After"),
});

describe("login attempt limit behind RateLimitStore (D1, H1)", () => {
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

  it("counts a fixed 60 s window, answers 429 with Retry-After, and resets the whole window at once", async () => {
    const username = await register();

    // 2xx: the headers describe the window that this first attempt opened.
    const first = await login(username);
    expect(first.status).toBe(200);
    expect(rateHeaders(first)).toEqual({
      policy: "5;w=60",
      limit: "5",
      remaining: "4",
      reset: "60",
      retryAfter: null,
    });

    // Failed attempts count too, and the window does not move.
    setClock(10 * second);
    for (const remaining of ["3", "2", "1"]) {
      const response = await login(username, wrong);
      expect(response.status).toBe(401);
      expect(rateHeaders(response).remaining).toBe(remaining);
    }
    setClock(30 * second);
    const fifth = await login(username, wrong);
    expect(fifth.status).toBe(401);
    expect(rateHeaders(fifth)).toMatchObject({ remaining: "0", reset: "30" });

    // 429: fixed body, Retry-After until the window that began at t=0 ends.
    const limited = await login(username);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({
      error: { code: "RATE_LIMITED", message: "요청 횟수를 초과했습니다" },
    });
    expect(rateHeaders(limited)).toEqual({
      policy: "5;w=60",
      limit: "5",
      remaining: "0",
      reset: "30",
      retryAfter: "30",
    });

    // The last millisecond of the window is still limited ...
    setClock(60 * second - 1);
    const lastMoment = await login(username);
    expect(lastMoment.status).toBe(429);
    expect(rateHeaders(lastMoment).retryAfter).toBe("1");

    // ... and at 60 s all five attempts are available again (a sliding window would give one).
    setClock(60 * second);
    const reopened = await login(username);
    expect(reopened.status).toBe(200);
    expect(rateHeaders(reopened)).toEqual({
      policy: "5;w=60",
      limit: "5",
      remaining: "4",
      reset: "60",
      retryAfter: null,
    });
  });

  it("keeps the count per username", async () => {
    const limitedUser = await register();
    const otherUser = await register();
    for (let attempt = 0; attempt < 5; attempt += 1)
      expect((await login(limitedUser, wrong)).status).toBe(401);
    expect((await login(limitedUser)).status).toBe(429);
    const other = await login(otherUser);
    expect(other.status).toBe(200);
    expect(rateHeaders(other).remaining).toBe("4");
  });
});
