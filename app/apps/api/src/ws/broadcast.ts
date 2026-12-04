import type { Server } from "socket.io";
import type { ServerToClientEvents } from "./events.js";

// E1: sockets whose setup has not finished (`pending`) or whose family revocation was decided
// (`revoked`) sit in these rooms and are excluded from every broadcast.
export const pendingRoom = "pending";
export const revokedRoom = "revoked";
export const conversationRoom = (roomId: string): string =>
  `conversation:${roomId}`;

// The started expiry buckets (`exp:<bucket>`) depend on state of the socket server (which buckets
// are active, which clock it reads), so the server registers how to list them.
const expiredRoomLists = new WeakMap<object, () => string[]>();
export function registerExpiredRooms(
  io: object,
  expiredRooms: () => string[],
): void {
  expiredRoomLists.set(io, expiredRooms);
}

// The exclusion set every room, list, and member notice shares with `message:new`: sockets that
// are still in setup, whose revocation was decided, or whose access token already expired. It is
// computed in the same synchronous step as the emit that uses it (in-memory adapter only, see
// api-spec.md "제외 방").
export function excludedRooms(io: object): string[] {
  return [pendingRoom, revokedRoom, ...(expiredRoomLists.get(io)?.() ?? [])];
}

// F3: the room list shows public metadata to every signed-in user, so list notices (created,
// renamed, deleted, the time of the latest activity, the head count) go to every eligible
// socket, not only to the room's members. Callers must keep message text and member identities
// out of these payloads or send them through `emitToConversation` instead. `except` adds rooms
// to skip, typically the conversation room of members who got a richer copy.
export function emitPublic<Event extends keyof ServerToClientEvents>(
  io: Server,
  event: Event,
  payload: Parameters<ServerToClientEvents[Event]>[0],
  except: string[] = [],
): void {
  io.except([...excludedRooms(io), ...except]).emit(event, payload);
}

// Members of one room, minus the same excluded sockets.
export function emitToConversation<Event extends keyof ServerToClientEvents>(
  io: Server,
  roomId: string,
  event: Event,
  payload: Parameters<ServerToClientEvents[Event]>[0],
): void {
  io.to(conversationRoom(roomId))
    .except(excludedRooms(io))
    .emit(event, payload);
}
