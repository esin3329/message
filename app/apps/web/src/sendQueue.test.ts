import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bindSendTransport,
  clearSendQueue,
  dropSentMessages,
  enqueueMessage,
  getSendQueueState,
  keepSendQueueFor,
  newClientId,
  removeQueued,
  resolveQueuedFromLive,
  retryQueued,
  sendTransportStateChanged,
  subscribeSendConfirmed,
  type SendOutcome,
} from "./sendQueue";
import type { ChatMessage } from "./types";

type Sent = {
  payload: { roomId: string; text: string; clientId: string };
  done: (outcome: SendOutcome) => void;
};

function stored(clientId: string, seq = 1, senderId = "user-1"): ChatMessage {
  return {
    id: `m-${clientId}`,
    roomId: "room-1",
    senderId,
    seq,
    text: "hi",
    createdAt: "2026-01-01T00:00:00.000Z",
    sender: { id: senderId, username: "alice" },
    clientId,
  };
}

describe("send queue (B1)", () => {
  let connected: boolean;
  let sent: Sent[];

  function bind(userId = "user-1"): void {
    bindSendTransport({
      userId,
      isConnected: () => connected,
      send: (payload, done) => sent.push({ payload, done }),
    });
  }
  const status = (clientId: string) =>
    getSendQueueState().items.find((item) => item.clientId === clientId);

  beforeEach(() => {
    vi.useFakeTimers();
    connected = true;
    sent = [];
    bind();
  });
  afterEach(() => {
    clearSendQueue();
    bindSendTransport(null);
    vi.useRealTimers();
  });

  it("generates RFC 4122 v4 client ids, also where randomUUID is unavailable (insecure context)", () => {
    const v4 =
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(newClientId()).toMatch(v4);
    vi.stubGlobal("crypto", {
      getRandomValues: crypto.getRandomValues.bind(crypto),
    });
    try {
      expect(newClientId()).toMatch(v4);
      expect(newClientId()).not.toBe(newClientId());
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows a message as sending at once and confirms it with the ack", () => {
    const confirmed = vi.fn();
    const off = subscribeSendConfirmed(confirmed);
    const clientId = enqueueMessage({
      roomId: "room-1",
      userId: "user-1",
      text: "hi",
    });
    expect(status(clientId)?.status).toBe("sending");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload).toEqual({
      roomId: "room-1",
      text: "hi",
      clientId,
    });
    sent[0]?.done({ kind: "ok", message: stored(clientId, 4) });
    expect(status(clientId)).toMatchObject({ status: "sent" });
    expect(confirmed).toHaveBeenCalledWith(expect.objectContaining({ seq: 4 }));
    off();
  });

  it("keeps text queued while offline and sends it on reconnect, in typing order", () => {
    connected = false;
    sendTransportStateChanged();
    const a = enqueueMessage({ roomId: "room-1", userId: "user-1", text: "a" });
    const b = enqueueMessage({ roomId: "room-1", userId: "user-1", text: "b" });
    expect(sent).toHaveLength(0);
    expect(getSendQueueState().connected).toBe(false);
    connected = true;
    sendTransportStateChanged();
    // One at a time per room: b waits for a's ack so the server sees them in order.
    expect(sent.map((entry) => entry.payload.clientId)).toEqual([a]);
    sent[0]?.done({ kind: "ok", message: stored(a, 1) });
    expect(sent.map((entry) => entry.payload.clientId)).toEqual([a, b]);
  });

  it("sends different rooms independently", () => {
    enqueueMessage({ roomId: "room-1", userId: "user-1", text: "a" });
    enqueueMessage({ roomId: "room-2", userId: "user-1", text: "b" });
    expect(sent).toHaveLength(2);
  });

  it("resends an in-flight message after a reconnect with the same clientId", () => {
    const id = enqueueMessage({
      roomId: "room-1",
      userId: "user-1",
      text: "a",
    });
    connected = false;
    sendTransportStateChanged();
    // The ack of the dead connection never counts.
    sent[0]?.done({ kind: "ok", message: stored(id, 1) });
    expect(status(id)?.status).toBe("sending");
    connected = true;
    sendTransportStateChanged();
    expect(sent).toHaveLength(2);
    expect(sent[1]?.payload.clientId).toBe(id);
  });

  it("retries SESSION_SETUP_PENDING automatically and gives up after the limit", () => {
    const id = enqueueMessage({
      roomId: "room-1",
      userId: "user-1",
      text: "a",
    });
    const pending: SendOutcome = {
      kind: "error",
      code: "SESSION_SETUP_PENDING",
      message: "연결 준비 중입니다",
    };
    sent[0]?.done(pending);
    expect(status(id)?.status).toBe("sending");
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(500);
    expect(sent).toHaveLength(2);
    for (let attempt = 2; attempt <= 11; attempt += 1) {
      sent.at(-1)?.done(pending);
      vi.advanceTimersByTime(3000);
    }
    expect(status(id)).toMatchObject({
      status: "failed",
      error: "연결 준비 중입니다",
    });
  });

  it("holds a RATE_LIMITED item as sending and resends after retryAfterMs", () => {
    const id = enqueueMessage({
      roomId: "room-1",
      userId: "user-1",
      text: "a",
    });
    sent[0]?.done({
      kind: "error",
      code: "RATE_LIMITED",
      message: "너무 빠릅니다",
      retryAfterMs: 2400,
    });
    expect(status(id)?.status).toBe("sending");
    expect(status(id)?.notice).toContain("3초");
    vi.advanceTimersByTime(2399);
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sent).toHaveLength(2);
    expect(status(id)?.notice).toBeUndefined();
    sent[1]?.done({ kind: "ok", message: stored(id, 2) });
    expect(status(id)?.status).toBe("sent");
  });

  it("keeps the text queued when the session is invalid, until a connection exists again", () => {
    const id = enqueueMessage({
      roomId: "room-1",
      userId: "user-1",
      text: "a",
    });
    connected = false;
    sent[0]?.done({
      kind: "error",
      code: "INVALID_SESSION",
      message: "세션이 만료되었습니다",
    });
    // The generation changed on disconnect, so this ack is ignored; the same holds if it lands first.
    sendTransportStateChanged();
    expect(status(id)?.status).toBe("sending");
    vi.advanceTimersByTime(5000);
    expect(sent).toHaveLength(1);
    connected = true;
    sendTransportStateChanged();
    expect(sent).toHaveLength(2);
  });

  it("marks timeouts and rejections failed; retry resends with the same clientId", () => {
    const id = enqueueMessage({
      roomId: "room-1",
      userId: "user-1",
      text: "a",
    });
    sent[0]?.done({ kind: "timeout" });
    expect(status(id)?.status).toBe("failed");
    expect(status(id)?.error).toContain("두 번 저장되지 않습니다");
    retryQueued(id);
    expect(status(id)?.status).toBe("sending");
    expect(sent[1]?.payload.clientId).toBe(id);
    sent[1]?.done({
      kind: "error",
      code: "ROOM_FORBIDDEN",
      message: "참여자만 보낼 수 있습니다",
    });
    expect(status(id)).toMatchObject({
      status: "failed",
      error: "참여자만 보낼 수 있습니다",
    });
  });

  it("fails a CLIENT_ID_CONFLICT without resending, and retry sends the text under a new clientId", () => {
    const id = enqueueMessage({
      roomId: "room-1",
      userId: "user-1",
      text: "a",
    });
    sent[0]?.done({
      kind: "error",
      code: "CLIENT_ID_CONFLICT",
      message: "같은 메시지 식별자가 이미 사용되었습니다",
    });
    vi.advanceTimersByTime(60_000);
    expect(sent).toHaveLength(1);
    expect(status(id)).toMatchObject({
      status: "failed",
      error: "같은 메시지 식별자가 이미 사용되었습니다",
    });
    retryQueued(id);
    expect(status(id)).toBeUndefined();
    expect(sent).toHaveLength(2);
    const fresh = sent[1]!.payload.clientId;
    expect(fresh).not.toBe(id);
    expect(sent[1]!.payload.text).toBe("a");
    expect(status(fresh)?.status).toBe("sending");
    sent[1]?.done({ kind: "ok", message: stored(fresh, 2) });
    expect(status(fresh)?.status).toBe("sent");
  });

  it("does not attach a live message of another room to a queued entry with the same clientId", () => {
    const id = enqueueMessage({
      roomId: "room-2",
      userId: "user-1",
      text: "a",
    });
    resolveQueuedFromLive(stored(id, 3));
    expect(status(id)?.status).toBe("sending");
  });

  it("does not let a failed message block later ones", () => {
    const first = enqueueMessage({
      roomId: "room-1",
      userId: "user-1",
      text: "a",
    });
    sent[0]?.done({ kind: "timeout" });
    const second = enqueueMessage({
      roomId: "room-1",
      userId: "user-1",
      text: "b",
    });
    expect(sent.at(-1)?.payload.clientId).toBe(second);
    expect(status(first)?.status).toBe("failed");
  });

  it("deletes an entry, and a deleted in-flight entry's late ack changes nothing", () => {
    const id = enqueueMessage({
      roomId: "room-1",
      userId: "user-1",
      text: "a",
    });
    removeQueued(id);
    expect(status(id)).toBeUndefined();
    sent[0]?.done({ kind: "ok", message: stored(id, 1) });
    expect(getSendQueueState().items).toHaveLength(0);
  });

  it("merges a message:new that carries our clientId before the ack arrives", () => {
    const confirmed = vi.fn();
    const off = subscribeSendConfirmed(confirmed);
    const id = enqueueMessage({
      roomId: "room-1",
      userId: "user-1",
      text: "a",
    });
    resolveQueuedFromLive(stored(id, 3));
    expect(status(id)).toMatchObject({ status: "sent" });
    expect(confirmed).toHaveBeenCalledTimes(1);
    // The ack that follows must not confirm twice.
    sent[0]?.done({ kind: "ok", message: stored(id, 3) });
    expect(confirmed).toHaveBeenCalledTimes(1);
    off();
  });

  it("ignores live messages of other users or without a known clientId", () => {
    const id = enqueueMessage({
      roomId: "room-1",
      userId: "user-1",
      text: "a",
    });
    resolveQueuedFromLive(stored(id, 3, "user-9"));
    resolveQueuedFromLive({ ...stored(id, 3), clientId: undefined });
    resolveQueuedFromLive(stored("someone-elses", 4));
    expect(status(id)?.status).toBe("sending");
  });

  it("drops sent entries once the list shows the stored row", () => {
    const id = enqueueMessage({
      roomId: "room-1",
      userId: "user-1",
      text: "a",
    });
    sent[0]?.done({ kind: "ok", message: stored(id, 1) });
    dropSentMessages(new Set(["other"]));
    expect(getSendQueueState().items).toHaveLength(1);
    dropSentMessages(new Set([`m-${id}`]));
    expect(getSendQueueState().items).toHaveLength(0);
  });

  it("never sends one user's queue on another user's socket and drops it when that user takes over", () => {
    bind("user-2");
    const id = enqueueMessage({
      roomId: "room-1",
      userId: "user-1",
      text: "a",
    });
    expect(sent).toHaveLength(0);
    expect(status(id)?.status).toBe("sending");
    keepSendQueueFor("user-2");
    expect(getSendQueueState().items).toHaveLength(0);
  });

  it("is emptied only by clearSendQueue; a disconnect or a closed transport keeps it", () => {
    const id = enqueueMessage({
      roomId: "room-1",
      userId: "user-1",
      text: "a",
    });
    connected = false;
    sendTransportStateChanged();
    bindSendTransport(null);
    expect(status(id)?.status).toBe("sending");
    clearSendQueue();
    expect(getSendQueueState().items).toHaveLength(0);
  });
});
