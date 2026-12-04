import type { Server } from "socket.io";
import type { ServerToClientEvents } from "./events.js";

// E1: sockets whose setup has not finished (`pending`) or whose family revocation was decided
// (`revoked`) sit in these rooms and are excluded from every broadcast.
export const pendingRoom = "pending";
export const revokedRoom = "revoked";
export const conversationRoom = (roomId: string): string =>
  `conversation:${roomId}`;

// F3: the room list shows public metadata to every signed-in user, so list notices (created,
// renamed, deleted, activity time, member count) go to every validated socket, not only to the
// room's members. Callers must keep message text and member identities out of these payloads or
// send them through the members-only conversation room instead.
export function emitPublic<Event extends keyof ServerToClientEvents>(
  io: Server,
  event: Event,
  payload: Parameters<ServerToClientEvents[Event]>[0],
  except: string[] = [],
): void {
  io.except([pendingRoom, revokedRoom, ...except]).emit(event, payload);
}
