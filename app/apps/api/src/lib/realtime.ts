import type { Server } from "socket.io";
import { createSocketBroadcaster } from "../ws/broadcast.js";
import type { ServerToClientEvents } from "../ws/events.js";

// H1: the one door REST handlers and the session code use to reach connected sockets. The default
// (and only) implementation is Socket.IO with its in-memory adapter, see ws/broadcast.ts.
//
// Contract every implementation must keep:
//   - SYNCHRONOUS. Every method has applied its room operation, or handed the emit to the
//     transport, when it returns. E1's guarantee — a revocation decided before an emit is
//     honoured by that emit — is built from `excludeFamily` followed by an emit in the same
//     synchronous section. With an external adapter (`@socket.io/redis-adapter`) room operations
//     on sockets that live on another instance travel as messages and are not in effect when the
//     call returns, so that guarantee no longer holds; that move needs the H1 redesign (check at
//     send time, or a transactional outbox), not just a new class.
//   - Single process. The other sockets of the same user or room on a second instance are not
//     reached.
//   - Best effort when no realtime server is attached (tests, tooling): every method is a no-op.
export interface Broadcaster {
  // E1: every socket of the session family stops receiving broadcasts (joins `revoked`).
  excludeFamily(familyId: string): void;
  // Undoes `excludeFamily` when the revocation turned out not to have been recorded.
  restoreFamily(familyId: string): void;
  // Closes every socket of the session family.
  disconnectFamily(familyId: string): void;
  // Puts every live socket of the user into / takes it out of a conversation room.
  joinConversation(userId: string, roomId: string): void;
  leaveConversation(userId: string, roomId: string): void;
  // Takes every socket out of the conversation room (the room was deleted).
  dropConversation(roomId: string): void;
  // F3: a notice every eligible socket may see. Callers keep message text and member identities
  // out of the payload or use `emitToConversation`. `except` adds rooms to skip.
  emitPublic<Event extends keyof ServerToClientEvents>(
    event: Event,
    payload: Parameters<ServerToClientEvents[Event]>[0],
    except?: string[],
  ): void;
  // Members of one room, minus the sockets still in setup, revoked, or expired.
  emitToConversation<Event extends keyof ServerToClientEvents>(
    roomId: string,
    event: Event,
    payload: Parameters<ServerToClientEvents[Event]>[0],
  ): void;
}

const noopBroadcaster: Broadcaster = {
  excludeFamily: () => {},
  restoreFamily: () => {},
  disconnectFamily: () => {},
  joinConversation: () => {},
  leaveConversation: () => {},
  dropConversation: () => {},
  emitPublic: () => {},
  emitToConversation: () => {},
};

let current: Broadcaster = noopBroadcaster;

// Attaches the Socket.IO server as the process's broadcaster; `undefined` detaches it.
export function setRealtimeServer(server: Server | undefined): void {
  current = server ? createSocketBroadcaster(server) : noopBroadcaster;
}

export function getBroadcaster(): Broadcaster {
  return current;
}
