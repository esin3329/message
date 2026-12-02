import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "./lib/db.js";
import { roomCreateLimiter } from "./lib/rateLimit.js";
import app from "./app.js";
import { saveMessage } from "./services/room.service.js";
import {
  allowAllSends,
  cleanupTestData,
  connectReady,
  collectLive,
  requestHeads,
  createRoom,
  expectMessage,
  joinRoom,
  registerUser,
  sendMessage,
  startRealtime,
  type TestRealtime,
  type TestSocket,
  type TestUser,
} from "./testing/harness.js";

// C1-C4: the room detail, the paginated/sorted list, ownership and leaving/renaming/deleting,
// and the read position with unread counts and previews.

type DetailBody = {
  id: string;
  name: string;
  createdAt: string;
  memberCount: number;
  isMember: boolean;
  role: "owner" | "member" | null;
  createdBy: { id: string; username: string } | null;
  lastMessageAt: string | null;
  unreadCount: number;
  lastReadMessageId: string | null;
  lastReadSeq: number | null;
};
type ListItem = DetailBody & {
  lastMessage: {
    text: string;
    sender: { id: string; username: string };
    createdAt: string;
  } | null;
};
type ListBody = { rooms: ListItem[]; nextCursor: string | null };

async function get(
  path: string,
  user: TestUser,
): Promise<{ status: number; body: unknown }> {
  const response = await app.request(path, {
    headers: { Authorization: `Bearer ${user.accessToken}` },
  });
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
}

async function request(
  method: string,
  path: string,
  user: TestUser,
  json?: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await app.request(path, {
    method,
    headers: {
      ...(json === undefined ? {} : { "Content-Type": "application/json" }),
      Authorization: `Bearer ${user.accessToken}`,
    },
    ...(json === undefined ? {} : { body: JSON.stringify(json) }),
  });
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
}

describe("room detail, list, ownership, and read position (C1-C4)", () => {
  let alice: TestUser;
  let bob: TestUser;
  let outsider: TestUser;
  let realtime: TestRealtime;
  let aliceSocket: TestSocket;

  beforeAll(async () => {
    allowAllSends();
    // This file creates more rooms than the D1 hourly budget; the limiter has its own tests.
    vi.spyOn(roomCreateLimiter, "hit").mockReturnValue({ allowed: true });
    realtime = await startRealtime();
    alice = await registerUser("alice");
    bob = await registerUser("bob");
    outsider = await registerUser("outsider");
    aliceSocket = await connectReady(realtime.url, alice);
  });
  afterAll(async () => {
    aliceSocket.disconnect();
    vi.restoreAllMocks();
    await realtime.close();
    await cleanupTestData();
    await prisma.$disconnect();
  });

  it("answers the room detail for a member, a stranger, and nobody for a missing room (C1)", async () => {
    const roomId = await createRoom(alice);
    const mine = await get(`/api/rooms/${roomId}`, alice);
    expect(mine.status).toBe(200);
    expect(mine.body).toMatchObject({
      id: roomId,
      memberCount: 1,
      isMember: true,
      role: "owner",
      lastReadMessageId: null,
      lastReadSeq: null,
      unreadCount: 0,
      createdBy: alice.user,
    });
    const stranger = await get(`/api/rooms/${roomId}`, outsider);
    expect(stranger.body).toMatchObject({
      id: roomId,
      memberCount: 1,
      isMember: false,
      role: null,
      unreadCount: 0,
      lastReadMessageId: null,
      lastReadSeq: null,
    });
    expect((await get("/api/rooms/missing-room", alice)).status).toBe(404);
    expect((await get("/api/rooms/missing-room", alice)).body).toMatchObject({
      error: { code: "ROOM_NOT_FOUND" },
    });
  });

  it("paginates, sorts, searches, and separates the caller's own rooms (C2)", async () => {
    const silent = await createRoom(alice);
    const chatty = await createRoom(alice);
    const searchBaitRoom = await request("POST", "/api/rooms", alice, {
      name: "낚시바이트 방",
    });
    const searchBait = (searchBaitRoom.body as { id: string }).id;
    const foreign = await createRoom(bob);
    // Distinct activity times, with everything older from earlier tests pushed far down.
    const at = (offset: number): Date => new Date(Date.now() + offset);
    await prisma.room.updateMany({
      where: { deletedAt: null },
      data: { lastMessageAt: at(-100_000) },
    });
    await prisma.room.update({
      where: { id: silent },
      data: { lastMessageAt: at(-3000) },
    });
    await prisma.room.update({
      where: { id: chatty },
      data: { lastMessageAt: at(-2000) },
    });
    await prisma.room.update({
      where: { id: searchBait },
      data: { lastMessageAt: at(-1000) },
    });
    await prisma.room.update({
      where: { id: foreign },
      data: { lastMessageAt: at(0) },
    });

    const first = await get("/api/rooms?sort=active&limit=3", alice);
    expect(first.status).toBe(200);
    const firstPage = first.body as ListBody;
    expect(firstPage.rooms.map((room) => room.id)).toEqual([
      foreign,
      searchBait,
      chatty,
    ]);
    expect(firstPage.nextCursor).toBeTruthy();
    const second = await get(
      `/api/rooms?sort=active&limit=3&cursor=${encodeURIComponent(firstPage.nextCursor!)}`,
      alice,
    );
    const secondPage = second.body as ListBody;
    expect(secondPage.rooms.map(({ id }) => id)).toContain(silent);
    expect(
      secondPage.rooms.some(({ id }) =>
        firstPage.rooms.some((room) => room.id === id),
      ),
    ).toBe(false);

    // The newest-first sort is still available for "new" rooms.
    const newest = await get("/api/rooms?sort=new&limit=2", alice);
    expect((newest.body as ListBody).rooms).toHaveLength(2);

    const found = await get(
      `/api/rooms?q=${encodeURIComponent("바이트")}`,
      alice,
    );
    expect((found.body as ListBody).rooms.map((room) => room.id)).toEqual([
      searchBait,
    ]);

    const mine = await get("/api/rooms?scope=mine&sort=active", alice);
    const minePage = mine.body as ListBody;
    expect(minePage.rooms.slice(0, 3).map((room) => room.id)).toEqual([
      searchBait,
      chatty,
      silent,
    ]);
    // The caller's own rooms carry the read state (C4 fields, filled below in detail).
    for (const room of minePage.rooms) {
      expect(room.unreadCount).toBe(0);
      expect(room.lastMessage).toBeNull();
    }
    const discover = await get("/api/rooms?scope=discover", alice);
    expect((discover.body as ListBody).rooms.map(({ id }) => id)).toContain(
      foreign,
    );
    expect(
      (discover.body as ListBody).rooms.every(({ isMember }) => !isMember),
    ).toBe(true);
    for (const cursor of ["not-a-cursor", "", "a".repeat(513)]) {
      expect(await get(`/api/rooms?cursor=${cursor}`, alice)).toMatchObject({
        status: 400,
        body: { error: { code: "INVALID_CURSOR" } },
      });
    }
    expect(
      (await get(`/api/rooms?sort=new&cursor=${firstPage.nextCursor}`, alice))
        .status,
    ).toBe(400);
    for (const query of [
      "scope=unknown",
      "sort=unknown",
      "limit=0",
      "limit=101",
      "q=%20",
      `q=${"a".repeat(81)}`,
    ])
      expect((await get(`/api/rooms?${query}`, alice)).status).toBe(400);
  });

  it("keeps both keysets exact across equal timestamps and searches literal LIKE characters (C2)", async () => {
    const names = [
      "Keyset RoOm%_",
      "Keyset RoOm%_",
      "Keyset RoOm%_",
      "Keyset RoOm%X",
      "Keyset RoOmX_",
    ];
    const ids: string[] = [];
    for (const name of names) {
      const created = await request("POST", "/api/rooms", alice, { name });
      expect(created.status).toBe(201);
      ids.push((created.body as { id: string }).id);
    }
    const timestamp = new Date("2026-01-03T09:00:00.000Z");
    await prisma.room.updateMany({
      where: { id: { in: ids } },
      data: { createdAt: timestamp, lastMessageAt: timestamp },
    });
    const search = encodeURIComponent("  rOoM%_  ");
    for (const sort of ["active", "new"]) {
      const path = `/api/rooms?scope=mine&sort=${sort}&limit=1&q=${search}`;
      const pages: string[] = [];
      let cursor: string | null = null;
      for (let index = 0; index < 3; index += 1) {
        const response = await get(
          cursor ? `${path}&cursor=${cursor}` : path,
          alice,
        );
        expect(response.status).toBe(200);
        const page = response.body as ListBody;
        expect(page.rooms).toHaveLength(1);
        pages.push(page.rooms[0]!.id);
        cursor = page.nextCursor;
        expect(Boolean(cursor)).toBe(index < 2);
      }
      expect(pages).toEqual(ids.slice(0, 3).sort().reverse());
    }
  });

  it("advances the room activity when a message is stored (C2)", async () => {
    const roomId = await createRoom(alice);
    // A room created after it starts on top; the message must move this room back above it.
    const newer = await createRoom(alice);
    await prisma.room.update({
      where: { id: roomId },
      data: { lastMessageAt: new Date("2026-01-01T00:00:00.000Z") },
    });
    const before = (await get(`/api/rooms?scope=mine&sort=active`, alice))
      .body as ListBody;
    expect(before.rooms.findIndex(({ id }) => id === newer)).toBeLessThan(
      before.rooms.findIndex(({ id }) => id === roomId),
    );
    expectMessage(
      await sendMessage(aliceSocket, { roomId, text: "activity!" }),
    );
    const after = (await get(`/api/rooms?scope=mine&sort=active`, alice))
      .body as ListBody;
    const index = after.rooms.findIndex(({ id }) => id === roomId);
    expect(index).toBeLessThan(after.rooms.findIndex(({ id }) => id === newer));
    expect(after.rooms[index]!.lastMessage).toMatchObject({
      text: "activity!",
      sender: alice.user,
    });
  });

  it("keeps joins idempotent and counts members (C3)", async () => {
    const roomId = await createRoom(alice);
    const firstJoin = await request(
      "POST",
      `/api/rooms/${roomId}/members/me`,
      bob,
    );
    expect(firstJoin.status).toBe(201);
    expect(firstJoin.body).toMatchObject({
      roomId,
      joined: true,
      memberCount: 2,
    });
    const again = await request("POST", `/api/rooms/${roomId}/members/me`, bob);
    expect(again.status).toBe(201);
    expect(again.body).toMatchObject({ joined: false, memberCount: 2 });
    const detail = (await get(`/api/rooms/${roomId}`, bob)).body as DetailBody;
    expect(detail.memberCount).toBe(2);
    expect(detail.role).toBe("member");
  });

  it("lets a member leave, and transfers ownership from the oldest remaining member (C3)", async () => {
    const roomId = await createRoom(alice);
    await joinRoom(bob, roomId);
    const carol = await registerUser("carol");
    await joinRoom(carol, roomId);

    // A member leaves: the count drops and the history closes for them.
    const left = await request(
      "DELETE",
      `/api/rooms/${roomId}/members/me`,
      carol,
    );
    expect(left.status).toBe(204);
    expect((await get(`/api/rooms/${roomId}`, carol)).body).toMatchObject({
      memberCount: 2,
      isMember: false,
    });
    expect((await get(`/api/rooms/${roomId}/messages`, carol)).status).toBe(
      403,
    );

    await joinRoom(carol, roomId);
    // Equal join times are resolved by user id.
    await prisma.roomMember.updateMany({
      where: { roomId, userId: { in: [bob.user.id, carol.user.id] } },
      data: { joinedAt: new Date("2026-01-01T00:00:00Z") },
    });
    const [successor, other] =
      bob.user.id < carol.user.id ? [bob, carol] : [carol, bob];
    expect(
      (await request("DELETE", `/api/rooms/${roomId}/members/me`, alice))
        .status,
    ).toBe(204);
    expect((await get(`/api/rooms/${roomId}`, successor)).body).toMatchObject({
      role: "owner",
      memberCount: 2,
      createdBy: alice.user,
    });
    expect((await get(`/api/rooms/${roomId}`, other)).body).toMatchObject({
      role: "member",
    });
    const renamed = await request("PATCH", `/api/rooms/${roomId}`, successor, {
      name: " 바뀐 이름 ",
    });
    expect(renamed).toMatchObject({
      status: 200,
      body: {
        id: roomId,
        name: "바뀐 이름",
        role: "owner",
        createdBy: alice.user,
      },
    });
    expect(
      await request("PATCH", `/api/rooms/${roomId}`, alice, { name: "거부" }),
    ).toMatchObject({
      status: 403,
      body: { error: { code: "ROOM_OWNER_ONLY" } },
    });
    expect(
      (await request("DELETE", `/api/rooms/${roomId}/members/me`, other))
        .status,
    ).toBe(204);
    expect(
      (await request("DELETE", `/api/rooms/${roomId}/members/me`, successor))
        .status,
    ).toBe(204);
    expect(
      (await request("DELETE", `/api/rooms/${roomId}/members/me`, outsider))
        .status,
    ).toBe(204);
    const discover = (await get("/api/rooms?scope=discover", outsider))
      .body as ListBody;
    expect(discover.rooms.find(({ id }) => id === roomId)).toMatchObject({
      memberCount: 0,
      role: null,
    });
    await joinRoom(outsider, roomId);
    expect((await get(`/api/rooms/${roomId}`, outsider)).body).toMatchObject({
      role: "owner",
      memberCount: 1,
      createdBy: alice.user,
    });
  });

  it("soft-deletes a room on the owner's request and forgets it everywhere (C3)", async () => {
    const roomId = await createRoom(alice);
    await joinRoom(bob, roomId);
    const message = {
      roomId,
      text: "gone soon",
      clientId: randomUUID(),
    };
    expectMessage(await sendMessage(aliceSocket, message));

    expect(await request("DELETE", `/api/rooms/${roomId}`, bob)).toMatchObject({
      status: 403,
      body: { error: { code: "ROOM_OWNER_ONLY" } },
    });
    const deleted = await request("DELETE", `/api/rooms/${roomId}`, alice);
    expect(deleted.status).toBe(204);

    expect((await get(`/api/rooms/${roomId}`, alice)).status).toBe(404);
    expect((await get(`/api/rooms/${roomId}/messages`, bob)).status).toBe(404);
    const listed = (await get("/api/rooms?sort=active", alice))
      .body as ListBody;
    expect(listed.rooms.map((room) => room.id)).not.toContain(roomId);
    const mineListed = (await get("/api/rooms?scope=mine", bob))
      .body as ListBody;
    expect(mineListed.rooms.map((room) => room.id)).not.toContain(roomId);
    // Joining a deleted room is a 404, not a resurrection.
    expect(
      (await request("POST", `/api/rooms/${roomId}/members/me`, outsider))
        .status,
    ).toBe(404);
    for (const [method, suffix, body] of [
      ["GET", "/messages?afterSeq=0", undefined],
      ["DELETE", "/members/me", undefined],
      ["PUT", "/read", { messageId: "missing" }],
      ["PATCH", "", { name: "deleted" }],
      ["DELETE", "", undefined],
    ] as const) {
      expect(
        await request(method, `/api/rooms/${roomId}${suffix}`, bob, body),
      ).toMatchObject({
        status: 404,
        body: { error: { code: "ROOM_NOT_FOUND" } },
      });
    }
    expect(await requestHeads(aliceSocket)).toMatchObject({
      rooms: expect.not.arrayContaining([expect.objectContaining({ roomId })]),
    });
    expect(await sendMessage(aliceSocket, message)).toMatchObject({
      error: { code: "ROOM_NOT_FOUND" },
    });
    for (const clientId of [message.clientId, randomUUID()])
      await expect(
        saveMessage(
          { ...message, clientId, senderId: alice.user.id },
          async () => {},
        ),
      ).rejects.toMatchObject({ status: 404, code: "ROOM_NOT_FOUND" });
    const activeRoomId = await createRoom(alice);
    expect(
      await sendMessage(aliceSocket, { ...message, roomId: activeRoomId }),
    ).toMatchObject({
      error: { code: "CLIENT_ID_CONFLICT" },
    });
    expect(await prisma.roomMember.count({ where: { roomId } })).toBe(2);
    expect(await prisma.message.count({ where: { roomId } })).toBe(1);
  });

  it("moves the read position forward only, and counts what is left (C4)", async () => {
    const roomId = await createRoom(alice);
    await joinRoom(bob, roomId);
    const stored = [] as string[];
    for (const text of ["r1", "r2", "r3", "r4", "r5"]) {
      stored.push(
        expectMessage(await sendMessage(aliceSocket, { roomId, text })).id,
      );
    }
    const unreadBefore = (await get("/api/rooms?scope=mine", bob))
      .body as ListBody;
    const row = unreadBefore.rooms.find((room) => room.id === roomId);
    expect(row?.unreadCount).toBe(5);
    expect(row?.lastMessage).toMatchObject({ text: "r5" });

    const mark = await request("PUT", `/api/rooms/${roomId}/read`, bob, {
      messageId: stored[2],
    });
    expect(mark.status).toBe(200);
    expect(mark.body).toMatchObject({
      lastReadMessageId: stored[2],
      lastReadSeq: 3,
    });

    const stale = await request("PUT", `/api/rooms/${roomId}/read`, bob, {
      messageId: stored[0],
    });
    expect(stale.status).toBe(200);
    expect(stale.body).toMatchObject({
      lastReadMessageId: stored[2],
      lastReadSeq: 3,
    });

    const unreadAfter = (await get("/api/rooms?scope=mine", bob))
      .body as ListBody;
    expect(
      unreadAfter.rooms.find((room) => room.id === roomId)?.unreadCount,
    ).toBe(2);
    expect((await get(`/api/rooms/${roomId}`, bob)).body).toMatchObject({
      lastReadMessageId: stored[2],
      lastReadSeq: 3,
      unreadCount: 2,
    });

    // A message from another room is not a read position here.
    const other = await createRoom(alice);
    const foreignMessage = expectMessage(
      await sendMessage(aliceSocket, { roomId: other, text: "elsewhere" }),
    );
    const foreignMark = await request("PUT", `/api/rooms/${roomId}/read`, bob, {
      messageId: foreignMessage.id,
    });
    expect(foreignMark.status).toBe(400);
    // A stranger cannot mark anything.
    expect(
      (
        await request("PUT", `/api/rooms/${roomId}/read`, outsider, {
          messageId: stored[0],
        })
      ).status,
    ).toBe(403);
  });

  it("caps unread counts, excludes own messages and keeps previews private (C4)", async () => {
    const roomId = await createRoom(alice);
    await joinRoom(bob, roomId);
    const text = "한".repeat(79) + "😀" + "뒤";
    const messages = Array.from({ length: 102 }, (_, index) => ({
      id: `${roomId}-${index}`,
      roomId,
      seq: index + 1,
      senderId: index < 100 ? alice.user.id : bob.user.id,
      text: index === 101 ? text : "history",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    }));
    await prisma.message.createMany({ data: messages });
    await prisma.room.update({
      where: { id: roomId },
      data: { lastSeq: messages.length },
    });
    expect((await get(`/api/rooms/${roomId}`, bob)).body).toMatchObject({
      unreadCount: 99,
    });
    const listed = (await get("/api/rooms?scope=all", bob)).body as ListBody;
    expect(listed.rooms.find(({ id }) => id === roomId)).toMatchObject({
      unreadCount: 99,
      lastMessage: {
        text: "한".repeat(79) + "😀",
        sender: bob.user,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    });
    const discover = (await get("/api/rooms?scope=discover", outsider))
      .body as ListBody;
    expect(discover.rooms.find(({ id }) => id === roomId)).toMatchObject({
      lastMessage: null,
      unreadCount: 0,
      lastReadMessageId: null,
      lastReadSeq: null,
    });
    const read = await request("PUT", `/api/rooms/${roomId}/read`, bob, {
      messageId: messages[98]!.id,
    });
    expect(read).toMatchObject({ status: 200, body: { lastReadSeq: 99 } });
    expect((await get(`/api/rooms/${roomId}`, bob)).body).toMatchObject({
      unreadCount: 1,
    });
  });

  it("tells the room about joins, renames, leaves, and deletion over the socket (C3)", async () => {
    const bobSocket = await connectReady(realtime.url, bob);
    try {
      const roomId = await createRoom(alice);
      await joinRoom(bob, roomId);
      const aliceNotice = await connectReady(realtime.url, alice);
      try {
        const events: Array<{ kind: string; userId?: string }> = [];
        const notice = (
          kind: string,
        ): ((payload: { userId?: string }) => void) => {
          return (payload) => events.push({ kind, ...payload });
        };
        // Bob's socket is already in the room; alice's watches the same room.
        bobSocket.on("room:updated", notice("room:updated"));
        bobSocket.on("room:deleted", notice("room:deleted"));
        bobSocket.on("member:joined", notice("member:joined"));
        bobSocket.on("member:left", notice("member:left"));
        aliceNotice.on("member:joined", notice("member:joined"));
        aliceNotice.on("member:left", notice("member:left"));

        const carol = await registerUser("carol");
        await request("POST", `/api/rooms/${roomId}/members/me`, carol);
        await vi.waitFor(() =>
          expect(
            events
              .filter((event) => event.kind === "member:joined")
              .map((event) => event.userId),
          ).toContain(carol.user.id),
        );
        events.length = 0;

        await request("PATCH", `/api/rooms/${roomId}`, alice, {
          name: "새 이름",
        });
        await vi.waitFor(() =>
          expect(events.map((event) => event.kind)).toContain("room:updated"),
        );
        events.length = 0;

        await request("DELETE", `/api/rooms/${roomId}/members/me`, carol);
        await vi.waitFor(() =>
          expect(
            events
              .filter((event) => event.kind === "member:left")
              .map((event) => event.userId),
          ).toContain(carol.user.id),
        );
        events.length = 0;

        const bobMessages = collectLive(bobSocket);
        await request("DELETE", `/api/rooms/${roomId}/members/me`, bob);
        expectMessage(
          await sendMessage(aliceSocket, { roomId, text: "after leave" }),
        );
        await requestHeads(bobSocket);
        expect(bobMessages).toEqual([]);

        await joinRoom(bob, roomId);
        await request("DELETE", `/api/rooms/${roomId}`, alice);
        await vi.waitFor(() =>
          expect(events.map((event) => event.kind)).toContain("room:deleted"),
        );
        expect(
          await realtime.io.in(`conversation:${roomId}`).allSockets(),
        ).toEqual(new Set());
        const sent = await sendMessage(aliceSocket, {
          roomId,
          text: "after delete",
        });
        expect(sent).toMatchObject({ error: { code: "ROOM_NOT_FOUND" } });
        await requestHeads(bobSocket);
        expect(bobMessages).toEqual([]);
      } finally {
        aliceNotice.disconnect();
      }
    } finally {
      bobSocket.disconnect();
    }
  });
});
