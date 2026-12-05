import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { io as createSocketClient } from "socket.io-client";
import app from "./app.js";
import { Prisma } from "./generated/prisma/client.js";
import { prisma } from "./lib/db.js";
import { lifecycle } from "./lib/lifecycle.js";
import { logger, setLogSink } from "./lib/logger.js";
import { metrics } from "./lib/metrics.js";
import { instrumentSocketServer } from "./ws/telemetry.js";
import {
  allowAllSends,
  cleanupTestData,
  connectReady,
  createRoom,
  registerUser,
  sendMessage,
  startRealtime,
  waitFor,
  type TestRealtime,
} from "./testing/harness.js";

// G3: probes, the access log and the privacy contract of every log line.

type LogLine = Record<string, unknown> & { event?: string };

let lines: string[] = [];
let previousLevel: string;
function logged(): LogLine[] {
  return lines.map((line) => JSON.parse(line) as LogLine);
}

// A deferred promise: `release()` settles what `promise` was handed to.
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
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
  lifecycle.reopen();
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

  it("is ready when SELECT 1 succeeds, and the probe's work has ended", async () => {
    const response = await app.request("/api/ready");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(lifecycle.active()).toBe(0);
  });

  it("answers 503 with Retry-After and no cause when the database fails", async () => {
    vi.spyOn(prisma, "$queryRaw").mockRejectedValue(
      new Error("synthetic-secret-internal-path"),
    );
    const response = await app.request("/api/ready");
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("5");
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ status: "unavailable" });
    expect(body).not.toContain("synthetic-secret");
    expect(
      logged().find((line) => line.event === "ready.database_failed"),
    ).toMatchObject({
      errorKind: "error",
    });
    expect(lines.join("")).not.toContain("synthetic-secret");
  });

  it("answers 503 on timeout and keeps the still-running query registered as work", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const query = deferred();
    vi.spyOn(prisma, "$queryRaw").mockReturnValue(query.promise as never);
    const pending = app.request("/api/ready");
    await vi.advanceTimersByTimeAsync(2000);
    const response = await pending;
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("5");
    expect(await response.json()).toEqual({ status: "unavailable" });
    // The response is out, the query is not finished: shutdown must still wait for it.
    expect(lifecycle.active()).toBe(1);
    let idle = false;
    void lifecycle.whenIdle().then(() => {
      idle = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(idle).toBe(false);
    query.release();
    await lifecycle.whenIdle();
    expect(lifecycle.active()).toBe(0);
  });

  it("reports shutting_down with Retry-After once shutdown started, without querying", async () => {
    const query = vi.spyOn(prisma, "$queryRaw");
    lifecycle.close();
    const ready = await app.request("/api/ready");
    expect(ready.status).toBe(503);
    expect(ready.headers.get("Retry-After")).toBe("5");
    expect(await ready.json()).toEqual({ status: "shutting_down" });
    expect(query).not.toHaveBeenCalled();
    expect((await app.request("/api/health")).status).toBe(200);
  });

  it("answers shutting_down, not 200, when shutdown starts while the query runs", async () => {
    const query = deferred();
    const reached = deferred();
    vi.spyOn(prisma, "$queryRaw").mockImplementation((() => {
      reached.release();
      return query.promise;
    }) as never);
    const pending = app.request("/api/ready");
    await reached.promise;
    lifecycle.close();
    query.release();
    const response = await pending;
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("5");
    expect(await response.json()).toEqual({ status: "shutting_down" });
    expect(lifecycle.active()).toBe(0);
  });

  it("answers shutting_down when shutdown starts while the query fails", async () => {
    const query = deferred();
    const reached = deferred();
    vi.spyOn(prisma, "$queryRaw").mockImplementation((() => {
      reached.release();
      return query.promise.then(() => {
        throw new Error("late failure");
      });
    }) as never);
    const pending = app.request("/api/ready");
    await reached.promise;
    lifecycle.close();
    query.release();
    expect(await (await pending).json()).toEqual({ status: "shutting_down" });
  });
});

describe("requests during shutdown", () => {
  it("registers a request as work until its handler ended", async () => {
    const user = await registerUser("track");
    const reached = deferred();
    const gate = deferred();
    const original = prisma.session.findUnique.bind(prisma.session);
    vi.spyOn(prisma.session, "findUnique").mockImplementation(((
      ...args: Parameters<typeof original>
    ) => {
      reached.release();
      return gate.promise.then(() => original(...args));
    }) as never);
    const pending = app.request("/api/rooms", {
      headers: { Authorization: `Bearer ${user.accessToken}` },
    });
    await reached.promise;
    expect(lifecycle.active()).toBe(1);
    gate.release();
    expect((await pending).status).toBe(200);
    expect(lifecycle.active()).toBe(0);
  });

  it("refuses a new request with 503 and Retry-After once shutdown started", async () => {
    const user = await registerUser("refuse");
    const findUnique = vi.spyOn(prisma.session, "findUnique");
    lifecycle.close();
    const response = await app.request("/api/rooms", {
      headers: { Authorization: `Bearer ${user.accessToken}` },
    });
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("5");
    expect(response.headers.get("Connection")).toBe("close");
    expect(await response.json()).toMatchObject({
      error: { code: "SERVICE_UNAVAILABLE" },
    });
    expect(findUnique).not.toHaveBeenCalled();
    expect(lifecycle.active()).toBe(0);
  });
});

describe("request log", () => {
  it("logs one line per request with the matched route, status and duration", async () => {
    const response = await app.request("/api/rooms/some-room-id/messages?q=x");
    expect(response.status).toBe(401);
    const requestLines = logged().filter(
      (line) => line.event === "http.request",
    );
    expect(requestLines).toHaveLength(1);
    expect(requestLines[0]).toMatchObject({
      level: "warn",
      requestId: response.headers.get("X-Request-Id"),
      method: "GET",
      status: 401,
    });
    expect(String(requestLines[0]!.route)).toContain(":");
    expect(requestLines[0]!.route).not.toContain("some-room-id");
    expect(requestLines[0]!.durationMs).toEqual(expect.any(Number));
  });

  it("ignores a client-supplied request id and never logs it", async () => {
    const chosen = "client-chosen-secret-id";
    const response = await app.request("/api/health", {
      headers: { "X-Request-Id": chosen },
    });
    const id = response.headers.get("X-Request-Id");
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(id).not.toBe(chosen);
    expect(lines.join("")).not.toContain(chosen);
    expect(
      logged().find((line) => line.event === "http.request")?.requestId,
    ).toBe(id);
  });

  it("gives every request its own server-generated id", async () => {
    const first = await app.request("/api/health");
    const second = await app.request("/api/health");
    expect(first.headers.get("X-Request-Id")).not.toBe(
      second.headers.get("X-Request-Id"),
    );
  });

  it("logs probes at debug, an odd method as other, and unknown paths as unmatched", async () => {
    await app.request("/api/health");
    await app.request("/api/does-not-exist/secret-looking-segment", {
      method: "SECRET-METHOD",
    });
    const requestLines = logged().filter(
      (line) => line.event === "http.request",
    );
    expect(requestLines[0]).toMatchObject({
      level: "debug",
      route: "/api/health",
    });
    expect(requestLines[1]).toMatchObject({
      status: 404,
      route: "unmatched",
      method: "other",
    });
    expect(lines.join("")).not.toContain("secret-looking-segment");
    expect(lines.join("").toLowerCase()).not.toContain("secret-method");
  });

  it("counts authentication failures by allow-listed code", async () => {
    await app.request("/api/rooms");
    await app.request("/api/rooms", {
      headers: { Authorization: "Bearer not-a-token" },
    });
    expect(metrics.snapshot().counters).toMatchObject({
      "auth.failures{code=UNAUTHENTICATED,source=http}": 2,
    });
  });

  it("records route durations with a unit and bucket bounds", async () => {
    await app.request("/api/health");
    const histogram =
      metrics.snapshot().histograms["http.request_duration{route=/api/health}"];
    expect(histogram).toMatchObject({ unit: "ms", count: 1 });
    expect(Object.keys(histogram!.buckets)).toContain("200");
  });
});

describe("privacy of log lines", () => {
  it("never writes credentials, cookies, message text, addresses or client ids", async () => {
    const user = await registerUser("log");
    const roomId = await createRoom(user);
    lines = [];
    await app.request(`/api/rooms/${roomId}/messages?before=1`, {
      headers: {
        Authorization: `Bearer ${user.accessToken}`,
        Cookie: "refresh=cookie-secret-value",
        "User-Agent": "agent-secret-value",
        "X-Forwarded-For": "203.0.113.77",
        "X-Request-Id": "request-id-secret-value",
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
      "request-id-secret-value",
    ])
      expect(output).not.toContain(secret);
  });

  const secret = "synthetic-secret-91c4";
  function secretError(): Error {
    return Object.assign(new Error(`${secret}-message text token cookie`), {
      name: `${secret}-name`,
      stack: `${secret}-stack`,
      code: `${secret}-code`,
      cause: `${secret}-cause`,
    });
  }

  it("logs an unhandled error as a class only, with the server request id", async () => {
    const user = await registerUser("err");
    vi.spyOn(prisma.session, "findUnique").mockRejectedValue(secretError());
    lines = [];
    const response = await app.request("/api/rooms", {
      headers: { Authorization: `Bearer ${user.accessToken}` },
    });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain(secret);
    expect(lines.join("")).not.toContain(secret);
    expect(
      logged().find((line) => line.event === "http.unhandled_error"),
    ).toEqual({
      level: "error",
      time: expect.any(String),
      event: "http.unhandled_error",
      requestId: response.headers.get("X-Request-Id"),
      errorKind: "error",
    });
  });

  it("reduces a Prisma error to its kind and code", async () => {
    const user = await registerUser("prisma");
    vi.spyOn(prisma.session, "findUnique").mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError(
        `${secret}\n{ data: { text: "${secret}" } }`,
        { code: "P2034", clientVersion: "test" },
      ),
    );
    lines = [];
    await app.request("/api/rooms", {
      headers: { Authorization: `Bearer ${user.accessToken}` },
    });
    expect(lines.join("")).not.toContain(secret);
    expect(
      logged().find((line) => line.event === "http.unhandled_error"),
    ).toMatchObject({ errorKind: "prisma_known", errorCode: "P2034" });
  });

  describe("sockets", () => {
    let realtime: TestRealtime;
    beforeEach(async () => {
      allowAllSends();
      realtime = await startRealtime();
    });
    afterEach(async () => {
      await realtime.close();
    });

    function connect(token: unknown) {
      return createSocketClient(realtime.url, {
        auth: { token },
        reconnection: false,
        transports: ["websocket"],
      });
    }

    it("logs a handshake rejection as a fixed reason, never the token or an error message", async () => {
      const bad = `${secret}-token`;
      const socket = connect(bad);
      await new Promise<void>((resolve) =>
        socket.once("connect_error", () => resolve()),
      );
      socket.close();
      expect(lines.join("")).not.toContain(secret);
      expect(
        logged().find((line) => line.event === "socket.auth_failed"),
      ).toMatchObject({
        reason: "invalid_token",
      });
      expect(metrics.snapshot().counters).toMatchObject({
        "auth.failures{code=invalid_token,source=socket_handshake}": 1,
      });
    });

    it("refuses a handshake once shutdown started, without touching the database", async () => {
      const user = await registerUser("late");
      const findUnique = vi.spyOn(prisma.session, "findUnique");
      lifecycle.close();
      const socket = connect(user.accessToken);
      await new Promise<void>((resolve) =>
        socket.once("connect_error", () => resolve()),
      );
      socket.close();
      expect(findUnique).not.toHaveBeenCalled();
      expect(lifecycle.active()).toBe(0);
    });

    it("reports a missing token as missing_token", async () => {
      const socket = connect(undefined);
      await new Promise<void>((resolve) =>
        socket.once("connect_error", () => resolve()),
      );
      socket.close();
      expect(
        logged().find((line) => line.event === "socket.auth_failed"),
      ).toMatchObject({
        reason: "missing_token",
      });
    });

    it("logs a database failure during the handshake as an error class only", async () => {
      const user = await registerUser("hs");
      vi.spyOn(prisma.session, "findUnique").mockRejectedValue(secretError());
      lines = [];
      const socket = connect(user.accessToken);
      await new Promise<void>((resolve) =>
        socket.once("connect_error", () => resolve()),
      );
      socket.close();
      expect(lines.join("")).not.toContain(secret);
      expect(
        logged().find((line) => line.event === "socket.handshake_failed"),
      ).toMatchObject({
        level: "error",
        errorKind: "error",
      });
      // A database failure is not an authentication failure.
      expect(
        Object.keys(metrics.snapshot().counters).filter((key) =>
          key.startsWith("auth.failures"),
        ),
      ).toEqual([]);
    });

    it("logs a failed send as an error class and never the message text", async () => {
      const user = await registerUser("send");
      const roomId = await createRoom(user);
      const socket = await connectReady(realtime.url, user);
      const messageText = `${secret}-message-body`;
      vi.spyOn(prisma, "$transaction").mockRejectedValue(secretError());
      lines = [];
      const ack = await sendMessage(socket, { roomId, text: messageText });
      socket.close();
      expect(ack).toMatchObject({ error: { code: "INTERNAL_ERROR" } });
      expect(lines.join("")).not.toContain(secret);
      expect(
        logged().find((line) => line.event === "socket.message_send_failed"),
      ).toMatchObject({
        errorKind: "error",
      });
    });

    it("measures acks with an allow-listed outcome and a unit", async () => {
      const user = await registerUser("ack");
      instrumentSocketServer(realtime.io);
      const socket = await connectReady(realtime.url, user);
      const ack = await sendMessage(socket, {
        roomId: "no-such-room",
        text: "hello",
      });
      socket.close();
      expect(ack).toMatchObject({ error: { code: "ROOM_NOT_FOUND" } });
      await waitFor(
        () =>
          "socket.acks{event=message:send,outcome=ROOM_NOT_FOUND}" in
          metrics.snapshot().counters,
      );
      const snapshot = metrics.snapshot();
      expect(
        snapshot.histograms["socket.event_duration{event=message:send}"],
      ).toMatchObject({
        unit: "ms",
        count: 1,
      });
    });
  });
});

describe("logger", () => {
  it("writes the event name and flat fields, and a field cannot replace the event", () => {
    logger.info("test.event", { count: 2, flag: true, event: "forged" });
    expect(logged()).toEqual([
      expect.objectContaining({
        level: "info",
        event: "test.event",
        count: 2,
        flag: true,
      }),
    ]);
  });

  it("redacts well-known credential field names as a backstop", () => {
    logger.info("test.redaction", {
      authorization: "Bearer abc",
      cookie: "refresh=abc",
      password: "pw-value",
      token: "t-value",
      text: "hello-value",
    });
    const output = lines.join("");
    for (const secret of [
      "Bearer abc",
      "refresh=abc",
      "pw-value",
      "t-value",
      "hello-value",
    ])
      expect(output).not.toContain(secret);
  });
});
