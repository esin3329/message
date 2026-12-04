import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "./lib/db.js";
import { roomCreateLimiter } from "./lib/rateLimit.js";
import app from "./app.js";
import {
  allowAllSends,
  cleanupTestData,
  connectReady,
  createRoom,
  expectMessage,
  joinRoom,
  registerUser,
  sendMessage,
  startRealtime,
  waitFor,
  type TestRealtime,
  type TestSocket,
  type TestUser,
} from "./testing/harness.js";
import type {
  MemberChanged,
  RoomActivity,
  RoomCreated,
  RoomDeleted,
  RoomUpdated,
} from "./ws/events.js";

// F3: the room list follows the server. Public metadata (a new room, a rename, a deletion, the
// head count, the time of the latest activity) reaches every connected user; message text and
// who joined or left stay inside the room's membership.

type Seen = {
  created: RoomCreated[];
  activity: RoomActivity[];
  updated: RoomUpdated[];
  deleted: RoomDeleted[];
  joined: MemberChanged[];
  left: MemberChanged[];
};

function watch(socket: TestSocket): Seen {
  const seen: Seen = {
    created: [],
    activity: [],
    updated: [],
    deleted: [],
    joined: [],
    left: [],
  };
  socket.on("room:created", (event) => seen.created.push(event));
  socket.on("room:activity", (event) => seen.activity.push(event));
  socket.on("room:updated", (event) => seen.updated.push(event));
  socket.on("room:deleted", (event) => seen.deleted.push(event));
  socket.on("member:joined", (event) => seen.joined.push(event));
  socket.on("member:left", (event) => seen.left.push(event));
  return seen;
}

async function call(
  method: string,
  path: string,
  user: TestUser,
  json?: unknown,
): Promise<Response> {
  return app.request(path, {
    method,
    headers: {
      ...(json === undefined ? {} : { "Content-Type": "application/json" }),
      Authorization: `Bearer ${user.accessToken}`,
    },
    ...(json === undefined ? {} : { body: JSON.stringify(json) }),
  });
}

describe("room list notices (F3)", () => {
  let realtime: TestRealtime;
  let alice: TestUser;
  let bob: TestUser;
  let outsider: TestUser;
  let aliceSocket: TestSocket;
  let bobSocket: TestSocket;
  let outsiderSocket: TestSocket;
  let aliceSeen: Seen;
  let bobSeen: Seen;
  let outsiderSeen: Seen;

  beforeAll(async () => {
    allowAllSends();
    vi.spyOn(roomCreateLimiter, "hit").mockReturnValue({ allowed: true });
    realtime = await startRealtime();
    alice = await registerUser("alice");
    bob = await registerUser("bob");
    outsider = await registerUser("outsider");
    aliceSocket = await connectReady(realtime.url, alice);
    bobSocket = await connectReady(realtime.url, bob);
    outsiderSocket = await connectReady(realtime.url, outsider);
    aliceSeen = watch(aliceSocket);
    bobSeen = watch(bobSocket);
    outsiderSeen = watch(outsiderSocket);
  });
  afterAll(async () => {
    for (const socket of [aliceSocket, bobSocket, outsiderSocket])
      socket.disconnect();
    vi.restoreAllMocks();
    await realtime.close();
    await cleanupTestData();
    await prisma.$disconnect();
  });

  it("announces a new room to every connected user, member or not", async () => {
    const roomId = await createRoom(alice);
    await waitFor(() =>
      [aliceSeen, bobSeen, outsiderSeen].every((seen) =>
        seen.created.some((event) => event.roomId === roomId),
      ),
    );
    expect(
      outsiderSeen.created.find((event) => event.roomId === roomId),
    ).toEqual({
      roomId,
      name: "b1 room",
      createdAt: expect.any(String),
      createdById: alice.user.id,
    });
  });

  it("sends the preview of a new message to members and only the activity time to everyone else", async () => {
    const roomId = await createRoom(alice);
    await joinRoom(bob, roomId);
    const secret = `비밀-${"가".repeat(100)}`;
    const sent = expectMessage(
      await sendMessage(aliceSocket, { roomId, text: secret }),
    );
    const activityOf = (seen: Seen): RoomActivity[] =>
      seen.activity.filter((event) => event.roomId === roomId);
    await waitFor(
      () =>
        activityOf(bobSeen).length === 1 &&
        activityOf(outsiderSeen).length === 1 &&
        activityOf(aliceSeen).length === 1,
    );

    const expectedPreview = [...secret].slice(0, 80).join("");
    for (const seen of [aliceSeen, bobSeen]) {
      expect(activityOf(seen)).toEqual([
        {
          roomId,
          lastMessageAt: sent.createdAt,
          senderId: alice.user.id,
          lastMessage: {
            text: expectedPreview,
            sender: alice.user,
            createdAt: sent.createdAt,
          },
        },
      ]);
    }
    expect(activityOf(outsiderSeen)).toEqual([
      {
        roomId,
        lastMessageAt: sent.createdAt,
        senderId: alice.user.id,
        lastMessage: null,
      },
    ]);
    expect(JSON.stringify(outsiderSeen)).not.toContain("비밀");
  });

  it("tells non-members the new head count, but who joined or left only to members", async () => {
    const roomId = await createRoom(alice);
    await joinRoom(bob, roomId);
    await waitFor(() =>
      [aliceSeen, bobSeen, outsiderSeen].every((seen) =>
        seen.joined.some((event) => event.roomId === roomId),
      ),
    );
    const joinedFor = (seen: Seen): MemberChanged | undefined =>
      seen.joined.find((event) => event.roomId === roomId);
    expect(joinedFor(aliceSeen)).toEqual({
      roomId,
      userId: bob.user.id,
      memberCount: 2,
    });
    expect(joinedFor(outsiderSeen)).toEqual({ roomId, memberCount: 2 });
    // Alice sees the join once, not once as a member and once as a public notice.
    expect(
      aliceSeen.joined.filter((event) => event.roomId === roomId),
    ).toHaveLength(1);

    const leave = await call("DELETE", `/api/rooms/${roomId}/members/me`, bob);
    expect(leave.status).toBe(204);
    await waitFor(() =>
      outsiderSeen.left.some((event) => event.roomId === roomId),
    );
    expect(outsiderSeen.left.find((event) => event.roomId === roomId)).toEqual({
      roomId,
      memberCount: 1,
    });
    expect(
      aliceSeen.left.find((event) => event.roomId === roomId),
    ).toMatchObject({ userId: bob.user.id, memberCount: 1 });
  });

  it("lets every list follow a rename and a deletion", async () => {
    const roomId = await createRoom(alice);
    expect(
      (await call("PATCH", `/api/rooms/${roomId}`, alice, { name: "새 이름" }))
        .status,
    ).toBe(200);
    await waitFor(() =>
      outsiderSeen.updated.some((event) => event.roomId === roomId),
    );
    expect(
      outsiderSeen.updated.find((event) => event.roomId === roomId),
    ).toEqual({ roomId, name: "새 이름" });

    expect((await call("DELETE", `/api/rooms/${roomId}`, alice)).status).toBe(
      204,
    );
    await waitFor(() =>
      [aliceSeen, outsiderSeen].every((seen) =>
        seen.deleted.some((event) => event.roomId === roomId),
      ),
    );
  });
});

describe("room list notices skip sockets that are not set up yet (F3)", () => {
  it("does not deliver public notices to a socket still in `pending`", async () => {
    const release: { open?: () => void } = {};
    const held = new Promise<void>((resolve) => {
      release.open = resolve;
    });
    const realtime = await startRealtime({
      onSetupStage: async (_socket, stage) => {
        if (stage === "joined") await held;
      },
    });
    const creator = await registerUser("creator");
    const watcher = await registerUser("watcher");
    try {
      const { io: client } = await import("socket.io-client");
      const pending = client(realtime.url, {
        auth: { token: watcher.accessToken },
        reconnection: false,
        transports: ["websocket"],
      });
      const created: RoomCreated[] = [];
      pending.on("room:created", (event: RoomCreated) => created.push(event));
      await new Promise<void>((resolve) => pending.once("connect", resolve));
      await createRoom(creator);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(created).toEqual([]);
      pending.disconnect();
    } finally {
      release.open?.();
      await realtime.close();
      await cleanupTestData();
    }
  });
});
