import { EventEmitter } from "node:events";
import net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  io as createSocketClient,
  type Socket as ClientSocket,
} from "socket.io-client";
import app from "./app.js";
import { prisma } from "./lib/db.js";
import { lifecycle } from "./lib/lifecycle.js";
import { logger, setLogSink } from "./lib/logger.js";
import {
  installProcessHandlers,
  startServer,
  type ServerHandle,
} from "./server.js";
import {
  allowAllSends,
  cleanupTestData,
  connectReady,
  createRoom,
  registerUser,
  waitFor,
} from "./testing/harness.js";

// G3: graceful shutdown. Servers bind port 0, so no fixed port is taken from other test runs.
// Work that "holds" is a database call whose result is withheld until the test releases it.

const started: ServerHandle[] = [];
const sockets: ClientSocket[] = [];
const releases: (() => void)[] = [];
const rawConnections: net.Socket[] = [];

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  releases.push(release);
  return { promise, release };
}

async function start(
  options: Parameters<typeof startServer>[0] = {},
): Promise<ServerHandle> {
  const server = await startServer({
    port: 0,
    metricsIntervalMs: 0,
    ...options,
  });
  started.push(server);
  return server;
}

// Lets already-resolved promises and pending I/O callbacks run.
async function flush(): Promise<void> {
  for (let round = 0; round < 5; round += 1)
    await new Promise((resolve) => setImmediate(resolve));
}

type Held = { reached: Promise<void>; release: () => void };

// Replaces `target[method]`: call number `nth` waits for release() before it runs the real
// implementation; `onSettled` fires when that call's result is available.
function hold(
  target: object,
  method: string,
  onSettled: () => void,
  nth = 1,
): Held {
  const reached = deferred();
  const gate = deferred();
  let calls = 0;
  const original = (target as Record<string, (...a: unknown[]) => unknown>)[
    method
  ]!.bind(target);
  vi.spyOn(target as never, method as never).mockImplementation(((
    ...args: unknown[]
  ) => {
    calls += 1;
    if (calls !== nth) return original(...args);
    reached.release();
    return gate.promise.then(async () => {
      const result = await original(...args);
      onSettled();
      return result;
    });
  }) as never);
  return { reached: reached.promise, release: gate.release };
}

// Database close is recorded instead of performed, so ordering can be asserted.
function recordDatabaseClose(events: string[]): void {
  vi.spyOn(prisma, "$disconnect").mockImplementation((async () => {
    events.push("database closed");
  }) as never);
}

function rawClient(url: string, token: string): ClientSocket {
  const socket = createSocketClient(url, {
    auth: { token },
    reconnection: false,
    transports: ["websocket"],
  });
  sockets.push(socket);
  return socket;
}

beforeEach(() => {
  allowAllSends();
});

afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const socket of sockets.splice(0)) socket.close();
  for (const connection of rawConnections.splice(0)) connection.destroy();
  for (const server of started.splice(0)) {
    await server.shutdown("test");
    server.httpServer.closeAllConnections();
  }
  lifecycle.reopen();
  setLogSink(undefined);
  vi.restoreAllMocks();
  vi.useRealTimers();
  await cleanupTestData();
});

describe("startServer / shutdown", () => {
  it("stops accepting connections, drops sockets so clients reconnect, and closes Prisma", async () => {
    const server = await start();
    const url = `http://127.0.0.1:${server.port}`;
    expect((await fetch(`${url}/api/ready`)).status).toBe(200);
    const user = await registerUser("shutdown");
    const socket = await connectReady(url, user);
    sockets.push(socket);
    const reasons: string[] = [];
    socket.on("disconnect", (reason) => reasons.push(reason));
    const disconnect = vi.spyOn(prisma, "$disconnect");

    const result = await server.shutdown("test");

    expect(result).toMatchObject({ completed: true, pendingWork: 0 });
    // "io server disconnect" would stop socket.io-client from reconnecting; a shutdown must
    // look like a lost transport so the client's own reconnect logic takes over.
    await waitFor(() => reasons.length > 0);
    expect(reasons).toEqual(["transport close"]);
    expect(disconnect).toHaveBeenCalledTimes(1);
    await expect(fetch(`${url}/api/health`)).rejects.toThrow();
    expect(server.httpServer.listening).toBe(false);
    expect(server.io.of("/").sockets.size).toBe(0);
  });

  it("reports not ready as soon as shutdown starts and is idempotent", async () => {
    const server = await start();
    const first = server.shutdown("one");
    const second = server.shutdown("two");
    expect(second).toBe(first);
    const ready = await app.request("/api/ready");
    expect(ready.status).toBe(503);
    expect(ready.headers.get("Retry-After")).toBe("5");
    await first;
  });

  it("clears the purge, metrics and sweep timers", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const server = await start({ metricsIntervalMs: 60_000 });
    expect(vi.getTimerCount()).toBe(3);
    await server.shutdown("test");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("shutdown waits for every kind of database work before closing Prisma", () => {
  // Starts a shutdown while the held work is still running, proves the database stayed open,
  // then lets the work finish and expects the close to come strictly after it.
  async function expectWaits(
    server: ServerHandle,
    events: string[],
    held: Held,
  ): Promise<void> {
    await held.reached;
    const shutdown = server.shutdown("test");
    await flush();
    expect(events).toEqual([]);
    held.release();
    expect(await shutdown).toMatchObject({ completed: true, pendingWork: 0 });
    expect(events).toEqual(["work finished", "database closed"]);
  }

  it("a message being stored", async () => {
    const server = await start();
    const user = await registerUser("send");
    const roomId = await createRoom(user);
    const socket = await connectReady(`http://127.0.0.1:${server.port}`, user);
    sockets.push(socket);
    const events: string[] = [];
    recordDatabaseClose(events);
    const held = hold(prisma, "$transaction", () =>
      events.push("work finished"),
    );
    socket.emit("message:send", { roomId, text: "draining" }, () => {});
    await expectWaits(server, events, held);
  });

  it("an HTTP request whose handler is still running", async () => {
    const server = await start();
    const user = await registerUser("http");
    const events: string[] = [];
    recordDatabaseClose(events);
    const held = hold(prisma.session, "findUnique", () =>
      events.push("work finished"),
    );
    const response = fetch(`http://127.0.0.1:${server.port}/api/rooms`, {
      headers: { Authorization: `Bearer ${user.accessToken}` },
    });
    await expectWaits(server, events, held);
    expect((await response).status).toBe(200);
  });

  it("a socket handshake", async () => {
    const server = await start();
    const user = await registerUser("handshake");
    const events: string[] = [];
    recordDatabaseClose(events);
    const held = hold(prisma.session, "findUnique", () =>
      events.push("work finished"),
    );
    rawClient(`http://127.0.0.1:${server.port}`, user.accessToken);
    await expectWaits(server, events, held);
  });

  it("connection initialisation after the handshake", async () => {
    const server = await start();
    const user = await registerUser("setup");
    const events: string[] = [];
    recordDatabaseClose(events);
    // Call 1 is the handshake's session lookup, call 2 the setup's final check.
    const held = hold(
      prisma.session,
      "findUnique",
      () => events.push("work finished"),
      2,
    );
    rawClient(`http://127.0.0.1:${server.port}`, user.accessToken);
    await expectWaits(server, events, held);
  });

  it("an auth:refresh", async () => {
    const server = await start();
    const user = await registerUser("refresh");
    const socket = await connectReady(`http://127.0.0.1:${server.port}`, user);
    sockets.push(socket);
    const events: string[] = [];
    recordDatabaseClose(events);
    const held = hold(prisma.session, "findUnique", () =>
      events.push("work finished"),
    );
    socket.emit("auth:refresh", { token: user.accessToken }, () => {});
    await expectWaits(server, events, held);
  });

  it("a purge that is running", async () => {
    const events: string[] = [];
    recordDatabaseClose(events);
    // The first $transaction after this point is the startup purge of idempotency keys.
    const held = hold(prisma, "$transaction", () =>
      events.push("work finished"),
    );
    const server = await start();
    await expectWaits(server, events, held);
  });

  it("a readiness query that already timed out", async () => {
    const server = await start();
    const events: string[] = [];
    recordDatabaseClose(events);
    const query = deferred();
    vi.spyOn(prisma, "$queryRaw").mockReturnValue(
      query.promise.then(() => {
        events.push("work finished");
      }) as never,
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = app.request("/api/ready");
    await vi.advanceTimersByTimeAsync(2000);
    expect((await pending).status).toBe(503);
    vi.useRealTimers();
    // The probe answered, but its query has not finished.
    const shutdown = server.shutdown("test");
    await flush();
    expect(events).toEqual([]);
    query.release();
    expect(await shutdown).toMatchObject({ completed: true, pendingWork: 0 });
    expect(events).toEqual(["work finished", "database closed"]);
  });
});

describe("shutdown budget", () => {
  it("creates no sweep timer when the last work ends after the budget", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const server = await start({ shutdownTimeoutMs: 100 });
    const user = await registerUser("late");
    const roomId = await createRoom(user);
    const socket = await connectReady(`http://127.0.0.1:${server.port}`, user);
    sockets.push(socket);
    // A half-sent request keeps the HTTP close pending after the last task ended.
    const stalled = net.connect(server.port, "127.0.0.1");
    rawConnections.push(stalled);
    await new Promise<void>((resolve) => stalled.once("connect", resolve));
    stalled.write("GET /api/health HTTP/1.1\r\nHost: localhost\r\n");
    const held = hold(prisma, "$transaction", () => {});
    socket.emit("message:send", { roomId, text: "late" }, () => {});
    await held.reached;

    const result = await server.shutdown("test");
    expect(result).toMatchObject({ completed: false, pendingWork: 1 });
    expect(vi.getTimerCount()).toBe(0);

    // The last task ends after the result was returned. The drain carries on in the
    // background, and it must not start sweeping connections for a shutdown that is over,
    // even though the HTTP server is still open.
    held.release();
    await lifecycle.whenIdle();
    await flush();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears a running sweep before it returns when the HTTP close is delayed", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const server = await start({ shutdownTimeoutMs: 300 });
    // A connection that sent only part of a request is neither idle nor registered work, so
    // the HTTP server cannot finish closing while it stays open.
    const stalled = net.connect(server.port, "127.0.0.1");
    rawConnections.push(stalled);
    await new Promise<void>((resolve) => stalled.once("connect", resolve));
    stalled.write("GET /api/health HTTP/1.1\r\nHost: localhost\r\n");
    await flush();
    await lifecycle.whenIdle();
    // The two purge timers.
    expect(vi.getTimerCount()).toBe(2);

    const shutdown = server.shutdown("test");
    await flush();
    // The work is idle at once, so the sweep exists while the close is pending.
    expect(vi.getTimerCount()).toBe(1);
    const result = await shutdown;

    expect(result).toMatchObject({ completed: false, pendingWork: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });
  it("returns incomplete and leaves the database open when work outlasts the budget", async () => {
    const server = await start({ shutdownTimeoutMs: 100 });
    const user = await registerUser("stuck");
    const roomId = await createRoom(user);
    const socket = await connectReady(`http://127.0.0.1:${server.port}`, user);
    sockets.push(socket);
    const disconnect = vi.spyOn(prisma, "$disconnect");
    const held = hold(prisma, "$transaction", () => {});
    const lines: string[] = [];
    const previousLevel = logger.level;
    logger.level = "error";
    setLogSink((line) => lines.push(line));
    socket.emit("message:send", { roomId, text: "stuck" }, () => {});
    await held.reached;

    const result = await server.shutdown("test");
    logger.level = previousLevel;

    expect(result).toMatchObject({ completed: false, pendingWork: 1 });
    // Nothing cancels the running write, so the connection it uses must not be closed.
    expect(disconnect).not.toHaveBeenCalled();
    expect(
      lines.map((line) => JSON.parse(line) as Record<string, unknown>),
    ).toContainEqual(
      expect.objectContaining({ event: "shutdown.incomplete", pendingWork: 1 }),
    );
    held.release();
    await flush();
    expect(disconnect).not.toHaveBeenCalled();
  });

  it("applies one budget to draining and closing the database together", async () => {
    const server = await start({ shutdownTimeoutMs: 150 });
    vi.spyOn(prisma, "$disconnect").mockReturnValue(
      new Promise(() => {}) as never,
    );
    const startedAt = performance.now();
    const result = await server.shutdown("test");
    expect(result).toMatchObject({ completed: false, pendingWork: 0 });
    // Draining took no time here; the whole budget went to the database close.
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(140);
    expect(performance.now() - startedAt).toBeLessThan(2000);
  });

  it("completes when slow work ends inside the budget", async () => {
    const server = await start({ shutdownTimeoutMs: 300 });
    const user = await registerUser("slow");
    const roomId = await createRoom(user);
    const socket = await connectReady(`http://127.0.0.1:${server.port}`, user);
    sockets.push(socket);
    const events: string[] = [];
    recordDatabaseClose(events);
    const held = hold(prisma, "$transaction", () =>
      events.push("work finished"),
    );
    socket.emit("message:send", { roomId, text: "slow" }, () => {});
    await held.reached;
    const shutdown = server.shutdown("test");
    setTimeout(held.release, 50);
    expect(await shutdown).toMatchObject({ completed: true });
    expect(events).toEqual(["work finished", "database closed"]);
  });
});

describe("installProcessHandlers", () => {
  function setup(result: { completed: boolean }) {
    const emitter = new EventEmitter();
    const shutdown = vi.fn(async () => ({
      ...result,
      durationMs: 1,
      pendingWork: result.completed ? 0 : 1,
    }));
    const exit = vi.fn();
    installProcessHandlers(
      { shutdown },
      { process: emitter, exit, failsafeMs: 60_000 },
    );
    return { emitter, shutdown, exit };
  }

  it.each(["SIGTERM", "SIGINT"])(
    "%s shuts down gracefully and exits 0 when it completed",
    async (signal) => {
      const { emitter, shutdown, exit } = setup({ completed: true });
      emitter.emit(signal);
      await waitFor(() => exit.mock.calls.length > 0);
      expect(shutdown).toHaveBeenCalledWith(signal);
      expect(exit).toHaveBeenCalledWith(0);
    },
  );

  it("exits 1 explicitly when the shutdown did not complete", async () => {
    const { emitter, exit } = setup({ completed: false });
    emitter.emit("SIGTERM");
    await waitFor(() => exit.mock.calls.length > 0);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("exits 1 when the shutdown itself fails", async () => {
    const emitter = new EventEmitter();
    const exit = vi.fn();
    installProcessHandlers(
      { shutdown: () => Promise.reject(new Error("synthetic-secret")) },
      { process: emitter, exit, failsafeMs: 60_000 },
    );
    emitter.emit("SIGTERM");
    await waitFor(() => exit.mock.calls.length > 0);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("logs an uncaught exception as an error class only, shuts down and exits 1", async () => {
    const { emitter, shutdown, exit } = setup({ completed: true });
    const lines: string[] = [];
    const previousLevel = logger.level;
    logger.level = "fatal";
    setLogSink((line) => lines.push(line));
    emitter.emit("uncaughtException", new Error("synthetic-secret-kaboom"));
    await waitFor(() => exit.mock.calls.length > 0);
    logger.level = previousLevel;
    expect(shutdown).toHaveBeenCalledWith("uncaughtException");
    expect(exit).toHaveBeenCalledWith(1);
    expect(lines.join("")).not.toContain("synthetic-secret");
    expect(JSON.parse(lines[0]!)).toMatchObject({
      level: "fatal",
      event: "process.uncaught_exception",
      errorKind: "error",
    });
  });
});
