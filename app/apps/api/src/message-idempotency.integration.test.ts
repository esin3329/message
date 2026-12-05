import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { Prisma } from "./generated/prisma/client.js";
import { prisma } from "./lib/db.js";
import { logger, setLogSink } from "./lib/logger.js";
import type { ChatMessage } from "./ws/events.js";
import {
  purgeExpiredSendKeys,
  sendKeyRetentionMs,
} from "./services/room.service.js";
import {
  allowAllSends,
  cleanupTestData,
  collectLive,
  connectReady,
  createRoom,
  expectMessage,
  joinRoom,
  registerUser,
  requestHeads,
  sendMessage,
  startRealtime,
  waitFor,
  type TestRealtime,
  type TestSocket,
  type TestUser,
} from "./testing/harness.js";

// Negative checks ("nothing was broadcast") cannot await an event that never happens; the
// broadcast runs on the server's real timers, so a short real wait is the only way to observe it.
const quiet = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 150));

// B1: idempotent send, per-room seq, and the broadcast-failure contract.
describe("message send idempotency (B1)", () => {
  let realtime: TestRealtime;
  let failBroadcast: ((text: string) => boolean) | undefined;
  let alice: TestUser;
  let bob: TestUser;
  let roomId: string;
  let aliceSocket: TestSocket;
  let bobSocket: TestSocket;
  let bobLive: ReturnType<typeof collectLive>;
  // Live copies of one message text; late events of earlier tests never match.
  const liveOf = (text: string) =>
    bobLive.filter((message) => message.text === text);

  beforeAll(async () => {
    allowAllSends();
    realtime = await startRealtime({
      onBeforeBroadcast: (message) => {
        if (failBroadcast?.(message.text))
          throw new Error("injected broadcast failure");
      },
    });
    alice = await registerUser("alice");
    bob = await registerUser("bob");
    roomId = await createRoom(alice);
    await joinRoom(bob, roomId);
    aliceSocket = await connectReady(realtime.url, alice);
    bobSocket = await connectReady(realtime.url, bob);
    bobLive = collectLive(bobSocket);
  });
  afterEach(() => {
    failBroadcast = undefined;
    vi.restoreAllMocks();
    allowAllSends();
  });
  afterAll(async () => {
    aliceSocket.disconnect();
    bobSocket.disconnect();
    await realtime.close();
    await cleanupTestData();
    await prisma.$disconnect();
  });

  it("stores one row for the same clientId and returns the same message id", async () => {
    const clientId = randomUUID();
    const first = expectMessage(
      await sendMessage(aliceSocket, { roomId, text: "once", clientId }),
    );
    const second = expectMessage(
      await sendMessage(aliceSocket, { roomId, text: "once", clientId }),
    );
    expect(second.id).toBe(first.id);
    expect(second.seq).toBe(first.seq);
    expect(first.clientId).toBe(clientId);
    expect(
      await prisma.message.count({ where: { roomId, text: "once" } }),
    ).toBe(1);
    const key = await prisma.messageSendKey.findUnique({
      where: { senderId_clientId: { senderId: alice.user.id, clientId } },
    });
    expect(key?.messageId).toBe(first.id);
    // The replay is broadcast again with the stored row.
    await waitFor(() => liveOf("once").length === 2);
    expect(liveOf("once").map((message) => message.id)).toEqual([
      first.id,
      first.id,
    ]);
  });

  it("scopes a clientId to its sender", async () => {
    const clientId = randomUUID();
    const fromAlice = expectMessage(
      await sendMessage(aliceSocket, { roomId, text: "same key a", clientId }),
    );
    const fromBob = expectMessage(
      await sendMessage(bobSocket, { roomId, text: "same key b", clientId }),
    );
    expect(fromBob.id).not.toBe(fromAlice.id);
  });

  it("replays a padded text as the same message (the stored text is trimmed)", async () => {
    const clientId = randomUUID();
    const first = expectMessage(
      await sendMessage(aliceSocket, { roomId, text: "  padded  ", clientId }),
    );
    const again = expectMessage(
      await sendMessage(aliceSocket, { roomId, text: "padded", clientId }),
    );
    expect(again.id).toBe(first.id);
  });

  it("answers CLIENT_ID_CONFLICT when a clientId is reused in another room and leaks nothing to it", async () => {
    const carol = await registerUser("carol");
    const otherRoom = await createRoom(alice);
    await joinRoom(carol, otherRoom);
    const carolSocket = await connectReady(realtime.url, carol);
    const carolLive = collectLive(carolSocket);
    try {
      const clientId = randomUUID();
      const original = expectMessage(
        await sendMessage(aliceSocket, {
          roomId,
          text: "room A only",
          clientId,
        }),
      );
      const reused = await sendMessage(aliceSocket, {
        roomId: otherRoom,
        text: "room A only",
        clientId,
      });
      expect(reused).toMatchObject({ error: { code: "CLIENT_ID_CONFLICT" } });
      await quiet();
      // Room B's member saw nothing, and nothing was stored in room B.
      expect(carolLive).toHaveLength(0);
      expect(await prisma.message.count({ where: { roomId: otherRoom } })).toBe(
        0,
      );
      expect(
        (await prisma.room.findUniqueOrThrow({ where: { id: otherRoom } }))
          .lastSeq,
      ).toBe(0);
      // The original send still replays normally.
      const replay = expectMessage(
        await sendMessage(aliceSocket, {
          roomId,
          text: "room A only",
          clientId,
        }),
      );
      expect(replay.id).toBe(original.id);
    } finally {
      carolSocket.disconnect();
    }
  });

  it("answers CLIENT_ID_CONFLICT when a clientId is reused with another text", async () => {
    const clientId = randomUUID();
    const original = expectMessage(
      await sendMessage(aliceSocket, { roomId, text: "first text", clientId }),
    );
    await waitFor(() => liveOf("first text").length === 1);
    const changed = await sendMessage(aliceSocket, {
      roomId,
      text: "second text",
      clientId,
    });
    expect(changed).toMatchObject({ error: { code: "CLIENT_ID_CONFLICT" } });
    await quiet();
    // Nothing was stored or broadcast for the rejected send, and the stored row is unchanged.
    expect(
      await prisma.message.count({ where: { roomId, text: "second text" } }),
    ).toBe(0);
    expect(liveOf("second text")).toHaveLength(0);
    expect(liveOf("first text")).toHaveLength(1);
    const stored = await prisma.message.findUniqueOrThrow({
      where: { id: original.id },
    });
    expect(stored.text).toBe("first text");
  });

  it("raises P2002 from the real database for a duplicate send key", async () => {
    // saveMessage's fallback for concurrent same-clientId sends relies on this error code.
    const clientId = randomUUID();
    const data = { senderId: alice.user.id, clientId, messageId: "m-dup" };
    await prisma.messageSendKey.create({ data });
    const duplicate = await prisma.messageSendKey
      .create({ data })
      .catch((error: unknown) => error);
    expect(duplicate).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(duplicate).toMatchObject({ code: "P2002" });
  });

  it("assigns consecutive seq per room and still accepts sends without clientId", async () => {
    const other = await createRoom(alice);
    const a = expectMessage(
      await sendMessage(aliceSocket, { roomId: other, text: "no key 1" }),
    );
    const b = expectMessage(
      await sendMessage(aliceSocket, { roomId: other, text: "no key 2" }),
    );
    expect([a.seq, b.seq]).toEqual([1, 2]);
    expect(a.clientId).toBeUndefined();
    expect(
      (await prisma.room.findUniqueOrThrow({ where: { id: other } })).lastSeq,
    ).toBe(2);
  });

  it("rejects a clientId that is not a UUID", async () => {
    const result = await sendMessage(aliceSocket, {
      roomId,
      text: "bad id",
      clientId: "not-a-uuid",
    });
    expect(result).toMatchObject({ error: { code: "INVALID_INPUT" } });
    expect(await prisma.message.count({ where: { text: "bad id" } })).toBe(0);
  });

  it("stores a new message when the key outlived its deleted message", async () => {
    const clientId = randomUUID();
    const first = expectMessage(
      await sendMessage(aliceSocket, { roomId, text: "to delete", clientId }),
    );
    await prisma.message.delete({ where: { id: first.id } });
    const again = expectMessage(
      await sendMessage(aliceSocket, { roomId, text: "to delete", clientId }),
    );
    expect(again.id).not.toBe(first.id);
    expect(again.seq).toBeGreaterThan(first.seq);
  });

  it("converges on the stored row when a concurrent send wins the unique key", async () => {
    const clientId = randomUUID();
    const first = expectMessage(
      await sendMessage(aliceSocket, { roomId, text: "winner", clientId }),
    );
    const real = prisma.$transaction.bind(prisma);
    let injected = false;
    vi.spyOn(prisma, "$transaction").mockImplementation(((
      ...args: Parameters<typeof real>
    ) => {
      if (injected) return real(...args);
      injected = true;
      return Promise.reject(
        new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
          code: "P2002",
          clientVersion: "test",
        }),
      );
    }) as typeof prisma.$transaction);
    const second = expectMessage(
      await sendMessage(aliceSocket, { roomId, text: "winner", clientId }),
    );
    expect(second.id).toBe(first.id);
    expect(second.text).toBe("winner");
  });

  it("applies the room/text check to the row it converges on after a unique-key conflict", async () => {
    const clientId = randomUUID();
    expectMessage(
      await sendMessage(aliceSocket, { roomId, text: "winner", clientId }),
    );
    const real = prisma.$transaction.bind(prisma);
    let injected = false;
    vi.spyOn(prisma, "$transaction").mockImplementation(((
      ...args: Parameters<typeof real>
    ) => {
      if (injected) return real(...args);
      injected = true;
      return Promise.reject(
        new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
          code: "P2002",
          clientVersion: "test",
        }),
      );
    }) as typeof prisma.$transaction);
    expect(
      await sendMessage(aliceSocket, { roomId, text: "loser", clientId }),
    ).toMatchObject({ error: { code: "CLIENT_ID_CONFLICT" } });
  });

  // The SQLite adapter serializes transactions, so the unique-key fallback above is reached
  // only through the mock. These tests drive genuinely concurrent sends over separate
  // connections and assert the outcome the fallback exists to guarantee.
  it("converges concurrent sends of one clientId from different connections on one row", async () => {
    const second = await connectReady(realtime.url, alice);
    try {
      const clientId = randomUUID();
      const sockets = [aliceSocket, second];
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, n) =>
          sendMessage(sockets[n % 2]!, { roomId, text: "parallel", clientId }),
        ),
      );
      const ids = new Set(results.map((result) => expectMessage(result).id));
      expect(ids.size).toBe(1);
      expect(
        await prisma.message.count({ where: { roomId, text: "parallel" } }),
      ).toBe(1);
    } finally {
      second.disconnect();
    }
  });

  it("lets exactly one of concurrent sends that reuse a clientId with different text win", async () => {
    const second = await connectReady(realtime.url, alice);
    try {
      const clientId = randomUUID();
      const sockets = [aliceSocket, second];
      const texts = ["race a", "race b", "race c", "race d"];
      const results = await Promise.all(
        texts.map((text, n) =>
          sendMessage(sockets[n % 2]!, { roomId, text, clientId }),
        ),
      );
      const stored = await prisma.message.findMany({
        where: { roomId, text: { in: texts } },
      });
      expect(stored).toHaveLength(1);
      results.forEach((result, n) => {
        if (texts[n] === stored[0]!.text)
          expect(expectMessage(result).id).toBe(stored[0]!.id);
        else
          expect(result).toMatchObject({
            error: { code: "CLIENT_ID_CONFLICT" },
          });
      });
    } finally {
      second.disconnect();
    }
  });

  it("acks and stores the message when the broadcast throws, logging the failure", async () => {
    const lines: string[] = [];
    const previousLevel = logger.level;
    logger.level = "error";
    setLogSink((line) => lines.push(line));
    failBroadcast = (text) => text === "lost broadcast";
    const clientId = randomUUID();
    let sent: ChatMessage;
    try {
      sent = expectMessage(
        await sendMessage(aliceSocket, {
          roomId,
          text: "lost broadcast",
          clientId,
        }),
      );
    } finally {
      logger.level = previousLevel;
      setLogSink(undefined);
    }
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({
        event: "socket.broadcast_failed",
        errorKind: "error",
      }),
    ]);
    // Only the class is logged: neither the error message nor the message text.
    expect(lines.join("")).not.toContain("injected broadcast failure");
    expect(lines.join("")).not.toContain("lost broadcast");
    expect(await prisma.message.count({ where: { id: sent.id } })).toBe(1);
    // The receiver got nothing in real time.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(liveOf("lost broadcast")).toHaveLength(0);

    // The sender's idempotent resend reaches the receiver without a second row.
    failBroadcast = undefined;
    const resent = expectMessage(
      await sendMessage(aliceSocket, {
        roomId,
        text: "lost broadcast",
        clientId,
      }),
    );
    expect(resent.id).toBe(sent.id);
    await waitFor(() => liveOf("lost broadcast").length === 1);
    expect(liveOf("lost broadcast")[0]?.id).toBe(sent.id);
    expect(
      await prisma.message.count({ where: { roomId, text: "lost broadcast" } }),
    ).toBe(1);
  });

  it("reveals a message whose broadcast was lost through the next message's seq and sync:heads", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const before = (
      await prisma.room.findUniqueOrThrow({ where: { id: roomId } })
    ).lastSeq;
    failBroadcast = (text) => text === "gap";
    const lost = expectMessage(
      await sendMessage(aliceSocket, { roomId, text: "gap" }),
    );
    failBroadcast = undefined;
    const next = expectMessage(
      await sendMessage(aliceSocket, { roomId, text: "after gap" }),
    );
    await waitFor(() => liveOf("after gap").length === 1);
    // The live copy of the second message skips a seq: that is the gap signal.
    expect(lost.seq).toBe(before + 1);
    expect(liveOf("gap")).toHaveLength(0);
    expect(liveOf("after gap")[0]?.seq).toBe(next.seq);
    expect(next.seq).toBe(lost.seq + 1);
    const heads = await requestHeads(bobSocket);
    expect("error" in heads).toBe(false);
    if (!("error" in heads))
      expect(heads.rooms.find((room) => room.roomId === roomId)?.lastSeq).toBe(
        next.seq,
      );
  });

  it("purges only send keys older than seven days", async () => {
    const old = randomUUID();
    const fresh = randomUUID();
    const now = Date.now();
    await prisma.messageSendKey.createMany({
      data: [
        {
          senderId: alice.user.id,
          clientId: old,
          messageId: "m-old",
          createdAt: new Date(now - sendKeyRetentionMs - 60_000),
        },
        {
          senderId: alice.user.id,
          clientId: fresh,
          messageId: "m-fresh",
          createdAt: new Date(now - sendKeyRetentionMs + 60_000),
        },
      ],
    });
    expect(await purgeExpiredSendKeys(now)).toBeGreaterThanOrEqual(1);
    const left = await prisma.messageSendKey.findMany({
      where: { clientId: { in: [old, fresh] } },
    });
    expect(left.map((key) => key.clientId)).toEqual([fresh]);
  });
});
