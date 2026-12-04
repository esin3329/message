import { useSyncExternalStore } from "react";

// F2: what the user should believe about the connection to the server.
//   connecting   - the first handshake of this socket is under way
//   connected    - the socket is connected
//   reconnecting - the socket was lost (or its handshake failed) and is trying again
//   offline      - the browser reports no network and the socket is not connected
export type ConnectionState =
  "connecting" | "connected" | "reconnecting" | "offline";

// What the socket itself says. `none` means no socket exists (before sign-in, after sign-out).
type SocketPhase = "none" | "connecting" | "connected" | "reconnecting";

let phase: SocketPhase = "none";
let online = typeof navigator === "undefined" ? true : navigator.onLine;
const subscribers = new Set<() => void>();

// `navigator.onLine === true` does not prove the server is reachable, so the socket decides: only a
// connected socket is "connected". The browser's offline signal only refines a lost connection
// into "offline" (the network is gone) instead of "reconnecting" (the server is not answering).
function derive(): ConnectionState {
  if (phase === "connected") return "connected";
  if (!online) return "offline";
  return phase === "reconnecting" ? "reconnecting" : "connecting";
}

let snapshot: ConnectionState = derive();

function update(): void {
  const next = derive();
  if (next === snapshot) return;
  snapshot = next;
  for (const subscriber of subscribers) subscriber();
}

export function setSocketPhase(next: SocketPhase): void {
  phase = next;
  update();
}

export function getConnectionState(): ConnectionState {
  return snapshot;
}

export function subscribeConnectionState(listener: () => void): () => void {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

export function useConnectionState(): ConnectionState {
  return useSyncExternalStore(
    subscribeConnectionState,
    getConnectionState,
    getConnectionState,
  );
}

if (typeof window !== "undefined") {
  const sync = (): void => {
    online = navigator.onLine;
    update();
  };
  window.addEventListener("online", sync);
  window.addEventListener("offline", sync);
}
