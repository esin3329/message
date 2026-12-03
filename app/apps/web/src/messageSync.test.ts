import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HeadsPoller,
  RoomSeqSync,
  headsIntervalMs,
  headsSetupRetryMs,
  type HeadsResult,
  type MessageSlice,
} from "./messageSync";
import type { ChatMessage } from "./types";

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

// A fake server: rows 1..head exist except `deleted`; reads return rows above afterSeq.
function fakeServer(initialHead: number, deleted: number[] = []) {
  const state = { head: initialHead, reads: [] as number[], failNext: false };
  const fetchAfter = vi.fn(async (afterSeq: number): Promise<MessageSlice> => {
    state.reads.push(afterSeq);
    if (state.failNext) {
      state.failNext = false;
      throw new Error("network");
    }
    const rows: ChatMessage[] = [];
    for (let seq = afterSeq + 1; seq <= state.head; seq += 1)
      if (!deleted.includes(seq)) rows.push(message(seq));
    return { messages: rows.slice(0, 100), hasMore: rows.length > 100 };
  });
  return { state, fetchAfter };
}

function newSync(server: ReturnType<typeof fakeServer>) {
  const shown = new Map<string, number>();
  const unexpected = async (): Promise<MessageSlice> => {
    throw new Error("unexpected reverse read");
  };
  const sync = new RoomSeqSync({
    fetchAfter: server.fetchAfter,
    fetchNewest: unexpected,
    fetchBefore: unexpected,
  });
  sync.setDeliver((batch) => {
    for (const m of batch) shown.set(m.id, m.seq);
  });
  return { sync, shown, seqs: () => [...shown.values()].sort((a, b) => a - b) };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

async function openSubscription(
  sync: RoomSeqSync,
  server: ReturnType<typeof fakeServer>,
  cachedHead: number,
): Promise<void> {
  const head = server.state.head;
  server.state.head = cachedHead;
  sync.onSessionReady(cachedHead);
  await flush();
  server.state.head = head;
  server.fetchAfter.mockClear();
  server.state.reads.length = 0;
}

describe("RoomSeqSync", () => {
  it("does nothing while live seqs are consecutive", async () => {
    const server = fakeServer(10);
    const { sync } = newSync(server);
    sync.init(10);
    await openSubscription(sync, server, 10);
    sync.receive(message(11));
    sync.receive(message(12));
    sync.receive(message(12));
    sync.receive(message(3));
    await flush();
    expect(server.fetchAfter).not.toHaveBeenCalled();
  });

  it("reads from the last contiguous seq when a live seq skips ahead", async () => {
    const server = fakeServer(13);
    const { sync, seqs } = newSync(server);
    sync.init(10);
    await openSubscription(sync, server, 10);
    sync.receive(message(13));
    await flush();
    expect(server.state.reads).toEqual([10]);
    expect(seqs()).toEqual([11, 12, 13]);
  });

  it("treats an out-of-order broadcast (seq 12 before 11) as a harmless gap", async () => {
    const server = fakeServer(12);
    const { sync, seqs } = newSync(server);
    sync.init(10);
    await openSubscription(sync, server, 10);
    sync.receive(message(12));
    sync.receive(message(11));
    await flush();
    expect(seqs()).toEqual([11, 12]);
    // Everything is contiguous now: a later consecutive message needs no read.
    server.state.head = 13;
    server.fetchAfter.mockClear();
    sync.receive(message(13));
    await flush();
    expect(server.fetchAfter).not.toHaveBeenCalled();
  });

  it("reads when the room head is ahead and settles when it is equal", async () => {
    const server = fakeServer(12);
    const { sync, seqs } = newSync(server);
    sync.init(10);
    await openSubscription(sync, server, 10);
    sync.onHead(10);
    await flush();
    expect(server.fetchAfter).not.toHaveBeenCalled();
    sync.onHead(12);
    await flush();
    expect(seqs()).toEqual([11, 12]);
    server.fetchAfter.mockClear();
    sync.onHead(12);
    await flush();
    expect(server.fetchAfter).not.toHaveBeenCalled();
  });

  it("pages with hasMore and fills gaps larger than one page", async () => {
    const server = fakeServer(250);
    const { sync, seqs } = newSync(server);
    sync.init(0);
    sync.onSessionReady(250);
    await flush();
    expect(server.state.reads).toEqual([0, 100, 200]);
    expect(seqs()).toHaveLength(250);
  });

  it("does not re-read forever for rows the server deleted", async () => {
    const server = fakeServer(15, [12, 14, 15]);
    const { sync, seqs } = newSync(server);
    sync.init(10);
    await openSubscription(sync, server, 10);
    sync.onHead(15);
    await flush();
    expect(seqs()).toEqual([11, 13]);
    expect(server.state.reads).toEqual([10]);
    server.fetchAfter.mockClear();
    sync.onHead(15);
    await flush();
    expect(server.fetchAfter).not.toHaveBeenCalled();
  });

  it("re-reads once for a message saved after the read started (rows below it are not lost)", async () => {
    const server = fakeServer(11);
    const { sync, seqs } = newSync(server);
    sync.init(10);
    await openSubscription(sync, server, 10);
    // The first read sees head 11; while it runs, 12 is saved (its broadcast fails) and 13 is
    // saved and broadcast, so only 13 arrives live.
    server.fetchAfter.mockImplementationOnce(async (afterSeq) => {
      server.state.reads.push(afterSeq);
      server.state.head = 13;
      sync.receive(message(13));
      return { messages: [message(11)], hasMore: false };
    });
    sync.onHead(11);
    await flush();
    expect(server.state.reads).toEqual([10, 11]);
    expect(seqs()).toEqual([11, 12, 13]);
  });

  it("remembers seqs seen before the baseline is known and uses them after init", async () => {
    const server = fakeServer(13);
    const { sync, seqs } = newSync(server);
    sync.onSessionReady(13);
    sync.receive(message(13));
    await flush();
    expect(server.fetchAfter).not.toHaveBeenCalled();
    sync.init(10);
    await flush();
    expect(seqs()).toEqual([11, 12, 13]);
  });

  it("keeps its state after a failed read and succeeds on the next trigger", async () => {
    const server = fakeServer(12);
    const { sync, seqs } = newSync(server);
    sync.init(10);
    await openSubscription(sync, server, 10);
    server.state.failNext = true;
    sync.onHead(12);
    await flush();
    expect(seqs()).toEqual([]);
    sync.onHead(12);
    await flush();
    expect(seqs()).toEqual([11, 12]);
  });

  it("runs one read at a time and folds concurrent triggers into a re-run", async () => {
    const server = fakeServer(12);
    const { sync, seqs } = newSync(server);
    sync.init(10);
    await openSubscription(sync, server, 10);
    sync.receive(message(12));
    sync.onHead(12);
    sync.receive(message(12));
    await flush();
    expect(server.fetchAfter).toHaveBeenCalledTimes(1);
    expect(seqs()).toEqual([11, 12]);
  });

  it("starts a new read on readiness even when the previous connection's read is still pending", async () => {
    const server = fakeServer(12);
    const { sync, seqs } = newSync(server);
    let completePrevious!: (slice: MessageSlice) => void;
    server.fetchAfter.mockReturnValueOnce(
      new Promise((resolve) => {
        completePrevious = resolve;
      }),
    );
    sync.init(10);
    sync.onSessionReady(12);
    sync.onSessionReady(null);
    server.state.head = 13;
    sync.onSessionReady(13);
    await flush();
    expect(seqs()).toEqual([11, 12, 13]);
    completePrevious({ messages: [message(12)], hasMore: true });
    await flush();
    expect(server.fetchAfter.mock.calls).toEqual([[10], [10]]);
  });

  it.each(["before ready", "before history", "during read", "lost tail"])(
    "settles the %s interleaving across 1,000 seeded runs",
    async (timing) => {
      vi.useFakeTimers();
      let seed = 0x51a6;
      try {
        for (let round = 0; round < 1_000; round += 1) {
          seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
          const baseline = 1 + (seed % 10_000);
          const next = baseline + 1;
          const server = fakeServer(baseline);
          const { sync } = newSync(server);
          const delivered: number[] = [];
          sync.setDeliver((batch) =>
            delivered.push(...batch.map((row) => row.seq)),
          );
          if (timing !== "before history") sync.init(baseline);
          if (timing === "before ready") server.state.head = next;
          if (timing === "during read") {
            server.fetchAfter.mockImplementationOnce(async () => {
              server.state.head = next;
              sync.receive(message(next));
              // The REST response can contain a duplicate of the live row.
              return { messages: [message(next)], hasMore: false };
            });
          }
          expect(server.fetchAfter).not.toHaveBeenCalled();
          sync.onSessionReady(server.state.head);
          if (timing === "before history") {
            server.state.head = next;
            sync.receive(message(next));
            expect(server.fetchAfter).not.toHaveBeenCalled();
            sync.init(baseline);
          }
          if (timing === "lost tail") {
            // fetchAfter already took its snapshot. The broadcast for the next row is lost.
            server.state.head = next;
            setTimeout(() => sync.onHead(server.state.head), headsIntervalMs);
            await flush();
            expect(delivered).toEqual([]);
            vi.advanceTimersByTime(headsIntervalMs);
          }
          await flush();
          expect(delivered).toEqual([next]);
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

describe("HeadsPoller", () => {
  let connected: boolean;
  let visible: boolean;
  let request: ReturnType<typeof vi.fn<() => Promise<HeadsResult>>>;
  let heads: Array<{ roomId: string; lastSeq: number }[]>;
  let poller: HeadsPoller;

  beforeEach(() => {
    vi.useFakeTimers();
    connected = true;
    visible = true;
    heads = [];
    request = vi.fn(async (): Promise<HeadsResult> => ({
      kind: "ok",
      rooms: [{ roomId: "room-1", lastSeq: 7 }],
    }));
    poller = new HeadsPoller({
      isConnected: () => connected,
      isVisible: () => visible,
      request,
    });
    poller.subscribe((rooms) => heads.push(rooms));
  });
  afterEach(() => {
    poller.stop();
    vi.useRealTimers();
  });

  it("asks once on connect, then every 30 seconds while connected and visible", async () => {
    poller.update();
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(1);
    expect(heads).toEqual([[{ roomId: "room-1", lastSeq: 7 }]]);
    await vi.advanceTimersByTimeAsync(headsIntervalMs - 1);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(headsIntervalMs * 2);
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("does not stack a second timer when update() is called again", async () => {
    poller.update();
    poller.update();
    await vi.advanceTimersByTimeAsync(headsIntervalMs);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("sends nothing while hidden and asks immediately when visible again", async () => {
    poller.update();
    await vi.advanceTimersByTimeAsync(0);
    visible = false;
    poller.update();
    await vi.advanceTimersByTimeAsync(headsIntervalMs * 5);
    expect(request).toHaveBeenCalledTimes(1);
    visible = true;
    poller.update();
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(headsIntervalMs);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("stops while disconnected and asks again on reconnect", async () => {
    poller.update();
    await vi.advanceTimersByTimeAsync(0);
    connected = false;
    poller.update();
    await vi.advanceTimersByTimeAsync(headsIntervalMs * 3);
    expect(request).toHaveBeenCalledTimes(1);
    connected = true;
    poller.update();
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("retries shortly while the server is still setting the session up", async () => {
    request.mockResolvedValueOnce({ kind: "pending" });
    request.mockResolvedValueOnce({ kind: "pending" });
    poller.update();
    await vi.advanceTimersByTimeAsync(0);
    expect(heads).toEqual([]);
    await vi.advanceTimersByTimeAsync(headsSetupRetryMs);
    expect(heads).toEqual([]);
    await vi.advanceTimersByTimeAsync(headsSetupRetryMs);
    expect(request).toHaveBeenCalledTimes(3);
    expect(heads).toHaveLength(1);
  });

  it("drops an answer that arrives after the poller stopped", async () => {
    let answer: (result: HeadsResult) => void = () => {};
    request.mockImplementationOnce(
      () => new Promise<HeadsResult>((resolve) => (answer = resolve)),
    );
    poller.update();
    await vi.advanceTimersByTimeAsync(0);
    connected = false;
    poller.update();
    answer({ kind: "ok", rooms: [{ roomId: "room-1", lastSeq: 9 }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(heads).toEqual([]);
  });

  it("survives a failed request and keeps its schedule", async () => {
    request.mockRejectedValueOnce(new Error("socket closed"));
    poller.update();
    await vi.advanceTimersByTimeAsync(headsIntervalMs);
    expect(request).toHaveBeenCalledTimes(2);
    expect(heads).toHaveLength(1);
  });
});
