import { describe, expect, it, vi } from "vitest";
import {
  RoomSeqSync,
  backfillThreshold,
  type MessageSlice,
  type SyncBoundary,
} from "./messageSync";
import type { ChatMessage } from "./types";

// B2: the reconnect gap rules — forward up to backfillThreshold, newest-first above it with a
// boundary below, and on-demand boundary loading until the gap closes.

function message(seq: number): ChatMessage {
  return {
    id: `m${seq}`,
    roomId: "room-1",
    senderId: "user-2",
    seq,
    text: `text ${seq}`,
    createdAt: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
    sender: { id: "user-2", username: "bob" },
  };
}

// A fake room server: rows 1..head exist. Reads are windowed like the real API —
// fetchAfter (ascending above afterSeq), fetchNewest (the newest rows), fetchBefore (the
// newest rows below beforeSeq).
function fakeRoom() {
  const state = {
    head: 0,
    afterReads: [] as number[],
    newestReads: [] as number[],
    beforeReads: [] as Array<{ beforeSeq: number; limit: number }>,
  };
  const fetchAfter = vi.fn(async (afterSeq: number): Promise<MessageSlice> => {
    state.afterReads.push(afterSeq);
    const rows: ChatMessage[] = [];
    for (let seq = afterSeq + 1; seq <= state.head; seq += 1)
      rows.push(message(seq));
    return { messages: rows.slice(0, 100), hasMore: rows.length > 100 };
  });
  const fetchNewest = vi.fn(async (): Promise<MessageSlice> => {
    const limit = 100;
    state.newestReads.push(limit);
    const from = Math.max(1, state.head - limit + 1);
    const rows: ChatMessage[] = [];
    for (let seq = from; seq <= state.head; seq += 1) rows.push(message(seq));
    return { messages: rows, hasMore: from > 1 };
  });
  const fetchBefore = vi.fn(
    async (beforeSeq: number): Promise<MessageSlice> => {
      const limit = 100;
      state.beforeReads.push({ beforeSeq, limit });
      const from = Math.max(1, beforeSeq - limit);
      const rows: ChatMessage[] = [];
      for (let seq = from; seq < beforeSeq; seq += 1) rows.push(message(seq));
      return { messages: rows, hasMore: from > 1 };
    },
  );
  return { state, fetchAfter, fetchNewest, fetchBefore };
}

function newSync(server: ReturnType<typeof fakeRoom>) {
  const shown: number[] = [];
  const boundaries: SyncBoundary[][] = [];
  const sync = new RoomSeqSync({
    fetchAfter: server.fetchAfter,
    fetchNewest: server.fetchNewest,
    fetchBefore: server.fetchBefore,
    onBoundaries: (active) => boundaries.push(active),
  });
  sync.setDeliver((batch) => shown.push(...batch.map((m) => m.seq)));
  return {
    sync,
    boundaries,
    live: (seq: number) => sync.receive(message(seq)),
    seqs: () => [...shown].sort((a, b) => a - b),
  };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
};

describe("RoomSeqSync gap rules (B2)", () => {
  it("fills a 100-row gap with one forward read", async () => {
    const server = fakeRoom();
    server.state.head = 1100;
    const { sync, seqs } = newSync(server);
    sync.init(1000);
    sync.onSessionReady(1100);
    await flush();
    expect(server.state.afterReads).toEqual([1000]);
    expect(server.state.newestReads).toEqual([]);
    expect(seqs()).toEqual(Array.from({ length: 100 }, (_, n) => 1001 + n));
  });

  it("fills a 250-row gap with three forward reads", async () => {
    const server = fakeRoom();
    server.state.head = 1250;
    const { sync, seqs } = newSync(server);
    sync.init(1000);
    sync.onSessionReady(1250);
    await flush();
    expect(server.state.afterReads).toEqual([1000, 1100, 1200]);
    expect(seqs()).toEqual(Array.from({ length: 250 }, (_, n) => 1001 + n));
  });

  it("fills a gap at the threshold forward, not newest-first", async () => {
    const server = fakeRoom();
    server.state.head = 1000 + backfillThreshold;
    const { sync, seqs } = newSync(server);
    sync.init(1000);
    sync.onSessionReady(1000 + backfillThreshold);
    await flush();
    expect(server.state.newestReads).toEqual([]);
    expect(server.state.afterReads.length).toBe(backfillThreshold / 100);
    expect(seqs().length).toBe(backfillThreshold);
  });

  it("fills the design's 600-row case: newest 500 backwards, a boundary, one chunk to close", async () => {
    const server = fakeRoom();
    // L = 1000, H = 1600; rows 1601..1602 arrive live while the reads run.
    server.state.head = 1600;
    const { sync, seqs, boundaries, live } = newSync(server);
    sync.init(1000);
    // The two live messages land while the first read is in flight.
    server.fetchNewest.mockImplementationOnce(async () => {
      server.state.newestReads.push(100);
      live(1601);
      live(1602);
      expect(seqs()).toEqual([]);
      const rows: ChatMessage[] = [];
      for (let seq = 1501; seq <= 1600; seq += 1) rows.push(message(seq));
      return { messages: rows, hasMore: true };
    });
    sync.onSessionReady(1600);
    await flush();
    // Five backfill reads: the newest 100, then four below it — no forward read at all.
    expect(server.state.afterReads).toEqual([]);
    expect(server.state.newestReads).toEqual([100]);
    expect(server.state.beforeReads.map((read) => read.beforeSeq)).toEqual([
      1501, 1401, 1301, 1201,
    ]);
    // Everything from 1101 up (including the live 1601..1602) is shown exactly once.
    expect(seqs()).toEqual(Array.from({ length: 502 }, (_, n) => 1101 + n));
    // The unfetched 1001..1100 became a boundary, not a loss.
    expect(boundaries.at(-1)).toEqual([{ afterSeq: 1000, beforeSeq: 1101 }]);
    // Scrolling to the boundary loads one window and closes the gap.
    await sync.loadBoundaryChunk(boundaries.at(-1)![0]!);
    expect(server.state.beforeReads.at(-1)).toEqual({
      beforeSeq: 1101,
      limit: 100,
    });
    expect(seqs()).toEqual(Array.from({ length: 602 }, (_, n) => 1001 + n));
    expect(boundaries.at(-1)).toEqual([]);
    // Six requests in total, and no forward re-read afterwards.
    expect(
      server.state.newestReads.length +
        server.state.beforeReads.length +
        server.state.afterReads.length,
    ).toBe(6);
    await flush();
    expect(server.state.afterReads).toEqual([]);
  });

  it("keeps loading boundary windows on demand until the gap closes", async () => {
    const server = fakeRoom();
    server.state.head = 900;
    const { sync, boundaries } = newSync(server);
    sync.init(100);
    sync.onSessionReady(900);
    await flush();
    expect(boundaries.at(-1)).toEqual([{ afterSeq: 100, beforeSeq: 401 }]);
    await sync.loadBoundaryChunk(boundaries.at(-1)![0]!);
    expect(boundaries.at(-1)).toEqual([{ afterSeq: 100, beforeSeq: 301 }]);
    await sync.loadBoundaryChunk(boundaries.at(-1)![0]!);
    expect(boundaries.at(-1)).toEqual([{ afterSeq: 100, beforeSeq: 201 }]);
    await sync.loadBoundaryChunk(boundaries.at(-1)![0]!);
    expect(boundaries.at(-1)).toEqual([]);
    // The backfill itself read 801..500 newest-first; the chunks below the boundary follow it.
    expect(server.state.beforeReads.map((read) => read.beforeSeq)).toEqual([
      801, 701, 601, 501, 401, 301, 201,
    ]);
  });

  it("recovers a live message missed above the loaded block without touching the boundary", async () => {
    const server = fakeRoom();
    server.state.head = 1600;
    const { sync, boundaries } = newSync(server);
    sync.init(1000);
    sync.onSessionReady(1600);
    await flush();
    expect(boundaries.at(-1)).toEqual([{ afterSeq: 1000, beforeSeq: 1101 }]);
    // 1601..1603 were stored but their broadcasts never arrived; the next head report
    // reveals them.
    server.state.head = 1603;
    sync.onHead(1603);
    await flush();
    expect(server.state.afterReads).toEqual([1600]);
    expect(server.state.beforeReads.length).toBe(4);
    // The boundary is untouched.
    expect(boundaries.at(-1)).toEqual([{ afterSeq: 1000, beforeSeq: 1101 }]);
  });
});
