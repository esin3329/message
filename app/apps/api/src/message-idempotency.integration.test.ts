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
      await sendMessage(aliceSocket, { roomId, text: "loser", clientId }),
    );
    expect(second.id).toBe(first.id);
    expect(second.text).toBe("winner");
  });

  it("acks and stores the message when the broadcast throws, logging the failure", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    failBroadcast = (text) => text === "lost broadcast";
    const clientId = randomUUID();
    const sent = expectMessage(
      await sendMessage(aliceSocket, {
        roomId,
        text: "lost broadcast",
        clientId,
      }),
    );
    expect(error).toHaveBeenCalledWith(
      "message broadcast failed",
      expect.any(Error),
    );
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
