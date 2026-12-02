import { io, type Socket } from "socket.io-client";
import type {
  ChatMessage,
  ClientToServerEvents,
  ServerToClientEvents,
} from "@repo/api/socket-types";
import { apiOrigin } from "./apiOrigin";
import { authSession } from "./authSession";
import { markSocketActive } from "./socketLifecycle";
import { HeadsPoller, type HeadsResult, type RoomHead } from "./messageSync";
import {
  bindSendTransport,
  resolveQueuedFromLive,
  sendTransportStateChanged,
  type SendOutcome,
} from "./sendQueue";
type AppSocket = Socket<ServerToClientEvents, ClientToServerEvents>;
type SocketListener = (socket: AppSocket) => void;
let socket: AppSocket | null = null;
const listeners = new Set<SocketListener>();
const ackTimeoutMs = 10_000;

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
      socket
        ?.timeout(ackTimeoutMs)
        .emit("message:send", payload, (timeoutError, result) => {
          let outcome: SendOutcome;
          if (timeoutError || !result) outcome = { kind: "timeout" };
          else if ("error" in result) {
            const { code, message, retryAfterMs } = result.error;
            outcome = { kind: "error", code, message, retryAfterMs };
          } else outcome = { kind: "ok", message: result };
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
  bindQueueTransport(token);
  created.on("connect", () => {
    for (const listener of listeners) listener(created);
    // Resend what was waiting for a connection, and compare room heads once (B1).
    sendTransportStateChanged();
    headsPoller.update();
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
    sendTransportStateChanged();
    headsPoller.update();
    if (reason === "io server disconnect" && socket === created)
      created.connect();
  });
  return created;
}

export function getSocket(): AppSocket | null {
  return socket;
}

export function disconnectSocket(): void {
  socket?.disconnect();
  socket = null;
  markSocketActive(false);
  bindSendTransport(null);
  headsPoller.update();
}

// Room heads from each periodic or reconnect sync:heads answer (B1).
export function onRoomHeads(listener: (rooms: RoomHead[]) => void): () => void {
  return headsPoller.subscribe(listener);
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
