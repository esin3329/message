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
import { prisma } from "./lib/db.js";
import { markFamilyRevoked, unmarkFamilyRevoked } from "./lib/session.js";
import {
  allowAllSends,
  cleanupTestData,
  connectReady,
  createRoom,
  expectMessage,
  getMessages,
  joinRoom,
  registerUser,
  sendMessage,
  startRealtime,
  type TestRealtime,
  type TestSocket,
  type TestUser,
} from "./testing/harness.js";
import type { SessionReady } from "./ws/events.js";

// B2/E1: the server side of the reconnect sync. session:ready is the anchor the client syncs
// against, and the exclusion rooms (pending / revoked / started expiry buckets) replace the
// per-recipient checks the broadcast used to do.

function connectListening(
  url: string,
  user: TestUser,
): Promise<{ socket: TestSocket; ready: SessionReady }> {
  const socket: TestSocket = createSocketClient(url, {
    auth: { token: user.accessToken },
    reconnection: false,
    transports: ["websocket"],
  });
  return new Promise((resolve, reject) => {
    socket.once("session:ready", (ready) => resolve({ socket, ready }));
    socket.once("connect_error", reject);
  });
}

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
  // The expiry clock seam: production reads Date.now(); the test moves it past the bucket.
  let fakeNow = Date.now();

  beforeAll(async () => {
    allowAllSends();
    realtime = await startRealtime({ now: () => fakeNow });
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
  });

  it("announces the member rooms with their heads once setup finished", async () => {
    for (let n = 1; n <= 3; n += 1) {
      const sender = await connectReady(realtime.url, alice);
      expectMessage(await sendMessage(sender, { roomId, text: `h${n}` }));
      sender.disconnect();
    }
    const { socket, ready } = await connectListening(realtime.url, bob);
    try {
      expect(ready.rooms).toEqual([{ roomId, lastSeq: 3 }]);
    } finally {
      socket.disconnect();
    }
  });

  it("delivers nothing to a socket still pending, and the same rows arrive exactly once through afterSeq once setup finished", async () => {
    const sender = await connectReady(realtime.url, alice);
    // Hold bob's setup at the membership read, deterministically.
    const real = prisma.roomMember.findMany.bind(prisma);
    let openTheGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      openTheGate = resolve;
    });
    const spy = vi.spyOn(prisma.roomMember, "findMany");
    spy.mockImplementation((async (args: unknown) => {
      const where = (args as { where?: { userId?: string } })?.where;
      if (where?.userId === bob.user.id) await gate;
      return real(args as Parameters<typeof real>[0]);
    }) as typeof prisma.roomMember.findMany);
    restored.push(() => spy.mockRestore());

    const bobSocket: TestSocket = createSocketClient(realtime.url, {
      auth: { token: bob.accessToken },
      reconnection: false,
      transports: ["websocket"],
    });
    await new Promise<void>((resolve, reject) => {
      bobSocket.once("connect", resolve);
      bobSocket.once("connect_error", reject);
    });
    restored.push(() => bobSocket.disconnect());

    const live: string[] = [];
    bobSocket.on("message:new", (message) => live.push(message.id));
    let sessionReady: SessionReady | null = null;
    bobSocket.on("session:ready", (ready) => {
      sessionReady = ready;
    });

    // Messages saved while bob is pending: no broadcast may reach him.
    const stored: string[] = [];
    for (const text of ["p1", "p2", "p3"]) {
      const sent = expectMessage(await sendMessage(sender, { roomId, text }));
      stored.push(sent.id);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(live).toEqual([]);
    expect(sessionReady).toBeNull();

    // Setup finishes; the same rows are delivered exactly once by the incremental read the
    // client performs after session:ready.
    openTheGate!();
    await vi.waitFor(() => expect(sessionReady).not.toBeNull());
    expect(sessionReady!.rooms).toEqual([
      { roomId, lastSeq: expect.any(Number) },
    ]);
    const response = await getMessages(bob, roomId, "?afterSeq=0&limit=100");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      messages: Array<{ id: string }>;
      hasMore: boolean;
    };
    const ids = body.messages.map((message) => message.id);
    for (const id of stored)
      expect(ids.filter((candidate) => candidate === id)).toHaveLength(1);
    expect(live).toEqual([]);
    bobSocket.disconnect();
    sender.disconnect();
  });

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
        body.messages.map((message) => message.id).filter((id) => id === blocked.id),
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
      // The disconnect timer is untouched (15 minutes out); only the broadcast clock moves.
      fakeNow = Date.now() + 16 * 60 * 1000;
      expectMessage(
        await sendMessage(sender, { roomId, text: "too late for bob" }),
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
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

  it("spends one transaction per send and no per-recipient socket queries", async () => {
    const sender = await connectReady(realtime.url, alice);
    const receiver = await connectReady(realtime.url, bob);
    try {
      const transactionSpy = vi.spyOn(prisma, "$transaction");
      const sessionSpy = vi.spyOn(prisma.session, "findUnique");
      const membershipSpy = vi.spyOn(prisma.roomMember, "findUnique");
      const socketsSpy = vi
        .spyOn(Namespace.prototype, "fetchSockets")
        .mockResolvedValue([]);
      restored.push(() => {
        transactionSpy.mockRestore();
        sessionSpy.mockRestore();
        membershipSpy.mockRestore();
        socketsSpy.mockRestore();
      });
      expectMessage(await sendMessage(sender, { roomId, text: "cheap" }));
      // One write transaction, nothing else: the pre-checks moved inside it, and the broadcast
      // is a room emit that never collects recipient sockets.
      expect(transactionSpy).toHaveBeenCalledTimes(1);
      expect(sessionSpy).not.toHaveBeenCalled();
      expect(membershipSpy).not.toHaveBeenCalled();
      expect(socketsSpy).not.toHaveBeenCalled();
    } finally {
      sender.disconnect();
      receiver.disconnect();
    }
  });
});
