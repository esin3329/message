import type { Server } from "socket.io";
import type { Broadcaster } from "../lib/realtime.js";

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

// Room names a socket joins after setup. REST handlers reach a user's or a family's sockets
// through them (see `Broadcaster` in lib/realtime.ts).
export const userRoom = (userId: string): string => `user:${userId}`;
export const sessionRoom = (familyId: string): string => `session:${familyId}`;

// H1: the Socket.IO implementation of `Broadcaster`. Room operations and emits run synchronously
// on the in-memory adapter; see the contract on the interface before swapping the adapter.
export function createSocketBroadcaster(io: Server): Broadcaster {
  return {
    excludeFamily: (familyId) => {
      io.in(sessionRoom(familyId)).socketsJoin(revokedRoom);
    },
    restoreFamily: (familyId) => {
      io.in(sessionRoom(familyId)).socketsLeave(revokedRoom);
    },
    disconnectFamily: (familyId) => {
      io.in(sessionRoom(familyId)).disconnectSockets(true);
    },
    joinConversation: (userId, roomId) => {
      io.in(userRoom(userId)).socketsJoin(conversationRoom(roomId));
    },
    leaveConversation: (userId, roomId) => {
      io.in(userRoom(userId)).socketsLeave(conversationRoom(roomId));
    },
    dropConversation: (roomId) => {
      io.in(conversationRoom(roomId)).socketsLeave(conversationRoom(roomId));
    },
    // F3: the room list shows public metadata to every signed-in user, so list notices
    // (created, renamed, deleted, the time of the latest activity, the head count) go to every
    // eligible socket, not only to the room's members. `except` adds rooms to skip, typically
    // the conversation room of members who got a richer copy.
    emitPublic: (event, payload, except = []) => {
      io.except([...excludedRooms(io), ...except]).emit(event, payload);
    },
    emitToConversation: (roomId, event, payload) => {
      io.to(conversationRoom(roomId))
        .except(excludedRooms(io))
        .emit(event, payload);
    },
  };
}
