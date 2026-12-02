import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { io as createSocketClient } from "socket.io-client";
import { prisma } from "./lib/db.js";
import {
  createSession,
  markFamilyRevoked,
  rotateSession,
  unmarkFamilyRevoked,
  verifyAccessToken,
} from "./lib/session.js";
import {
  allowAllSends,
  cleanupTestData,
  collectLive,
  connectOnSessionReady,
  connectReady,
  createRoom,
  emitAck,
  expectMessage,
  joinRoom,
  registerUser,
  requestHeads,
  sendMessage,
  startRealtime,
  type TestRealtime,
  type TestSocket,
  type TestUser,
} from "./testing/harness.js";
import type { Ack, AuthRefreshResult, SessionReady } from "./ws/events.js";
import type { SocketServerOptions } from "./ws/socket.js";

async function newFamily(account: TestUser) {
  const credentials = await createSession(account.user.id);
  return { ...credentials, user: account.user };
}

async function rotate(refreshToken: string) {
  const credentials = await rotateSession(refreshToken);
  if (credentials.status !== "ok") throw new Error("fixture rotation failed");
  return credentials;
}

function requestAuthRefresh(
  socket: TestSocket,
  token: string,
): Promise<Ack<AuthRefreshResult>> {
  return emitAck((ack) => socket.emit("auth:refresh", { token }, ack));
}

// Hold an already-read DB result so a registry decision or another refresh can overtake it.
function holdSessionRead(sessionId: string) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const query = prisma.session.findUnique.bind(prisma.session);
  const spy = vi.spyOn(prisma.session, "findUnique").mockImplementation((async (
    args: unknown,
  ) => {
    const input = args as Parameters<typeof query>[0];
    const result = await query(input);
    if (input.where.id === sessionId) {
      entered.resolve();
      await release.promise;
    }
    return result;
  }) as typeof prisma.session.findUnique);
  return {
    entered: entered.promise,
    release: release.resolve,
    restore: () => {
      release.resolve();
      spy.mockRestore();
    },
  };
}

describe("auth:refresh keeps the connection alive (B3)", () => {
  let realtime: TestRealtime;
  let alice: TestUser;
  let bob: TestUser;
  let roomId: string;
  let beforeEmit: SocketServerOptions["onBeforeBroadcast"];
  let setupStage: SocketServerOptions["onSetupStage"];

  beforeAll(async () => {
    allowAllSends();
    realtime = await startRealtime({
      onBeforeBroadcast: (message) => beforeEmit?.(message),
      onSetupStage: async (socket, stage) => setupStage?.(socket, stage),
    });
    alice = await registerUser("alice");
    bob = await registerUser("bob");
    roomId = await createRoom(alice);
    await joinRoom(bob, roomId);
  });
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => {
    beforeEmit = undefined;
    setupStage = undefined;
    vi.useRealTimers();
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await realtime.close();
    await cleanupTestData();
    await prisma.$disconnect();
  });

  it.each(["before", "after"])(
    "receives on the same socket when re-auth completes %s the emit",
    async (order) => {
      const family = await newFamily(bob);
      vi.setSystemTime(Date.now() + 1_000);
      const rotated = await rotate(family.refreshToken);
      const sender = await connectReady(realtime.url, alice);
      const receiver = await connectReady(realtime.url, family);
      const live = collectLive(receiver);
      const serverSocket = realtime.io.sockets.sockets.get(receiver.id!)!;
      const { sessionId } = await verifyAccessToken(rotated.accessToken);
      const paused = holdSessionRead(sessionId);
      try {
        const renewed = requestAuthRefresh(receiver, rotated.accessToken);
        await paused.entered;
        beforeEmit = async () => {
          if (order === "before") {
            paused.release();
            expect(await renewed).toEqual({ expiresAt: rotated.expiresAt });
          }
        };
        const sent = expectMessage(
          await sendMessage(sender, { roomId, text: order }),
        );
        await requestHeads(receiver);
        expect(live.map(({ id }) => id)).toEqual([sent.id]);
        expect(serverSocket.data.sessionId).toBe(
          order === "before" ? sessionId : family.sessionId,
        );

        paused.release();
        expect(await renewed).toEqual({ expiresAt: rotated.expiresAt });
        expect(receiver.connected).toBe(true);
        expect(serverSocket.data.sessionId).toBe(sessionId);
      } finally {
        paused.restore();
        sender.disconnect();
        receiver.disconnect();
      }
    },
  );

  it("refuses and disconnects a token from a different family", async () => {
    const receiver = await connectReady(realtime.url, bob);
    try {
      const other = await newFamily(bob);
      const disconnected = new Promise((resolve) =>
        receiver.once("disconnect", resolve),
      );
      expect(
        await requestAuthRefresh(receiver, other.accessToken),
      ).toMatchObject({
        error: { code: "INVALID_SESSION" },
      });
      expect(await disconnected).toBe("io server disconnect");
    } finally {
      receiver.disconnect();
    }
  });

  it("blocks broadcasts and disconnects if the family is revoked during DB confirmation", async () => {
    const family = await newFamily(bob);
    const rotated = await rotate(family.refreshToken);
    const { sessionId } = await verifyAccessToken(rotated.accessToken);
    const sender = await connectReady(realtime.url, alice);
    const receiver = await connectReady(realtime.url, family);
    const paused = holdSessionRead(sessionId);
    const live = collectLive(receiver);
    let mark: symbol | undefined;
    try {
      const renewed = requestAuthRefresh(receiver, rotated.accessToken);
      await paused.entered;
      mark = markFamilyRevoked(family.sessionId);
      expectMessage(
        await sendMessage(sender, { roomId, text: "during revocation" }),
      );
      await requestHeads(receiver);
      expect(live).toEqual([]);

      const disconnected = new Promise((resolve) =>
        receiver.once("disconnect", resolve),
      );
      paused.release();
      expect(await renewed).toMatchObject({
        error: { code: "INVALID_SESSION" },
      });
      expect(await disconnected).toBe("io server disconnect");
      expectMessage(
        await sendMessage(sender, { roomId, text: "after disconnect" }),
      );
      expect(live).toEqual([]);
    } finally {
      paused.restore();
      if (mark) unmarkFamilyRevoked(family.sessionId, mark);
      sender.disconnect();
      receiver.disconnect();
    }
  });

  it("delivers over an hour without reconnecting when re-auth runs every 14 minutes", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    // The sockets use real WebSockets. Keep transport heartbeat timers outside the simulated
    // hour so advancing the clock drives the actual access-expiry timers independently.
    const engine = realtime.io.engine;
    const originalPingInterval = engine.opts.pingInterval;
    engine.opts.pingInterval = 2 * 60 * 60 * 1_000;
    const aliceSession = await newFamily(alice);
    const bobSession = await newFamily(bob);
    const { socket: sender } = await connectOnSessionReady(
      realtime.url,
      aliceSession,
    );
    const { socket: receiver } = await connectOnSessionReady(
      realtime.url,
      bobSession,
    );
    const socketId = receiver.id;
    const disconnected = vi.fn();
    receiver.on("disconnect", disconnected);
    const live = collectLive(receiver);
    const sentIds: string[] = [];
    let aliceRefresh = aliceSession.refreshToken;
    let bobRefresh = bobSession.refreshToken;
    try {
      for (const minute of [14, 28, 42, 56, 60]) {
        await vi.advanceTimersByTimeAsync(
          (minute === 60 ? 4 : 14) * 60 * 1_000,
        );
        if (minute !== 60) {
          const nextAlice = await rotate(aliceRefresh);
          const nextBob = await rotate(bobRefresh);
          expect(
            await requestAuthRefresh(sender, nextAlice.accessToken),
          ).toEqual({
            expiresAt: nextAlice.expiresAt,
          });
          expect(
            await requestAuthRefresh(receiver, nextBob.accessToken),
          ).toEqual({
            expiresAt: nextBob.expiresAt,
          });
          aliceRefresh = nextAlice.refreshToken;
          bobRefresh = nextBob.refreshToken;
        }
        const sent = expectMessage(
          await sendMessage(sender, { roomId, text: `minute ${minute}` }),
        );
        sentIds.push(sent.id);
        await requestHeads(receiver);
        expect(live.map(({ id }) => id)).toEqual(sentIds);
        expect(receiver.id).toBe(socketId);
        expect(disconnected).not.toHaveBeenCalled();
      }
    } finally {
      sender.disconnect();
      receiver.disconnect();
      engine.opts.pingInterval = originalPingInterval;
    }
  });

  it("defers re-auth during pending without changing the session", async () => {
    const family = await newFamily(bob);
    vi.setSystemTime(Date.now() + 1_000);
    const rotated = await rotate(family.refreshToken);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    setupStage = async (socket, stage) => {
      if (socket.data.userId !== bob.user.id || stage !== "postJoin") return;
      entered.resolve();
      await release.promise;
    };
    const receiver: TestSocket = createSocketClient(realtime.url, {
      auth: { token: family.accessToken },
      reconnection: false,
      transports: ["websocket"],
    });
    const ready = new Promise<SessionReady>((resolve, reject) => {
      receiver.once("session:ready", resolve);
      receiver.once("connect_error", reject);
    });
    try {
      await entered.promise;
      expect(
        await requestAuthRefresh(receiver, rotated.accessToken),
      ).toMatchObject({
        error: { code: "SESSION_SETUP_PENDING" },
      });
      const serverSocket = realtime.io.sockets.sockets.get(receiver.id!)!;
      expect(serverSocket.data.sessionId).toBe(family.sessionId);
      expect(serverSocket.data.expiresAt).toBe(Date.parse(family.expiresAt));
      release.resolve();
      await ready;
      expect(await requestAuthRefresh(receiver, rotated.accessToken)).toEqual({
        expiresAt: rotated.expiresAt,
      });
      expect(receiver.connected).toBe(true);
    } finally {
      release.resolve();
      receiver.disconnect();
    }
  });

  it("keeps the newest expiry and session when an older refresh finishes last", async () => {
    const family = await newFamily(bob);
    const receiver = await connectReady(realtime.url, family);
    vi.setSystemTime(Date.now() + 1_000);
    const older = await rotate(family.refreshToken);
    vi.setSystemTime(Date.now() + 1_000);
    const newer = await rotate(older.refreshToken);
    const paused = holdSessionRead(
      (await verifyAccessToken(older.accessToken)).sessionId,
    );
    try {
      const olderAck = requestAuthRefresh(receiver, older.accessToken);
      await paused.entered;
      expect(await requestAuthRefresh(receiver, newer.accessToken)).toEqual({
        expiresAt: newer.expiresAt,
      });
      paused.release();
      expect(await olderAck).toEqual({ expiresAt: newer.expiresAt });
      const serverSocket = realtime.io.sockets.sockets.get(receiver.id!)!;
      const { sessionId, expiresAt } = await verifyAccessToken(
        newer.accessToken,
      );
      expect(serverSocket.data).toMatchObject({ sessionId, expiresAt });
      expect(
        serverSocket.rooms.has(`exp:${Math.ceil(expiresAt / 10_000)}`),
      ).toBe(true);
    } finally {
      paused.restore();
      receiver.disconnect();
    }
  });
});
