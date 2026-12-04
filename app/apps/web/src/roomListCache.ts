import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import type {
  MemberChanged,
  RoomActivity,
  RoomUpdated,
} from "@repo/api/socket-types";
import type { RoomListItem, RoomPage } from "./types";

// F3: keeps the cached room lists ("mine" and "discover" pages) in step with socket notices
// without refetching on every event. Anything the cache cannot place (a room outside the loaded
// pages) is left to a debounced invalidation by the caller.
export type RoomPages = InfiniteData<RoomPage, string | undefined>;
type Scope = "mine" | "discover";

function mapRooms(
  data: RoomPages | undefined,
  update: (room: RoomListItem) => RoomListItem | null,
): RoomPages | undefined {
  if (!data) return data;
  let changed = false;
  const pages = data.pages.map((page) => {
    const rooms: RoomListItem[] = [];
    for (const room of page.rooms) {
      const next = update(room);
      if (next !== room) changed = true;
      if (next) rooms.push(next);
    }
    return rooms.length === page.rooms.length &&
      rooms.every((room, i) => room === page.rooms[i])
      ? page
      : { ...page, rooms };
  });
  return changed ? { ...data, pages } : data;
}

function patchAll(
  queryClient: QueryClient,
  update: (room: RoomListItem) => RoomListItem | null,
): void {
  queryClient.setQueriesData<RoomPages>({ queryKey: ["rooms"] }, (data) =>
    mapRooms(data, update),
  );
}

export function applyRoomRenamed(
  queryClient: QueryClient,
  { roomId, name }: RoomUpdated,
): void {
  patchAll(queryClient, (room) =>
    room.id === roomId && room.name !== name ? { ...room, name } : room,
  );
}

export function applyRoomDeleted(
  queryClient: QueryClient,
  roomId: string,
): void {
  patchAll(queryClient, (room) => (room.id === roomId ? null : room));
}

// Members get who changed; everybody else only the new head count (no `userId`).
export function applyMemberCount(
  queryClient: QueryClient,
  { roomId, memberCount }: MemberChanged,
): void {
  patchAll(queryClient, (room) =>
    room.id === roomId && room.memberCount !== memberCount
      ? { ...room, memberCount }
      : room,
  );
}

function moveToTop(
  data: RoomPages | undefined,
  activity: RoomActivity,
  selfId: string | undefined,
): RoomPages | undefined {
  if (!data) return data;
  let found: RoomListItem | undefined;
  const pages = data.pages.map((page) => {
    const rooms = page.rooms.filter((room) => {
      if (room.id !== activity.roomId) return true;
      found = room;
      return false;
    });
    return rooms.length === page.rooms.length ? page : { ...page, rooms };
  });
  if (!found) return data;
  const current: RoomListItem = found;
  // A resent message is announced again with its original time; only newer activity moves a room
  // and counts as unread.
  const newer =
    !current.lastMessageAt ||
    Date.parse(activity.lastMessageAt) > Date.parse(current.lastMessageAt);
  if (!newer) return data;
  const member = current.isMember;
  const updated: RoomListItem = {
    ...current,
    lastMessageAt: activity.lastMessageAt,
    lastMessage:
      member && activity.lastMessage
        ? activity.lastMessage
        : current.lastMessage,
    unreadCount:
      member && activity.senderId !== selfId
        ? Math.min(99, current.unreadCount + 1)
        : current.unreadCount,
  };
  const [first, ...rest] = pages;
  if (!first) return data;
  return {
    ...data,
    pages: [{ ...first, rooms: [updated, ...first.rooms] }, ...rest],
  };
}

function isLoaded(
  queryClient: QueryClient,
  scope: Scope,
  roomId: string,
): boolean {
  return queryClient
    .getQueriesData<RoomPages>({
      queryKey: ["rooms", scope],
    })
    .some(([, data]) =>
      data?.pages.some((page) => page.rooms.some((room) => room.id === roomId)),
    );
}

// Moves the active room to the top of the list it is in (lists sort by activity). Returns the
// scope whose list cannot place the room because it is not among the loaded pages; the caller
// refetches that scope.
export function applyRoomActivity(
  queryClient: QueryClient,
  activity: RoomActivity,
  selfId: string | undefined,
): Scope | null {
  // `lastMessage` is present only when the event came through the room's membership.
  const scope: Scope = activity.lastMessage ? "mine" : "discover";
  queryClient.setQueriesData<RoomPages>(
    { queryKey: ["rooms", scope] },
    (data) => moveToTop(data, activity, selfId),
  );
  return isLoaded(queryClient, scope, activity.roomId) ? null : scope;
}
