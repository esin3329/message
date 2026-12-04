import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "./app.js";
import { prisma } from "./lib/db.js";
import { setShuttingDown } from "./lib/lifecycle.js";
import { logger, setLogSink } from "./lib/logger.js";
import { metrics } from "./lib/metrics.js";
import {
  cleanupTestData,
  createRoom,
  registerUser,
} from "./testing/harness.js";

// G3: probes, the access log and the privacy contract of the log lines.

type LogLine = Record<string, unknown> & { event?: string };

let lines: string[] = [];
let previousLevel: string;
function logged(): LogLine[] {
  return lines.map((line) => JSON.parse(line) as LogLine);
}

beforeEach(() => {
  lines = [];
  previousLevel = logger.level;
  logger.level = "debug";
  setLogSink((line) => lines.push(line));
  metrics.reset();
});

afterEach(async () => {
  logger.level = previousLevel;
  setLogSink(undefined);
  setShuttingDown(false);
  vi.restoreAllMocks();
  vi.useRealTimers();
  await cleanupTestData();
});

describe("/api/health and /api/ready", () => {
  it("answers liveness without touching the database", async () => {
    const query = vi.spyOn(prisma, "$queryRaw");
    const response = await app.request("/api/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    expect(query).not.toHaveBeenCalled();
  });

  it("stays alive while the database is down", async () => {
    vi.spyOn(prisma, "$queryRaw").mockRejectedValue(new Error("db down"));
    expect((await app.request("/api/health")).status).toBe(200);
  });

  it("is ready when SELECT 1 succeeds", async () => {
    const response = await app.request("/api/ready");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("answers 503 with Retry-After and no cause when the database fails", async () => {
    vi.spyOn(prisma, "$queryRaw").mockRejectedValue(
      new Error("secret-internal-path"),
    );
    const response = await app.request("/api/ready");
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("5");
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ status: "unavailable" });
    expect(body).not.toContain("secret-internal-path");
    expect(
      logged().find((line) => line.event === "ready.database_failed"),
    ).toBeDefined();
  });

  it("answers 503 when the database does not answer in time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(prisma, "$queryRaw").mockReturnValue(
      new Promise(() => {}) as never,
    );
    const pending = app.request("/api/ready");
    await vi.advanceTimersByTimeAsync(2000);
    const response = await pending;
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("5");
  });

  it("reports shutting_down with Retry-After while liveness stays ok", async () => {
    setShuttingDown(true);
    const ready = await app.request("/api/ready");
    expect(ready.status).toBe(503);
    expect(ready.headers.get("Retry-After")).toBe("5");
    expect(await ready.json()).toEqual({ status: "shutting_down" });
    expect((await app.request("/api/health")).status).toBe(200);
  });
});

describe("request log", () => {
  it("logs one line per request with the matched route, status and duration", async () => {
    const response = await app.request("/api/rooms/some-room-id/messages?q=x", {
      headers: { "X-Request-Id": "client-id-1" },
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("X-Request-Id")).toBe("client-id-1");
    const requestLines = logged().filter(
      (line) => line.event === "http.request",
    );
    expect(requestLines).toHaveLength(1);
    expect(requestLines[0]).toMatchObject({
      level: "warn",
      requestId: "client-id-1",
      method: "GET",
      status: 401,
    });
    expect(String(requestLines[0].route)).toContain(":");
    expect(requestLines[0].route).not.toContain("some-room-id");
    expect(requestLines[0].durationMs).toEqual(expect.any(Number));
  });

  it("generates a request id when the client sends none or a malformed one", async () => {
    const generated = await app.request("/api/health");
    const malformed = await app.request("/api/health", {
      headers: { "X-Request-Id": 'bad id"{"event":"forged"}' },
    });
    for (const response of [generated, malformed])
      expect(response.headers.get("X-Request-Id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(logged().some((line) => line.event === "forged")).toBe(false);
  });

  it("logs probes at debug and does not log unknown paths verbatim", async () => {
    await app.request("/api/health");
    await app.request("/api/does-not-exist/secret-looking-segment");
    const requestLines = logged().filter(
      (line) => line.event === "http.request",
    );
    expect(requestLines[0]).toMatchObject({
      level: "debug",
      route: "/api/health",
    });
    expect(requestLines[1]).toMatchObject({ status: 404, route: "unmatched" });
    expect(lines.join("")).not.toContain("secret-looking-segment");
  });

  it("counts authentication failures by code", async () => {
    await app.request("/api/rooms");
    await app.request("/api/rooms", {
      headers: { Authorization: "Bearer not-a-token" },
    });
    expect(metrics.snapshot().counters).toMatchObject({
      "auth.failures{code=UNAUTHENTICATED,source=http}": 2,
    });
  });

  it("never writes credentials, cookies, message text or addresses", async () => {
    const user = await registerUser("log");
    const roomId = await createRoom(user);
    lines = [];
    await app.request(`/api/rooms/${roomId}/messages?before=1`, {
      headers: {
        Authorization: `Bearer ${user.accessToken}`,
        Cookie: "refresh=cookie-secret-value",
        "User-Agent": "agent-secret-value",
        "X-Forwarded-For": "203.0.113.77",
      },
    });
    await app.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "nobody-secret-name",
        password: "password-secret-value",
      }),
    });
    const output = lines.join("");
    expect(logged().length).toBeGreaterThan(1);
    for (const secret of [
      user.accessToken,
      "cookie-secret-value",
      "agent-secret-value",
      "203.0.113.77",
      "nobody-secret-name",
      "password-secret-value",
    ])
      expect(output).not.toContain(secret);
  });

  it("logs unhandled errors with the request id and answers 500 without details", async () => {
    const user = await registerUser("err");
    vi.spyOn(prisma.session, "findUnique").mockRejectedValue(
      new Error("boom-for-test"),
    );
    lines = [];
    const response = await app.request("/api/rooms", {
      headers: {
        Authorization: `Bearer ${user.accessToken}`,
        "X-Request-Id": "err-request",
      },
    });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("boom-for-test");
    expect(
      logged().find((line) => line.event === "http.unhandled_error"),
    ).toMatchObject({
      level: "error",
      requestId: "err-request",
      err: { type: "Error", message: "boom-for-test" },
    });
  });
});

describe("logger redaction", () => {
  it("keeps Prisma error arguments out of every field, msg included", () => {
    const error = new Error(
      '\nInvalid `prisma.message.create()` invocation:\n{ data: { text: "private words" } }',
    );
    error.name = "PrismaClientValidationError";
    logger.error({ event: "test.prisma_error", err: error });
    const [line] = logged();
    expect(lines.join("")).not.toContain("private words");
    expect(line).toMatchObject({
      msg: "test.prisma_error",
      err: { message: "Invalid `prisma.message.create()` invocation:" },
    });
  });

  it("redacts well-known credential and message fields if a caller passes them", () => {
    logger.info({
      event: "test.redaction",
      headers: { authorization: "Bearer abc", cookie: "refresh=abc" },
      body: { password: "pw", text: "hello", token: "t" },
      accessToken: "tok",
    });
    const output = lines.join("");
    for (const secret of [
      "Bearer abc",
      "refresh=abc",
      '"pw"',
      "hello",
      '"tok"',
    ])
      expect(output).not.toContain(secret);
    expect(output).toContain("[redacted]");
  });
});
