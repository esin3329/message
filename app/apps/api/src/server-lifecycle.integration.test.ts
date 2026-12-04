import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Socket as ClientSocket } from "socket.io-client";
import app from "./app.js";
import { prisma } from "./lib/db.js";
import { setShuttingDown } from "./lib/lifecycle.js";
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

const started: ServerHandle[] = [];
const sockets: ClientSocket[] = [];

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

beforeEach(() => {
  allowAllSends();
});

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  await Promise.all(started.splice(0).map((server) => server.shutdown("test")));
  setShuttingDown(false);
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

    expect(result.forced).toBe(false);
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

  it("clears the purge and metrics timers", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const server = await start({ metricsIntervalMs: 60_000 });
    expect(vi.getTimerCount()).toBe(3);
    await server.shutdown("test");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("lets a message that is being stored finish before the database closes", async () => {
    const server = await start();
    const url = `http://127.0.0.1:${server.port}`;
    const user = await registerUser("drain");
    const roomId = await createRoom(user);
    const socket = await connectReady(url, user);
    sockets.push(socket);

    const events: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reachedStore!: () => void;
    const storing = new Promise<void>((resolve) => {
      reachedStore = resolve;
    });
    const transaction = prisma.$transaction.bind(prisma);
    vi.spyOn(prisma, "$transaction").mockImplementation(((
      ...args: Parameters<typeof transaction>
    ) => {
      reachedStore();
      return held.then(async () => {
        const result = await (transaction as (...a: unknown[]) => unknown)(
          ...args,
        );
        events.push("stored");
        return result;
      });
    }) as never);
    const disconnect = vi.spyOn(prisma, "$disconnect");
    disconnect.mockImplementation(async () => {
      events.push("database closed");
    });

    socket.emit("message:send", { roomId, text: "draining" }, () => {});
    await storing;
    const shutdown = server.shutdown("test");
    release();
    const result = await shutdown;

    expect(result.forced).toBe(false);
    expect(events).toEqual(["stored", "database closed"]);
  });

  it("cuts a stuck handler after the timeout and says so", async () => {
    const server = await start({ shutdownTimeoutMs: 150 });
    const url = `http://127.0.0.1:${server.port}`;
    const user = await registerUser("stuck");
    const roomId = await createRoom(user);
    const socket = await connectReady(url, user);
    sockets.push(socket);
    let reachedStore!: () => void;
    const storing = new Promise<void>((resolve) => {
      reachedStore = resolve;
    });
    vi.spyOn(prisma, "$transaction").mockImplementation((() => {
      reachedStore();
      return new Promise(() => {});
    }) as never);
    const lines: string[] = [];
    const previousLevel = logger.level;
    logger.level = "warn";
    setLogSink((line) => lines.push(line));

    socket.emit("message:send", { roomId, text: "stuck" }, () => {});
    await storing;
    const result = await server.shutdown("test");
    logger.level = previousLevel;

    expect(result.forced).toBe(true);
    expect(lines.some((line) => line.includes('"shutdown.forced"'))).toBe(true);
    expect(server.httpServer.listening).toBe(false);
  });
});

describe("installProcessHandlers", () => {
  function setup(result: { forced: boolean }) {
    const emitter = new EventEmitter();
    const shutdown = vi.fn(async () => ({ ...result, durationMs: 1 }));
    const exit = vi.fn();
    installProcessHandlers(
      { shutdown },
      { process: emitter, exit, failsafeMs: 60_000 },
    );
    return { emitter, shutdown, exit };
  }

  it.each(["SIGTERM", "SIGINT"])(
    "%s shuts down gracefully and exits 0",
    async (signal) => {
      const { emitter, shutdown, exit } = setup({ forced: false });
      emitter.emit(signal);
      await waitFor(() => exit.mock.calls.length > 0);
      expect(shutdown).toHaveBeenCalledWith(signal);
      expect(exit).toHaveBeenCalledWith(0);
    },
  );

  it("exits 1 when the shutdown had to cut connections", async () => {
    const { emitter, exit } = setup({ forced: true });
    emitter.emit("SIGTERM");
    await waitFor(() => exit.mock.calls.length > 0);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("logs an uncaught exception, shuts down and exits 1", async () => {
    const { emitter, shutdown, exit } = setup({ forced: false });
    const lines: string[] = [];
    const previousLevel = logger.level;
    logger.level = "fatal";
    setLogSink((line) => lines.push(line));
    emitter.emit("uncaughtException", new Error("kaboom"));
    await waitFor(() => exit.mock.calls.length > 0);
    logger.level = previousLevel;
    expect(shutdown).toHaveBeenCalledWith("uncaughtException");
    expect(exit).toHaveBeenCalledWith(1);
    expect(JSON.parse(lines[0])).toMatchObject({
      level: "fatal",
      event: "process.uncaught_exception",
      err: { message: "kaboom" },
    });
  });
});
