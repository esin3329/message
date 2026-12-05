import { io, type Socket } from "socket.io-client";
import type {
  ChatMessage,
  ClientToServerEvents,
  MemberChanged,
  RoomActivity,
  RoomCreated,
  RoomDeleted,
  RoomUpdated,
  ServerToClientEvents,
} from "@repo/api/socket-types";
import { apiOrigin } from "./apiOrigin";
import { authSession } from "./authSession";
import { markSocketActive } from "./socketLifecycle";
import { recordAckRoundTrip } from "./vitals/appMetrics";
import { setSocketPhase } from "./connectionState";
import { HeadsPoller, type HeadsResult, type RoomHead } from "./messageSync";
import {
  bindSendTransport,
  resolveQueuedFromLive,
  sendTransportStateChanged,
  type SendOutcome,
} from "./sendQueue";

// F2: the connection state store lives in connectionState.ts (no socket.io dependency, so it can
// be tested alone); the socket module is where screens read it.
export {
  getConnectionState,
  subscribeConnectionState,
  useConnectionState,
  type ConnectionState,
} from "./connectionState";

type AppSocket = Socket<ServerToClientEvents, ClientToServerEvents>;
type SocketListener = (socket: AppSocket) => void;
type ReadyListener = (rooms: RoomHead[] | null) => void;
let socket: AppSocket | null = null;
const listeners = new Set<SocketListener>();
const readyListeners = new Set<ReadyListener>();
// Heads of the connection that is (or was last) current, or null until its session:ready
// arrived. A page that mounts after the event syncs from these instead of waiting a full
// heads interval (B2).
let readyHeads: RoomHead[] | null = null;
const ackTimeoutMs = 10_000;
let refreshAttempt: {
  target: AppSocket;
  token: string;
  waitingForReady: boolean;
} | null = null;

// B1: sync:heads while connected and visible (see messageSync.ts). The poller is independent of
// the socket object so it survives reconnects; it only asks the current socket.
const headsPoller = new HeadsPoller({
  isConnected: () => socket?.connected ?? false,
  isVisible: () => document.visibilityState !== "hidden",
  request: () =>
    new Promise<HeadsResult>((resolve) => {
      if (!socket?.connected) {
        resolve({ kind: "failed" });
        return;
      }
      socket.timeout(ackTimeoutMs).emit("sync:heads", (error, result) => {
        if (error || !result) resolve({ kind: "failed" });
        else if ("error" in result)
          resolve({
            kind:
              result.error.code === "SESSION_SETUP_PENDING"
                ? "pending"
                : "failed",
          });
        else resolve({ kind: "ok", rooms: result.rooms });
      });
    }),
});
document.addEventListener("visibilitychange", () => headsPoller.update());

// The access token's subject is the user the socket acts as; queued text of anyone else is
// never sent on it.
function userIdFromToken(token: string): string {
  try {
    const payload = token.split(".")[1] ?? "";
    const claims: unknown = JSON.parse(
      atob(payload.replace(/-/g, "+").replace(/_/g, "/")),
    );
    if (typeof claims === "object" && claims !== null && "sub" in claims)
      return typeof claims.sub === "string" ? claims.sub : "";
  } catch {
    // Not a decodable token: nothing is sent for it.
  }
  return "";
}

function bindQueueTransport(token: string): void {
  bindSendTransport({
    userId: userIdFromToken(token),
    isConnected: () => socket?.connected ?? false,
    send: (payload, done) => {
      const sentAt = performance.now();
      socket
        ?.timeout(ackTimeoutMs)
        .emit("message:send", payload, (timeoutError, result) => {
          let outcome: SendOutcome;
          if (timeoutError || !result) outcome = { kind: "timeout" };
          else if ("error" in result) {
            const { code, message, retryAfterMs } = result.error;
            outcome = { kind: "error", code, message, retryAfterMs };
          } else outcome = { kind: "ok", message: result };
          // E3: only the elapsed time and the outcome class are recorded, never the message.
          recordAckRoundTrip(performance.now() - sentAt, outcome.kind);
          done(outcome);
        });
    },
  });
}

export function connectSocket(token: string): AppSocket {
  markSocketActive(true);
  if (socket) {
    const auth = socket.auth;
    if (typeof auth === "object" && auth !== null && "token" in auth)
      auth.token = token;
    bindQueueTransport(token);
    socket.connect();
    return socket;
  }
  const created = io(apiOrigin, {
    withCredentials: true,
    auth: { token },
    reconnection: true,
  }) as AppSocket;
  socket = created;
  setSocketPhase("connecting");
  created.on("connect", () => {
    if (socket === created) setSocketPhase("connected");
  });
  created.on("connect_error", () => {
    if (socket === created) setSocketPhase("reconnecting");
  });
  created.on("disconnect", () => {
    if (socket === created) setSocketPhase("reconnecting");
  });
  bindQueueTransport(token);
  created.on("connect", () => {
    for (const listener of listeners) listener(created);
    // Resend what was waiting for a connection, and compare room heads once (B1).
    sendTransportStateChanged();
    headsPoller.update();
  });
  // B2/E1: setup finished — every conversation room is joined, so an incremental read that
  // starts now cannot miss a message between the join and the read. Clients use the heads as
  // the anchor of the reconnect sync.
  created.on("session:ready", (ready) => {
    if (socket !== created) return;
    readyHeads = ready.rooms;
    for (const listener of readyListeners) listener(ready.rooms);
    if (refreshAttempt?.waitingForReady) retryRefresh(created);
  });
  // A handshake refused as `unauthorized` means the token we sent is stale (missed refresh,
  // laptop sleep, ...). Refresh it and reconnect with the new one; if the refresh cannot run
  // now, the auth layer retries and reconnects through its own session event (A2).
  created.on("connect_error", (error) => {
    if (error.message !== "unauthorized" || socket !== created) return;
    void authSession.refresh().then((result) => {
      if (result.status === "ok" && socket === created)
        connectSocket(result.session.accessToken);
    });
  });
  created.on("message:new", resolveQueuedFromLive);
  // The server disconnects the socket when the handshaken access token expires. By then a refresh
  // has already stored the replacement token in auth, so re-handshake immediately instead of
  // waiting for the next scheduled refresh (a revoked session simply fails the new handshake).
  created.on("disconnect", (reason) => {
    if (socket !== created) return;
    refreshAttempt = null;
    clearReady();
    sendTransportStateChanged();
    headsPoller.update();
    if (reason === "io server disconnect") created.connect();
  });
  return created;
}

export function getSocket(): AppSocket | null {
  return socket;
}

export function disconnectSocket(): void {
  const previous = socket;
  socket = null;
  setSocketPhase("none");
  refreshAttempt = null;
  clearReady();
  previous?.disconnect();
  markSocketActive(false);
  bindSendTransport(null);
  headsPoller.update();
}

function clearReady(): void {
  readyHeads = null;
  for (const listener of readyListeners) listener(null);
}

// Room heads from each periodic or reconnect sync:heads answer (B1).
export function onRoomHeads(listener: (rooms: RoomHead[]) => void): () => void {
  return headsPoller.subscribe(listener);
}

// B2: heads announced by session:ready — once per connection, right after every room was
// joined. A listener attached after the event still gets the current connection's heads, so a
// page that mounts mid-session syncs immediately instead of waiting for the next heads poll.
export function onSessionReady(listener: ReadyListener): () => void {
  readyListeners.add(listener);
  if (socket?.connected && readyHeads) listener(readyHeads);
  return () => {
    readyListeners.delete(listener);
  };
}

// B3: a rotated token re-authenticates the live connection instead of reconnecting. Only a
// socket that is actually connected can use the event; otherwise the (fresh) token goes into
// a normal handshake.
export function refreshSocketAuth(token: string): void {
  const target = socket;
  if (!target) {
    connectSocket(token);
    return;
  }
  const previous = target.auth;
  target.auth = { token };
  if (!target.connected) {
    // Replace a handshake that may already have sent the old credentials.
    if (target.active) target.disconnect();
    connectSocket(token);
    return;
  }
  if (typeof previous === "object" && previous.token === token) return;
  if (!refreshAttempt) sendRefresh(target, token);
}

function retryRefresh(target: AppSocket): void {
  if (refreshAttempt?.target !== target) return;
  const auth = target.auth;
  if (typeof auth !== "object" || typeof auth.token !== "string") return;
  sendRefresh(target, auth.token, true);
}

function sendRefresh(target: AppSocket, token: string, retried = false): void {
  const attempt = { target, token, waitingForReady: false };
  refreshAttempt = attempt;
  target.timeout(ackTimeoutMs).emit("auth:refresh", { token }, (error, ack) => {
    if (refreshAttempt !== attempt || socket !== target || !target.connected)
      return;
    if (
      !error &&
      ack &&
      "error" in ack &&
      ack.error.code === "SESSION_SETUP_PENDING" &&
      !retried
    ) {
      attempt.waitingForReady = true;
      // The ready event may have reached us while the ack was in flight.
      if (readyHeads) retryRefresh(target);
      return;
    }
    refreshAttempt = null;
    if (error || !ack || "error" in ack) {
      // connect() is a no-op on a connected socket. Force a fresh handshake with socket.auth.
      target.disconnect().connect();
      return;
    }
    // A peer tab can rotate again while the ack is in flight. Serialize updates so the server
    // cannot finish an older verification after a newer one and roll the socket back.
    const auth = target.auth;
    if (
      typeof auth === "object" &&
      typeof auth.token === "string" &&
      auth.token !== attempt.token
    )
      sendRefresh(target, auth.token);
  });
}

export function onSocketConnect(listener: SocketListener): () => void {
  listeners.add(listener);
  if (socket?.connected) listener(socket);
  return () => {
    listeners.delete(listener);
  };
}

export function onNewMessage(
  listener: (message: ChatMessage) => void,
): () => void {
  let attached: AppSocket | null = null;
  const unsubscribe = onSocketConnect((connected) => {
    // The same socket object is reused across reconnects, so attach only once per socket
    // instead of accumulating a duplicate listener on every connect event.
    if (attached === connected) return;
    attached?.off("message:new", listener);
    attached = connected;
    attached.on("message:new", listener);
  });
  return () => {
    unsubscribe();
    attached?.off("message:new", listener);
    attached = null;
  };
}

// C3: room lifecycle notices. One listener per event name, attached like onNewMessage.
type ServerEventPayloadMap = {
  "room:created": RoomCreated;
  "room:activity": RoomActivity;
  "room:updated": RoomUpdated;
  "room:deleted": RoomDeleted;
  "member:joined": MemberChanged;
  "member:left": MemberChanged;
};
function onServerEvent<EventName extends keyof ServerEventPayloadMap>(
  event: EventName,
  listener: (payload: ServerEventPayloadMap[EventName]) => void,
): () => void {
  let attached: AppSocket | null = null;
  const unsubscribe = onSocketConnect((connected) => {
    if (attached === connected) return;
    attached?.off(event, listener as never);
    attached = connected;
    attached.on(event, listener as never);
  });
  return () => {
    unsubscribe();
    attached?.off(event, listener as never);
    attached = null;
  };
}

export function onRoomUpdated(
  listener: (update: RoomUpdated) => void,
): () => void {
  return onServerEvent("room:updated", listener);
}

export function onRoomDeleted(
  listener: (update: RoomDeleted) => void,
): () => void {
  return onServerEvent("room:deleted", listener);
}

export function onMemberChanged(
  listener: (change: MemberChanged) => void,
): () => void {
  const offJoined = onServerEvent("member:joined", listener);
  const offLeft = onServerEvent("member:left", listener);
  return () => {
    offJoined();
    offLeft();
  };
}

// F3: list notices. `room:created` and `room:activity` reach every signed-in user; the
// activity preview (`lastMessage`) only arrives for rooms the user belongs to.
export function onRoomCreated(
  listener: (created: RoomCreated) => void,
): () => void {
  return onServerEvent("room:created", listener);
}

export function onRoomActivity(
  listener: (activity: RoomActivity) => void,
): () => void {
  return onServerEvent("room:activity", listener);
}
