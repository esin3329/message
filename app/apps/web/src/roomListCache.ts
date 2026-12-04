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

// Patches the name everywhere. A search (`q`) list also depends on the name for *which* rooms it
// holds, so a cached search list cannot be fixed in place: this returns true when one exists and
// the caller refetches the discover lists.
export function applyRoomRenamed(
  queryClient: QueryClient,
  { roomId, name }: RoomUpdated,
): boolean {
  patchAll(queryClient, (room) =>
    room.id === roomId && room.name !== name ? { ...room, name } : room,
  );
  return queryClient
    .getQueriesData<RoomPages>({ queryKey: ["rooms", "discover"] })
    .some(([key, data]) => data && typeof key[2] === "string" && key[2] !== "");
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

// The server sorts lists by activity: `lastMessageAt ?? createdAt` descending, then id descending.
const activityTime = (room: RoomListItem): number =>
  Date.parse(room.lastMessageAt ?? room.createdAt);
const sortsBefore = (a: RoomListItem, b: RoomListItem): boolean =>
  activityTime(a) > activityTime(b) ||
  (activityTime(a) === activityTime(b) && a.id > b.id);

// Applies newer activity to a room and puts it where the server's order would: events can arrive
// late or out of order, so the room goes in front of the first room it sorts before, not blindly
// to the top. Activity that is not newer than what the list shows changes nothing (a resent
// message is announced again with its original time); `stale` reports that case so the caller can
// refetch when the event was older but different from what was counted.
function reposition(
  data: RoomPages | undefined,
  activity: RoomActivity,
  selfId: string | undefined,
  outcome: { stale: boolean },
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
  const time = Date.parse(activity.lastMessageAt);
  if (current.lastMessageAt && time <= Date.parse(current.lastMessageAt)) {
    outcome.stale = time < Date.parse(current.lastMessageAt);
    return data;
  }
  const member = current.isMember;
  const senderId = activity.lastMessage?.sender.id;
  const updated: RoomListItem = {
    ...current,
    lastMessageAt: activity.lastMessageAt,
    lastMessage:
      member && activity.lastMessage
        ? activity.lastMessage
        : current.lastMessage,
    unreadCount:
      member && senderId !== undefined && senderId !== selfId
        ? Math.min(99, current.unreadCount + 1)
        : current.unreadCount,
  };
  let placed = false;
  const placedPages = pages.map((page) => {
    if (placed) return page;
    const index = page.rooms.findIndex((room) => sortsBefore(updated, room));
    if (index < 0) return page;
    placed = true;
    return {
      ...page,
      rooms: [
        ...page.rooms.slice(0, index),
        updated,
        ...page.rooms.slice(index),
      ],
    };
  });
  if (!placed) {
    // Older than every loaded room: it keeps the end of the loaded part.
    const last = placedPages.at(-1);
    if (!last) return data;
    placedPages[placedPages.length - 1] = {
      ...last,
      rooms: [...last.rooms, updated],
    };
  }
  return { ...data, pages: placedPages };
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

// Moves the active room to its place in the list it is in. Returns the scope whose list needs a
// refetch: the room is not among the loaded pages, or the event was older than what the list
// shows and was not applied.
export function applyRoomActivity(
  queryClient: QueryClient,
  activity: RoomActivity,
  selfId: string | undefined,
): Scope | null {
  // `lastMessage` is present only when the event came through the room's membership.
  const scope: Scope = activity.lastMessage ? "mine" : "discover";
  const outcome = { stale: false };
  queryClient.setQueriesData<RoomPages>(
    { queryKey: ["rooms", scope] },
    (data) => reposition(data, activity, selfId, outcome),
  );
  return outcome.stale || !isLoaded(queryClient, scope, activity.roomId)
    ? scope
    : null;
}
