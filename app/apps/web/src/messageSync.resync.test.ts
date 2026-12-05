import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomSeqSync, type MessageSlice } from "./messageSync";
import { recordResync } from "./vitals/appMetrics";
import type { ChatMessage } from "./types";

vi.mock("./vitals/appMetrics", () => ({ recordResync: vi.fn() }));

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

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

let clock = 0;
beforeEach(() => {
  clock = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  vi.mocked(recordResync).mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
});

function setup(head = { value: 10 }) {
  let failNext = false;
  const fetchAfter = vi.fn(async (afterSeq: number): Promise<MessageSlice> => {
    clock += 120;
    if (failNext) {
      failNext = false;
      throw new Error("network");
    }
    const rows: ChatMessage[] = [];
    for (let seq = afterSeq + 1; seq <= head.value; seq += 1)
      rows.push(message(seq));
    return { messages: rows, hasMore: false };
  });
  const unexpected = async (): Promise<MessageSlice> => {
    throw new Error("unexpected reverse read");
  };
  const sync = new RoomSeqSync({
    fetchAfter,
    fetchNewest: unexpected,
    fetchBefore: unexpected,
  });
  sync.setDeliver(() => undefined);
  sync.init(10);
  return { sync, head, failNext: () => (failNext = true) };
}

describe("E3: reconnect gap-fill timing", () => {
  it("does not measure the first session:ready of a room view", async () => {
    const { sync } = setup();
    sync.onSessionReady(10);
    await flush();
    expect(recordResync).not.toHaveBeenCalled();
  });

  it("measures session:ready to caught-up for a later ready, once", async () => {
    const { sync, head } = setup();
    sync.onSessionReady(10);
    await flush();
    sync.onSessionReady(null);
    head.value = 14;
    clock += 5000;
    sync.onSessionReady(14);
    await flush();
    sync.onHead(14);
    await flush();
    expect(recordResync).toHaveBeenCalledTimes(1);
    // Only the read is inside the measured span; the 5 s offline time is not.
    expect(recordResync).toHaveBeenCalledWith(120, "ok");
  });

  it("records a failed first attempt once and does not record the later repair", async () => {
    const { sync, failNext } = setup();
    sync.onSessionReady(10);
    await flush();
    failNext();
    sync.onSessionReady(12);
    await flush();
    expect(recordResync).toHaveBeenCalledTimes(1);
    expect(recordResync).toHaveBeenLastCalledWith(120, "failed");
    sync.onHead(12);
    await flush();
    expect(recordResync).toHaveBeenCalledTimes(1);
  });

  it("drops the measurement of a connection that was replaced before it finished", async () => {
    const { sync } = setup();
    sync.onSessionReady(10);
    await flush();
    sync.onSessionReady(11);
    sync.onSessionReady(null);
    await flush();
    expect(recordResync).not.toHaveBeenCalled();
  });
});
