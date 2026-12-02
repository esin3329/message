import { useSyncExternalStore } from "react";
import type { ChatMessage } from "./types";

// B1: in-memory send queue. Module-level on purpose: it must outlive React auth state, so a
// re-login dialog never drops queued text. It is emptied only by clearSendQueue() (explicit
// logout or a different user signing in) or by keepSendQueueFor() when another user takes over.
// It deliberately imports no socket code; socket.ts binds a transport after authentication, which
// keeps socket.io-client out of the unauthenticated entry chunk (N07).

export type QueuedStatus = "sending" | "failed" | "sent";
export type QueuedMessage = {
  clientId: string;
  roomId: string;
  userId: string;
  text: string;
  createdAt: string;
  status: QueuedStatus;
  // failed: why; sending: why the resend is delayed (rate limit, session recheck).
  error?: string;
  notice?: string;
  // sent: the stored row. It stays in the queue until the message list shows it, so the bubble
  // never disappears between the ack and the list update.
  message?: ChatMessage;
  // failed: the clientId is burnt (CLIENT_ID_CONFLICT); a retry must use a new one.
  freshClientId?: boolean;
};
export type SendOutcome =
  | { kind: "ok"; message: ChatMessage }
  | {
      kind: "error";
      code: string;
      message: string;
      retryAfterMs?: number;
    }
  | { kind: "timeout" };
export type SendTransport = {
  // The signed-in user the socket belongs to. Queued text of another user is never sent on it.
  userId: string;
  isConnected: () => boolean;
  send: (
    payload: { roomId: string; text: string; clientId: string },
    done: (outcome: SendOutcome) => void,
  ) => void;
};
export type SendQueueState = {
  items: readonly QueuedMessage[];
  connected: boolean;
};

const setupRetryDelayMs = 500;
const setupRetryMaxDelayMs = 3000;
const setupRetryLimit = 10;
const rateLimitMinDelayMs = 250;
const rateLimitMaxDelayMs = 60_000;
const rateLimitDefaultDelayMs = 1000;
const sessionRecheckDelayMs = 1000;
const sentRetentionMs = 10 * 60 * 1000;

let state: SendQueueState = { items: [], connected: false };
let transport: SendTransport | null = null;
// Callbacks from a previous connection (or a cleared queue) must not touch current items.
let generation = 0;
const inflight = new Set<string>();
const retryAt = new Map<string, number>();
const attempts = new Map<string, number>();
const listeners = new Set<() => void>();
let wakeTimer: ReturnType<typeof setTimeout> | undefined;

function setState(next: Partial<SendQueueState>): void {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

function patch(clientId: string, change: Partial<QueuedMessage>): void {
  let found = false;
  const items = state.items.map((item) => {
    if (item.clientId !== clientId) return item;
    found = true;
    return { ...item, ...change };
  });
  if (found) setState({ items });
}

export function newClientId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // randomUUID exists only in secure contexts; a plain-http dev host still needs a valid v4 id.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`;
}

const confirmListeners = new Set<(message: ChatMessage) => void>();

function confirm(clientId: string, message: ChatMessage): void {
  retryAt.delete(clientId);
  attempts.delete(clientId);
  patch(clientId, {
    status: "sent",
    message,
    error: undefined,
    notice: undefined,
  });
  for (const listener of confirmListeners) listener(message);
}

// Fires when one of our own messages is stored, whether the ack or the live copy came first.
export function subscribeSendConfirmed(
  listener: (message: ChatMessage) => void,
): () => void {
  confirmListeners.add(listener);
  return () => {
    confirmListeners.delete(listener);
  };
}

function handleOutcome(clientId: string, outcome: SendOutcome): void {
  const item = state.items.find((candidate) => candidate.clientId === clientId);
  if (!item || item.status !== "sending") return;
  if (outcome.kind === "ok") {
    confirm(clientId, outcome.message);
    return;
  }
  if (outcome.kind === "timeout") {
    patch(clientId, {
      status: "failed",
      error:
        "전송 결과를 확인하지 못했습니다. 다시 보내도 같은 메시지가 두 번 저장되지 않습니다.",
    });
    return;
  }
  if (outcome.code === "SESSION_SETUP_PENDING") {
    const count = (attempts.get(clientId) ?? 0) + 1;
    attempts.set(clientId, count);
    if (count > setupRetryLimit) {
      patch(clientId, { status: "failed", error: outcome.message });
      return;
    }
    retryAt.set(
      clientId,
      Date.now() + Math.min(setupRetryDelayMs * count, setupRetryMaxDelayMs),
    );
    return;
  }
  if (outcome.code === "RATE_LIMITED") {
    const delay = Math.min(
      Math.max(
        outcome.retryAfterMs ?? rateLimitDefaultDelayMs,
        rateLimitMinDelayMs,
      ),
      rateLimitMaxDelayMs,
    );
    retryAt.set(clientId, Date.now() + delay);
    patch(clientId, {
      notice: `전송이 너무 빨라 잠시 멈췄습니다. ${Math.ceil(delay / 1000)}초 뒤 자동으로 다시 보냅니다.`,
    });
    return;
  }
  if (outcome.code === "INVALID_SESSION") {
    // The server drops the socket; the item waits for the next connection, which only exists
    // once the session is restored or the user signs in again. The text stays queued meanwhile.
    retryAt.set(clientId, Date.now() + sessionRecheckDelayMs);
    patch(clientId, {
      notice: "로그인 상태를 확인하는 중입니다. 확인되면 자동으로 보냅니다.",
    });
    return;
  }
  if (outcome.code === "CLIENT_ID_CONFLICT") {
    // The server would answer the same clientId with the same conflict, so there is no automatic
    // resend; "다시 보내기" sends the text again under a fresh clientId.
    patch(clientId, {
      status: "failed",
      error: outcome.message,
      freshClientId: true,
    });
    return;
  }
  patch(clientId, { status: "failed", error: outcome.message });
}

function dispatch(item: QueuedMessage, active: SendTransport): void {
  const clientId = item.clientId;
  const issued = generation;
  inflight.add(clientId);
  if (item.notice) patch(clientId, { notice: undefined });
  active.send({ roomId: item.roomId, text: item.text, clientId }, (outcome) => {
    if (issued !== generation || !inflight.delete(clientId)) return;
    handleOutcome(clientId, outcome);
    pump();
  });
}

// Sends the oldest waiting item of every room, one at a time per room, so the sender's own
// messages keep the order they were typed in (the server assigns seq in arrival order).
// Failed items do not block later ones; retrying one is an explicit user action.
function pump(): void {
  clearTimeout(wakeTimer);
  wakeTimer = undefined;
  const active = transport;
  if (!active || !active.isConnected()) return;
  const now = Date.now();
  const heads = new Set<string>();
  let wakeAt = Infinity;
  for (const item of state.items) {
    if (item.status !== "sending" || item.userId !== active.userId) continue;
    if (heads.has(item.roomId)) continue;
    heads.add(item.roomId);
    if (inflight.has(item.clientId)) continue;
    const due = retryAt.get(item.clientId) ?? 0;
    if (due > now) {
      wakeAt = Math.min(wakeAt, due);
      continue;
    }
    dispatch(item, active);
  }
  if (wakeAt !== Infinity) wakeTimer = setTimeout(pump, wakeAt - now);
}

export function enqueueMessage(input: {
  roomId: string;
  userId: string;
  text: string;
}): string {
  const clientId = newClientId();
  const now = Date.now();
  const kept = state.items.filter(
    (item) =>
      item.userId === input.userId &&
      !(
        item.status === "sent" &&
        now - Date.parse(item.createdAt) > sentRetentionMs
      ),
  );
  setState({
    items: [
      ...kept,
      {
        clientId,
        roomId: input.roomId,
        userId: input.userId,
        text: input.text,
        createdAt: new Date(now).toISOString(),
        status: "sending",
      },
    ],
  });
  pump();
  return clientId;
}

export function retryQueued(clientId: string): void {
  const item = state.items.find((candidate) => candidate.clientId === clientId);
  if (!item || item.status !== "failed") return;
  retryAt.delete(clientId);
  attempts.delete(clientId);
  patch(clientId, {
    clientId: item.freshClientId ? newClientId() : clientId,
    status: "sending",
    error: undefined,
    notice: undefined,
    freshClientId: undefined,
  });
  pump();
}

export function removeQueued(clientId: string): void {
  if (!state.items.some((item) => item.clientId === clientId)) return;
  inflight.delete(clientId);
  retryAt.delete(clientId);
  attempts.delete(clientId);
  setState({ items: state.items.filter((item) => item.clientId !== clientId) });
  pump();
}

// Called once the message list shows these stored rows; their queue entries are redundant.
export function dropSentMessages(messageIds: ReadonlySet<string>): void {
  const items = state.items.filter(
    (item) =>
      !(
        item.status === "sent" &&
        item.message &&
        messageIds.has(item.message.id)
      ),
  );
  if (items.length !== state.items.length) setState({ items });
}

// Another account took over: its queue must never be sent as, or shown to, the new user.
export function keepSendQueueFor(userId: string): void {
  const items = state.items.filter((item) => item.userId === userId);
  if (items.length === state.items.length) return;
  for (const item of state.items)
    if (item.userId !== userId) {
      inflight.delete(item.clientId);
      retryAt.delete(item.clientId);
      attempts.delete(item.clientId);
    }
  setState({ items });
}

// Contract for the auth code: call on explicit logout and when a different user signs in.
// Never on an expired session or an open re-login dialog, which must keep the queue.
export function clearSendQueue(): void {
  generation += 1;
  inflight.clear();
  retryAt.clear();
  attempts.clear();
  clearTimeout(wakeTimer);
  wakeTimer = undefined;
  setState({ items: [] });
}

// A message:new carrying our clientId confirms the item even if the ack is still in flight.
export function resolveQueuedFromLive(message: ChatMessage): void {
  if (!message.clientId) return;
  const item = state.items.find(
    (candidate) => candidate.clientId === message.clientId,
  );
  if (
    !item ||
    item.status === "sent" ||
    item.userId !== message.senderId ||
    item.roomId !== message.roomId
  )
    return;
  confirm(item.clientId, message);
}

export function bindSendTransport(next: SendTransport | null): void {
  transport = next;
  sendTransportStateChanged();
}

// Connect/disconnect of the bound socket. A new connection resends everything still waiting.
export function sendTransportStateChanged(): void {
  const connected = transport?.isConnected() ?? false;
  if (!connected) {
    generation += 1;
    inflight.clear();
  } else attempts.clear();
  if (connected !== state.connected) setState({ connected });
  if (connected) pump();
}

export function subscribeSendQueue(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getSendQueueState(): SendQueueState {
  return state;
}

export function useSendQueue(): SendQueueState {
  return useSyncExternalStore(
    subscribeSendQueue,
    getSendQueueState,
    getSendQueueState,
  );
}
