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
import { prisma } from "./lib/db.js";
import {
  HeadsPoller,
  RoomSeqSync,
  headsIntervalMs,
  type HeadsResult,
  type MessageSlice,
} from "../../web/src/messageSync.js";
import {
  allowAllSends,
  cleanupTestData,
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
  waitFor,
  type TestRealtime,
  type TestSocket,
  type TestUser,
} from "./testing/harness.js";
import type { ChatMessage } from "./ws/events.js";

type SliceBody = { messages: ChatMessage[]; hasMore: boolean };
type PageBody = { messages: ChatMessage[]; nextCursor: string | null };

describe("GET /rooms/:id/messages by seq (B1/B2 API)", () => {
  let alice: TestUser;
  let bob: TestUser;
  let outsider: TestUser;
  let roomId: string;
  let realtime: TestRealtime;
  let socket: TestSocket;

  beforeAll(async () => {
    allowAllSends();
    realtime = await startRealtime();
    alice = await registerUser("alice");
    bob = await registerUser("bob");
    outsider = await registerUser("outsider");
    roomId = await createRoom(alice);
    await joinRoom(bob, roomId);
    socket = await connectReady(realtime.url, alice);
    for (let n = 1; n <= 5; n += 1)
      expectMessage(await sendMessage(socket, { roomId, text: `m${n}` }));
  });
  afterAll(async () => {
    socket.disconnect();
    await realtime.close();
    await cleanupTestData();
    await prisma.$disconnect();
  });

  async function slice(query: string, user = bob): Promise<SliceBody> {
    const response = await getMessages(user, roomId, query);
    expect(response.status).toBe(200);
    return (await response.json()) as SliceBody;
  }
  const seqs = (body: SliceBody): number[] =>
    body.messages.map((message) => message.seq);

  it("reads forward in ascending order with hasMore", async () => {
    const first = await slice("?afterSeq=2&limit=2");
    expect(seqs(first)).toEqual([3, 4]);
    expect(first.hasMore).toBe(true);
    const second = await slice("?afterSeq=4&limit=2");
    expect(seqs(second)).toEqual([5]);
    expect(second.hasMore).toBe(false);
    expect(seqs(await slice("?afterSeq=5"))).toEqual([]);
    expect(seqs(await slice("?afterSeq=0"))).toEqual([1, 2, 3, 4, 5]);
  });

  it("reads the newest rows, or the newest rows below beforeSeq, ascending", async () => {
    const latest = await slice("?limit=3");
    expect(seqs(latest)).toEqual([3, 4, 5]);
    expect(latest.hasMore).toBe(true);
    const older = await slice("?beforeSeq=3&limit=10");
    expect(seqs(older)).toEqual([1, 2]);
    expect(older.hasMore).toBe(false);
    expect(seqs(await slice("?beforeSeq=5&limit=2"))).toEqual([3, 4]);
  });

  it("includes seq in the legacy cursor pages without changing their shape", async () => {
    const response = await getMessages(bob, roomId);
    expect(response.status).toBe(200);
    const page = (await response.json()) as PageBody;
    expect(page.nextCursor).toBeNull();
    expect(page.messages.map((message) => message.seq)).toEqual([
      5, 4, 3, 2, 1,
    ]);
    expect("hasMore" in page).toBe(false);
  });

  it.each([
    "?afterSeq=abc",
    "?afterSeq=1&beforeSeq=4",
    "?limit=0",
    "?limit=101",
    "?afterSeq=-1",
    `?cursor=x&afterSeq=1`,
    `?cursor=x&limit=5`,
  ])("rejects the malformed query %s", async (query) => {
    const response = await getMessages(bob, roomId, query);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "INVALID_INPUT" },
    });
  });

  it("keeps the member-only rules", async () => {
    expect((await getMessages(outsider, roomId, "?afterSeq=0")).status).toBe(
      403,
    );
    expect(
      (await getMessages(outsider, "missing-room", "?afterSeq=0")).status,
    ).toBe(404);
  });

  it("answers sync:heads with the lastSeq of exactly the member's rooms", async () => {
    const lonely = await createRoom(outsider);
    const bobSocket = await connectReady(realtime.url, bob);
    try {
      const heads = await requestHeads(bobSocket);
      expect(heads).toEqual({ rooms: [{ roomId, lastSeq: 5 }] });
      expect(JSON.stringify(heads)).not.toContain(lonely);
    } finally {
      bobSocket.disconnect();
    }
  });
});

// The receiver below is the real web sync code (RoomSeqSync + HeadsPoller) driven against the real
// server, so these tests prove the recovery contract end to end. Only setInterval is faked, which
// stands in for the 30-second sync:heads clock; sockets keep using real timers.
describe("receiver recovery of lost broadcasts (B1)", () => {
  let realtime: TestRealtime;
  let failBroadcast: Set<string>;
  let afterRead: (() => Promise<void>) | undefined;
  let alice: TestUser;
  let bob: TestUser;
  const cleanups: Array<() => void> = [];

  beforeAll(async () => {
    allowAllSends();
    failBroadcast = new Set();
    realtime = await startRealtime({
      onBeforeBroadcast: (message) => {
        if (failBroadcast.has(message.text))
          throw new Error("injected broadcast failure");
      },
    });
    alice = await registerUser("alice");
    bob = await registerUser("bob");
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    for (const cleanup of cleanups.splice(0)) cleanup();
    failBroadcast.clear();
    afterRead = undefined;
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await realtime.close();
    await cleanupTestData();
    await prisma.$disconnect();
  });

  // What the message list would show: unique ids, like RoomPage's merge path.
  type Receiver = {
    socket: () => TestSocket;
    shown: () => string[];
    headsRequests: () => number;
    reconnect: () => Promise<void>;
    visible: (value: boolean) => void;
  };

  async function startReceiver(roomId: string): Promise<Receiver> {
    const shown = new Map<string, number>();
    const baseline = (
      await prisma.room.findUniqueOrThrow({ where: { id: roomId } })
    ).lastSeq;
    let headsRequests = 0;
    let visible = true;
    const firstRead = Promise.withResolvers<void>();
    const fetchSlice = async (query: string): Promise<MessageSlice> => {
      const response = await getMessages(bob, roomId, query);
      expect(response.status).toBe(200);
      const body = (await response.json()) as SliceBody;
      await afterRead?.();
      firstRead.resolve();
      return body;
    };
    const sync = new RoomSeqSync({
      fetchAfter: (afterSeq) => fetchSlice(`?afterSeq=${afterSeq}&limit=100`),
      fetchNewest: () => fetchSlice("?limit=100"),
      fetchBefore: (beforeSeq) =>
        fetchSlice(`?beforeSeq=${beforeSeq}&limit=100`),
    });
    sync.setDeliver((batch) => {
      for (const message of batch) shown.set(message.id, message.seq);
    });
    sync.init(baseline);
    const connectReceiver = async (): Promise<TestSocket> => {
      const { socket, ready } = await connectOnSessionReady(
        realtime.url,
        bob,
        (target) => {
          target.on("message:new", (message) => {
            if (message.roomId === roomId) sync.receive(message);
          });
          target.on("disconnect", () => sync.onSessionReady(null));
        },
      );
      sync.onSessionReady(
        ready.rooms.find((room) => room.roomId === roomId)!.lastSeq,
      );
      return socket;
    };
    let current = await connectReceiver();
    const poller = new HeadsPoller({
      isConnected: () => current.connected,
      isVisible: () => visible,
      request: async (): Promise<HeadsResult> => {
        headsRequests += 1;
        const heads = await requestHeads(current);
        if ("error" in heads)
          return {
            kind:
              heads.error.code === "SESSION_SETUP_PENDING"
                ? "pending"
                : "failed",
          };
        return { kind: "ok", rooms: heads.rooms };
      },
    });
    poller.subscribe((rooms) => {
      const head = rooms.find((room) => room.roomId === roomId);
      if (head) sync.onHead(head.lastSeq);
    });
    await firstRead.promise;
    poller.update();
    cleanups.push(() => {
      poller.stop();
      current.disconnect();
    });
    return {
      socket: () => current,
      shown: () =>
        [...shown.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id),
      headsRequests: () => headsRequests,
      reconnect: async () => {
        current.disconnect();
        poller.update();
        current = await connectReceiver();
        poller.update();
      },
      visible: (value) => {
        visible = value;
        poller.update();
      },
    };
  }

  async function newRoom(): Promise<{ roomId: string; sender: TestSocket }> {
    const roomId = await createRoom(alice);
    await joinRoom(bob, roomId);
    const sender = await connectReady(realtime.url, alice);
    cleanups.push(() => sender.disconnect());
    return { roomId, sender };
  }

  it("recovers a lost broadcast when the sender resends with the same clientId", async () => {
    const { roomId, sender } = await newRoom();
    const receiver = await startReceiver(roomId);
    const clientId = randomUUID();
    failBroadcast.add("resend me");
    const sent = expectMessage(
      await sendMessage(sender, { roomId, text: "resend me", clientId }),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(receiver.shown()).toEqual([]);
    failBroadcast.clear();
    await sendMessage(sender, { roomId, text: "resend me", clientId });
    await waitFor(() => receiver.shown().length === 1);
    expect(receiver.shown()).toEqual([sent.id]);
  });

  it("recovers through the seq gap when the next message arrives, showing each message once", async () => {
    const { roomId, sender } = await newRoom();
    const receiver = await startReceiver(roomId);
    failBroadcast.add("lost");
    const lost = expectMessage(
      await sendMessage(sender, { roomId, text: "lost" }),
    );
    const next = expectMessage(
      await sendMessage(sender, { roomId, text: "next" }),
    );
    await waitFor(() => receiver.shown().length === 2);
    expect(receiver.shown()).toEqual([lost.id, next.id]);
    expect(await prisma.message.count({ where: { roomId } })).toBe(2);
  });

  it("recovers a lost LAST message within one sync:heads interval (connected and visible)", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { roomId, sender } = await newRoom();
    const receiver = await startReceiver(roomId);
    await waitFor(() => receiver.headsRequests() >= 1);
    failBroadcast.add("last one");
    const lost = expectMessage(
      await sendMessage(sender, { roomId, text: "last one" }),
    );
    // Nothing follows: no live event, no reconnect, no visibility change.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(receiver.shown()).toEqual([]);
    vi.advanceTimersByTime(headsIntervalMs);
    await waitFor(() => receiver.shown().length === 1);
    expect(receiver.shown()).toEqual([lost.id]);
  });

  it("sends no sync:heads while the document is hidden and asks at once when it is visible again", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { roomId, sender } = await newRoom();
    const receiver = await startReceiver(roomId);
    await waitFor(() => receiver.headsRequests() === 1);
    receiver.visible(false);
    failBroadcast.add("while hidden");
    const lost = expectMessage(
      await sendMessage(sender, { roomId, text: "while hidden" }),
    );
    vi.advanceTimersByTime(headsIntervalMs * 3);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(receiver.headsRequests()).toBe(1);
    expect(receiver.shown()).toEqual([]);
    receiver.visible(true);
    await waitFor(() => receiver.shown().length === 1);
    expect(receiver.shown()).toEqual([lost.id]);
    expect(receiver.headsRequests()).toBe(2);
  });

  it("finds a message saved and lost right after the receiver's afterSeq read on the next sync:heads", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { roomId, sender } = await newRoom();
    const receiver = await startReceiver(roomId);
    await waitFor(() => receiver.headsRequests() >= 1);
    // A gap starts the afterSeq read; right after it read the database, one more message is
    // saved and its broadcast fails: neither the read nor the live stream contains it.
    let injected: ChatMessage | undefined;
    afterRead = async () => {
      afterRead = undefined;
      failBroadcast.add("after the read");
      injected = expectMessage(
        await sendMessage(sender, { roomId, text: "after the read" }),
      );
      failBroadcast.delete("after the read");
    };
    failBroadcast.add("gap first");
    const first = expectMessage(
      await sendMessage(sender, { roomId, text: "gap first" }),
    );
    failBroadcast.clear();
    const second = expectMessage(
      await sendMessage(sender, { roomId, text: "gap second" }),
    );
    await waitFor(() => receiver.shown().length === 2);
    await waitFor(() => injected !== undefined);
    expect(receiver.shown()).toEqual([first.id, second.id]);
    vi.advanceTimersByTime(headsIntervalMs);
    await waitFor(() => receiver.shown().length === 3);
    expect(receiver.shown()).toEqual([first.id, second.id, injected!.id]);
  });

  it("catches up after a reconnect through session:ready and afterSeq", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { roomId, sender } = await newRoom();
    const receiver = await startReceiver(roomId);
    await waitFor(() => receiver.headsRequests() >= 1);
    receiver.socket().disconnect();
    const missed = [] as ChatMessage[];
    for (const text of ["off 1", "off 2", "off 3"])
      missed.push(expectMessage(await sendMessage(sender, { roomId, text })));
    await receiver.reconnect();
    await waitFor(() => receiver.shown().length === 3);
    expect(receiver.shown()).toEqual(missed.map((message) => message.id));
  });
});
