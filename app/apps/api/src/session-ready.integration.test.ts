import {
  afterAll,
  beforeAll,
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { io as createSocketClient } from "socket.io-client";
import { Namespace } from "socket.io";
import { randomUUID } from "node:crypto";
import { prisma } from "./lib/db.js";
import {
  createSession,
  markFamilyRevoked,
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
  expectMessage,
  getMessages,
  joinRoom,
  registerUser,
  requestHeads,
  sendMessage,
  startRealtime,
  type TestRealtime,
  type TestSocket,
  type TestUser,
} from "./testing/harness.js";
import type { SessionReady } from "./ws/events.js";
import type { SocketServerOptions } from "./ws/socket.js";

// B2/E1: the server side of the reconnect sync. session:ready is the anchor the client syncs
// against, and the exclusion rooms (pending / revoked / started expiry buckets) replace the
// per-recipient checks the broadcast used to do.

async function familyIdOf(user: TestUser): Promise<string> {
  const session = await prisma.session.findFirst({
    where: { userId: user.user.id },
    orderBy: { createdAt: "desc" },
    select: { familyId: true },
  });
  if (!session) throw new Error("no session for user");
  return session.familyId;
}

describe("session:ready and the exclusion rooms (B2/E1)", () => {
  let realtime: TestRealtime;
  let alice: TestUser;
  let bob: TestUser;
  let roomId: string;
  const restored: Array<() => void> = [];
  let onSetupStage:
    NonNullable<SocketServerOptions["onSetupStage"]> | undefined;
  let queries: string[] | undefined;
  let queriesBeforeBroadcast: string[] | undefined;
  // The expiry clock seam: production reads Date.now(); the test moves it past the bucket.
  let fakeNow = Date.now();

  beforeAll(async () => {
    allowAllSends();
    prisma.$on("query", ({ query }) => queries?.push(query));
    realtime = await startRealtime({
      now: () => fakeNow,
      onSetupStage: async (socket, stage) => onSetupStage?.(socket, stage),
      onBeforeBroadcast: () => {
        if (queries) queriesBeforeBroadcast = [...queries];
      },
    });
    alice = await registerUser("alice");
    bob = await registerUser("bob");
    roomId = await createRoom(alice);
    await joinRoom(bob, roomId);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await realtime.close();
    await cleanupTestData();
    await prisma.$disconnect();
  });
  afterEach(() => {
    for (const restore of restored.splice(0)) restore();
    fakeNow = Date.now();
    onSetupStage = undefined;
    queries = undefined;
  });

  it("announces the member rooms with their heads once setup finished", async () => {
    for (let n = 1; n <= 3; n += 1) {
      const sender = await connectReady(realtime.url, alice);
      expectMessage(await sendMessage(sender, { roomId, text: `h${n}` }));
      sender.disconnect();
    }
    const { socket, ready } = await connectOnSessionReady(realtime.url, bob);
    try {
      expect(ready.rooms).toEqual([{ roomId, lastSeq: 3 }]);
    } finally {
      socket.disconnect();
    }
  });

  it.each(["joined", "postJoin"] as const)(
    "recovers messages saved while setup is paused at %s via ready and legacy heads",
    async (pausedStage) => {
      const sender = await connectReady(realtime.url, alice);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      onSetupStage = async (socket, stage) => {
        if (socket.data.userId !== bob.user.id || stage !== pausedStage) return;
        expect(socket.rooms.has("pending")).toBe(true);
        expect(socket.rooms.has(`conversation:${roomId}`)).toBe(true);
        entered.resolve();
        await release.promise;
      };
      const receiver: TestSocket = createSocketClient(realtime.url, {
        auth: { token: bob.accessToken },
        reconnection: false,
        transports: ["websocket"],
      });
      const live = collectLive(receiver);
      const ready = new Promise<SessionReady>((resolve, reject) => {
        receiver.once("session:ready", resolve);
        receiver.once("connect_error", reject);
      });
      try {
        await entered.promise;
        const before = expectMessage(
          await sendMessage(sender, { roomId, text: "stored during pending" }),
        );
        // The ack on this same connection is a packet-order barrier for the prior emit.
        expect(await requestHeads(receiver)).toMatchObject({
          error: { code: "SESSION_SETUP_PENDING" },
        });
        expect(live).toEqual([]);

        release.resolve();
        const heads = { rooms: [{ roomId, lastSeq: before.seq }] };
        expect(await ready).toEqual(heads);
        // A P0 client ignores session:ready and discovers the same head on its sync:heads poll.
        const legacyHeads = await requestHeads(receiver);
        expect(legacyHeads).toEqual(heads);

        for (const trigger of [await ready, legacyHeads]) {
          expect(trigger).toEqual(heads);
          const response = await getMessages(
            bob,
            roomId,
            `?afterSeq=${before.seq - 1}`,
          );
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({
            messages: [{ id: before.id, seq: before.seq }],
            hasMore: false,
          });
        }
        const after = expectMessage(
          await sendMessage(sender, { roomId, text: "delivered after ready" }),
        );
        await requestHeads(receiver);
        expect(live.map(({ id }) => id)).toEqual([after.id]);
      } finally {
        release.resolve();
        receiver.disconnect();
        sender.disconnect();
      }
    },
  );

  it("keeps a decided revocation out of the broadcast, and a rolled-back one restores delivery", async () => {
    const receiver = await connectReady(realtime.url, bob);
    const sender = await connectReady(realtime.url, alice);
    const live: string[] = [];
    receiver.on("message:new", (message) => live.push(message.id));
    try {
      const familyId = await familyIdOf(bob);
      // The revocation is decided (marked) but not committed: the socket must stop receiving.
      const owner = markFamilyRevoked(familyId);
      const blocked = expectMessage(
        await sendMessage(sender, { roomId, text: "while revoked" }),
      );
      expect(live).toEqual([]);
      // The decision rolled back (the DB write failed): delivery is restored. The blocked row
      // stays recoverable through the ordinary afterSeq path, like any missed broadcast (B1).
      unmarkFamilyRevoked(familyId, owner);
      const again = expectMessage(
        await sendMessage(sender, { roomId, text: "after rollback" }),
      );
      await vi.waitFor(() => expect(live).toEqual([again.id]));
      const response = await getMessages(bob, roomId, `?afterSeq=0`);
      const body = (await response.json()) as {
        messages: Array<{ id: string }>;
      };
      expect(
        body.messages
          .map((message) => message.id)
          .filter((id) => id === blocked.id),
      ).toEqual([blocked.id]);
    } finally {
      receiver.disconnect();
      sender.disconnect();
    }
  });

  it("blocks a socket whose expiry bucket already started, even with its timer still pending", async () => {
    const receiver = await connectReady(realtime.url, bob);
    const sender = await connectReady(realtime.url, alice);
    const live: string[] = [];
    receiver.on("message:new", (message) => live.push(message.id));
    try {
      // Simulate a timer still pending 30s after the verified access expiry.
      fakeNow = (await verifyAccessToken(bob.accessToken)).expiresAt + 30_000;
      expect(receiver.connected).toBe(true);
      expectMessage(
        await sendMessage(sender, { roomId, text: "too late for bob" }),
      );
      await requestHeads(receiver);
      expect(live).toEqual([]);
      fakeNow = Date.now();
      const fresh = expectMessage(
        await sendMessage(sender, { roomId, text: "back in time" }),
      );
      await vi.waitFor(() => expect(live).toEqual([fresh.id]));
    } finally {
      fakeNow = Date.now();
      receiver.disconnect();
      sender.disconnect();
    }
  });

  it("excludes a socket when the DB session expires before its JWT", async () => {
    const session = await createSession(bob.user.id);
    const expiresAt = new Date(Date.now() + 60_000);
    await prisma.session.update({
      where: { id: session.sessionId },
      data: { expiresAt },
    });
    const receiver = await connectReady(realtime.url, {
      ...bob,
      accessToken: session.accessToken,
    });
    const sender = await connectReady(realtime.url, alice);
    const live = collectLive(receiver);
    try {
      fakeNow = expiresAt.getTime() + 30_000;
      expect(fakeNow).toBeLessThan(Date.parse(session.expiresAt));
      expectMessage(
        await sendMessage(sender, { roomId, text: "past absolute expiry" }),
      );
      await requestHeads(receiver);
      expect(live).toEqual([]);
    } finally {
      receiver.disconnect();
      sender.disconnect();
    }
  });

  it("rejects and disconnects a sender as soon as its family is marked", async () => {
    const session = await createSession(bob.user.id);
    const sender = await connectReady(realtime.url, {
      ...bob,
      accessToken: session.accessToken,
    });
    const mark = markFamilyRevoked(session.sessionId);
    try {
      const disconnected = new Promise((resolve) =>
        sender.once("disconnect", resolve),
      );
      expect(
        await sendMessage(sender, { roomId, text: "revoked send" }),
      ).toMatchObject({
        error: { code: "INVALID_SESSION" },
      });
      expect(await disconnected).toBe("io server disconnect");
      expect(
        await prisma.message.count({ where: { roomId, text: "revoked send" } }),
      ).toBe(0);
    } finally {
      unmarkFamilyRevoked(session.sessionId, mark);
      sender.disconnect();
    }
  });

  it("authorizes with one Prisma query inside the write transaction and makes no DB calls after commit", async () => {
    const sender = await connectReady(realtime.url, alice);
    const receiver = await connectReady(realtime.url, bob);
    const socketsSpy = vi.spyOn(Namespace.prototype, "fetchSockets");
    const transactionSpy = vi.spyOn(prisma, "$transaction");
    try {
      const payload = { roomId, text: "cheap", clientId: randomUUID() };
      for (const send of [payload, payload, { roomId, text: "legacy send" }]) {
        const observed: string[] = [];
        queries = observed;
        transactionSpy.mockClear();
        queriesBeforeBroadcast = undefined;
        expectMessage(await sendMessage(sender, send));
        queries = undefined;

        // The adapter does not emit SQLite transaction control as Prisma query events.
        // Verify the transaction call separately, and use events to verify its SQL.
        expect(transactionSpy).toHaveBeenCalledTimes(1);
        expect(observed).toEqual(queriesBeforeBroadcast);
        expect(observed[0]).toMatch(/"Session"/);
        expect(
          observed.filter((query) => /"Session"|"RoomMember"/.test(query)),
        ).toEqual([expect.stringMatching(/"RoomMember"[\s\S]*"Session"/)]);
        expect(socketsSpy).not.toHaveBeenCalled();
      }
    } finally {
      transactionSpy.mockRestore();
      socketsSpy.mockRestore();
      sender.disconnect();
      receiver.disconnect();
    }
  });

  it("distinguishes missing or deleted rooms from active rooms without membership", async () => {
    const activeRoom = await createRoom(alice);
    const deletedRoom = await createRoom(alice);
    // Keep the membership row to prove that the soft-delete filter itself prevents sending.
    await joinRoom(bob, deletedRoom);
    const receiver = await connectReady(realtime.url, bob);
    try {
      await prisma.room.update({
        where: { id: deletedRoom },
        data: { deletedAt: new Date() },
      });
      for (const [id, code] of [
        [activeRoom, "ROOM_FORBIDDEN"],
        [deletedRoom, "ROOM_NOT_FOUND"],
        [randomUUID(), "ROOM_NOT_FOUND"],
      ] as const) {
        expect(
          await sendMessage(receiver, { roomId: id, text: "must not save" }),
        ).toMatchObject({
          error: { code },
        });
      }
      expect(
        await prisma.message.count({
          where: { roomId: { in: [activeRoom, deletedRoom] } },
        }),
      ).toBe(0);
      expect(receiver.connected).toBe(true);
    } finally {
      receiver.disconnect();
    }
  });
});
