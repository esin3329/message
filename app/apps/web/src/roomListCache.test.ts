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

  const preview = (id: string, name: string, at: string) => ({
    text: "안녕",
    sender: { id, username: name },
    createdAt: at,
  });
  const activityOf = (roomId: string, at: string, sender = "u2") => ({
    roomId,
    lastMessageAt: at,
    lastMessage: preview(sender, sender === "u1" ? "alice" : "bob", at),
  });
  const mineIds = (): string[] => idsOf(client, ["rooms", "mine"]);
  const mineFirst = (): RoomListItem =>
    client.getQueryData<RoomPages>(["rooms", "mine"])!.pages[0]!.rooms[0]!;

  it("moves a member room to its place with the preview and one more unread", () => {
    const at = "2026-01-03T00:00:00.000Z";
    expect(applyRoomActivity(client, activityOf("b", at), "u1")).toBeNull();
    expect(mineIds()).toEqual(["b", "a"]);
    expect(mineFirst()).toMatchObject({
      unreadCount: 4,
      lastMessage: preview("u2", "bob", at),
    });
  });

  it("does not count my own message or a resent one as unread", () => {
    const at = "2026-01-03T00:00:00.000Z";
    applyRoomActivity(client, activityOf("b", at, "u1"), "u1");
    expect(mineFirst().unreadCount).toBe(3);
    // The same activity announced again (idempotent resend) changes nothing, and nothing needs
    // a refetch.
    expect(
      applyRoomActivity(client, activityOf("b", at, "u2"), "u1"),
    ).toBeNull();
    expect(mineFirst().unreadCount).toBe(3);
  });

  it("moves a public room without exposing a preview or a sender", () => {
    applyRoomActivity(
      client,
      {
        roomId: "y",
        lastMessageAt: "2026-01-03T00:00:00.000Z",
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
          lastMessage: null,
        },
        "u1",
      ),
    ).toBe("discover");
  });

  it("keeps the server order when activity arrives out of order", () => {
    // Rooms a (01-02) and b (01-02) start tied; the server puts the larger id first.
    client.setQueryData(
      ["rooms", "mine"],
      pages(
        room("c", {
          isMember: true,
          lastMessageAt: "2026-01-09T00:00:00.000Z",
        }),
        room("b", { isMember: true }),
        room("a", { isMember: true }),
      ),
    );
    // Room a got activity at 01-05 and b at 01-04, but b's event arrives first.
    applyRoomActivity(
      client,
      activityOf("b", "2026-01-04T00:00:00.000Z"),
      "u1",
    );
    expect(mineIds()).toEqual(["c", "b", "a"]);
    applyRoomActivity(
      client,
      activityOf("a", "2026-01-05T00:00:00.000Z"),
      "u1",
    );
    expect(mineIds()).toEqual(["c", "a", "b"]);
    // A late event older than what the list shows is not applied; the caller refetches.
    expect(
      applyRoomActivity(
        client,
        activityOf("a", "2026-01-03T00:00:00.000Z"),
        "u1",
      ),
    ).toBe("mine");
    expect(mineIds()).toEqual(["c", "a", "b"]);
  });

  it("breaks activity ties by id, like the server", () => {
    client.setQueryData(
      ["rooms", "mine"],
      pages(
        room("z", {
          isMember: true,
          lastMessageAt: "2026-01-05T00:00:00.000Z",
        }),
        room("a", { isMember: true }),
        room("m", {
          isMember: true,
          lastMessageAt: "2026-01-01T00:00:00.000Z",
        }),
      ),
    );
    applyRoomActivity(
      client,
      activityOf("m", "2026-01-05T00:00:00.000Z"),
      "u1",
    );
    expect(mineIds()).toEqual(["z", "m", "a"]);
  });

  it("renames, deletes and recounts in every list", () => {
    expect(applyRoomRenamed(client, { roomId: "x", name: "새 이름" })).toBe(
      false,
    );
    applyMemberCount(client, { roomId: "a", memberCount: 9 });
    applyRoomDeleted(client, "b");
    expect(mineIds()).toEqual(["a"]);
    const discover = client.getQueryData<RoomPages>(["rooms", "discover", ""])!;
    expect(discover.pages[0]!.rooms[0]!.name).toBe("새 이름");
    expect(mineFirst().memberCount).toBe(9);
  });

  it("asks for a refetch of searched lists on a rename, since the match may change", () => {
    client.setQueryData(
      ["rooms", "discover", "잡담"],
      pages(room("x", { isMember: false, role: null })),
    );
    expect(applyRoomRenamed(client, { roomId: "x", name: "새 이름" })).toBe(
      true,
    );
  });
});
