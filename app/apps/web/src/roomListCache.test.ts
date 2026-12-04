import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it } from "vitest";
import {
  applyMemberCount,
  applyRoomActivity,
  applyRoomDeleted,
  applyRoomRenamed,
  type RoomPages,
} from "./roomListCache";
import type { RoomListItem } from "./types";

function room(id: string, extra: Partial<RoomListItem> = {}): RoomListItem {
  return {
    id,
    name: `방 ${id}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    memberCount: 2,
    isMember: true,
    role: "member",
    createdBy: null,
    lastMessageAt: "2026-01-02T00:00:00.000Z",
    unreadCount: 0,
    lastReadMessageId: null,
    lastReadSeq: null,
    lastMessage: null,
    ...extra,
  };
}

const pages = (...rooms: RoomListItem[]): RoomPages => ({
  pages: [{ rooms, nextCursor: null }],
  pageParams: [undefined],
});

const idsOf = (client: QueryClient, key: readonly unknown[]): string[] =>
  client
    .getQueryData<RoomPages>(key)!
    .pages.flatMap((page) => page.rooms.map((item) => item.id));

describe("room list cache (F3)", () => {
  let client: QueryClient;
  beforeEach(() => {
    client = new QueryClient();
    client.setQueryData(
      ["rooms", "mine"],
      pages(room("a"), room("b", { unreadCount: 3 })),
    );
    client.setQueryData(
      ["rooms", "discover", ""],
      pages(
        room("x", { isMember: false, role: null }),
        room("y", { isMember: false, role: null }),
      ),
    );
  });

  it("moves a member room to the top with its preview and one more unread", () => {
    const preview = {
      text: "안녕",
      sender: { id: "u2", username: "bob" },
      createdAt: "2026-01-03T00:00:00.000Z",
    };
    const unplaced = applyRoomActivity(
      client,
      {
        roomId: "b",
        lastMessageAt: "2026-01-03T00:00:00.000Z",
        senderId: "u2",
        lastMessage: preview,
      },
      "u1",
    );
    expect(unplaced).toBeNull();
    expect(idsOf(client, ["rooms", "mine"])).toEqual(["b", "a"]);
    const moved = client.getQueryData<RoomPages>(["rooms", "mine"])!.pages[0]!
      .rooms[0]!;
    expect(moved).toMatchObject({ unreadCount: 4, lastMessage: preview });
  });

  it("does not count my own message or a resent one as unread", () => {
    const base = {
      roomId: "b",
      lastMessageAt: "2026-01-03T00:00:00.000Z",
      lastMessage: {
        text: "내 메시지",
        sender: { id: "u1", username: "alice" },
        createdAt: "2026-01-03T00:00:00.000Z",
      },
    };
    applyRoomActivity(client, { ...base, senderId: "u1" }, "u1");
    const mine = () =>
      client.getQueryData<RoomPages>(["rooms", "mine"])!.pages[0]!.rooms[0]!;
    expect(mine().unreadCount).toBe(3);
    // The same activity announced again (idempotent resend) changes nothing.
    applyRoomActivity(client, { ...base, senderId: "u2" }, "u1");
    expect(mine().unreadCount).toBe(3);
  });

  it("moves a public room without exposing a preview", () => {
    applyRoomActivity(
      client,
      {
        roomId: "y",
        lastMessageAt: "2026-01-03T00:00:00.000Z",
        senderId: "u2",
        lastMessage: null,
      },
      "u1",
    );
    expect(idsOf(client, ["rooms", "discover", ""])).toEqual(["y", "x"]);
    expect(
      client.getQueryData<RoomPages>(["rooms", "discover", ""])!.pages[0]!
        .rooms[0]!.lastMessage,
    ).toBeNull();
  });

  it("reports the list that cannot place a room outside the loaded pages", () => {
    expect(
      applyRoomActivity(
        client,
        {
          roomId: "far",
          lastMessageAt: "2026-01-03T00:00:00.000Z",
          senderId: "u2",
          lastMessage: null,
        },
        "u1",
      ),
    ).toBe("discover");
  });

  it("renames, deletes and recounts in every list", () => {
    applyRoomRenamed(client, { roomId: "x", name: "새 이름" });
    applyMemberCount(client, { roomId: "a", memberCount: 9 });
    applyRoomDeleted(client, "b");
    expect(idsOf(client, ["rooms", "mine"])).toEqual(["a"]);
    const discover = client.getQueryData<RoomPages>(["rooms", "discover", ""])!;
    expect(discover.pages[0]!.rooms[0]!.name).toBe("새 이름");
    expect(
      client.getQueryData<RoomPages>(["rooms", "mine"])!.pages[0]!.rooms[0]!
        .memberCount,
    ).toBe(9);
  });
});
