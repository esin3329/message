import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "./lib/db.js";
import {
  RoomSeqSync,
  backfillThreshold,
  type MessageSlice,
  type SyncBoundary,
} from "../../web/src/messageSync.js";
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
import type { ChatMessage } from "./ws/events.js";

// B2 end to end against the real API: a reconnect gap larger than the backfill threshold is
// filled newest-first with a boundary, and the boundary chunk closes it — the web sync code
// driven by the real seq-window endpoints, six requests in total, every row exactly once.

type SliceBody = { messages: ChatMessage[]; hasMore: boolean };

describe("reconnect backfill over the real API (B2)", () => {
  let realtime: TestRealtime;
  let alice: TestUser;
  let bob: TestUser;
  let roomId: string;
  let sender: TestSocket;

  beforeAll(async () => {
    allowAllSends();
    realtime = await startRealtime();
    alice = await registerUser("alice");
    bob = await registerUser("bob");
    roomId = await createRoom(alice);
    await joinRoom(bob, roomId);
    sender = await connectReady(realtime.url, alice);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterAll(async () => {
    sender.disconnect();
    vi.restoreAllMocks();
    await realtime.close();
    await cleanupTestData();
    await prisma.$disconnect();
  });

  it("fills a gap beyond the threshold newest-first, loads the boundary on demand, and loses nothing", async () => {
    const baseline = 1000;
    const gap = 600;
    // Seed rows 1..baseline+gap directly (bulk), so the test does not spend a thousand sends.
    // The client's cache already ends at `baseline` (L); the room head is `baseline + gap` (H).
    await prisma.message.createMany({
      data: Array.from({ length: baseline + gap }, (_, n) => ({
        id: `seed-${n + 1}`,
        roomId,
        senderId: alice.user.id,
        text: `seed ${n + 1}`,
        seq: n + 1,
        createdAt: new Date(1_700_000_000_000 + (n + 1) * 1000),
      })),
    });
    await prisma.room.update({
      where: { id: roomId },
      data: { lastSeq: baseline + gap },
    });

    const reads = { after: 0, newest: 0, before: 0 };
    const slice = async (query: string): Promise<MessageSlice> => {
      const response = await getMessages(bob, roomId, query);
      expect(response.status).toBe(200);
      return (await response.json()) as SliceBody;
    };
    const shown = new Map<string, number>();
    const boundaries: Array<SyncBoundary | null> = [];
    const sync = new RoomSeqSync({
      fetchAfter: async (afterSeq) => {
        reads.after += 1;
        return slice(`?afterSeq=${afterSeq}&limit=100`);
      },
      fetchNewest: async (limit) => {
        reads.newest += 1;
        return slice(`?limit=${limit}`);
      },
      fetchBefore: async (beforeSeq, limit) => {
        reads.before += 1;
        return slice(`?beforeSeq=${beforeSeq}&limit=${limit}`);
      },
      onBoundary: (boundary) => boundaries.push(boundary),
    });
    sync.setDeliver((message) => {
      expect(shown.has(message.id), `row ${message.seq} shown twice`).toBe(
        false,
      );
      shown.set(message.id, message.seq);
    });

    // The visit begins with the first history page ending at seq 1000 (the cache baseline).
    sync.init(baseline);
    // The reconnect reports the room head through session:ready.
    sync.onHead(baseline + gap);
    await vi.waitFor(() =>
      expect(boundaries.at(-1)).toEqual({
        belowSeq: baseline + gap - backfillThreshold + 1,
      }),
    );
    // Newest 500 rows first (5 reads), the older 100 rows pending behind the boundary.
    expect(reads).toEqual({ after: 0, newest: 1, before: 4 });
    expect(shown.size).toBe(500);
    expect(
      [...shown.values()].sort((a, b) => a - b),
    ).toEqual(
      Array.from({ length: 500 }, (_, n) => baseline + gap - 499 + n),
    );

    // A live message lands above the block while the boundary is still pending.
    const live = expectMessage(
      await sendMessage(sender, { roomId, text: "live during boundary" }),
    );
    sync.observe(live.seq);
    shown.set(live.id, live.seq);
    // ...and the boundary chunk fills the rest.
    expect(await sync.loadBoundaryChunk()).toBe(false);
    expect(boundaries.at(-1)).toBeNull();
    expect(reads).toEqual({ after: 0, newest: 1, before: 5 });
    // Six window reads in total (plus none forward): every row exactly once.
    expect(shown.size).toBe(gap + 1);
    expect(
      [...shown.values()].sort((a, b) => a - b),
    ).toEqual(
      Array.from({ length: gap + 1 }, (_, n) => baseline + 1 + n),
    );
    // The room head is fully caught up: no further read is triggered by another head report.
    sync.onHead(live.seq);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(reads).toEqual({ after: 0, newest: 1, before: 5 });
  });
});
