import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { io as createSocketClient } from "socket.io-client";
import { prisma } from "./lib/db.js";
import { rateLimits } from "./lib/rateLimit.js";
import {
  markFamilyRevoked,
  unmarkFamilyRevoked,
  verifyAccessToken,
} from "./lib/session.js";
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
    vi.spyOn(rateLimits.roomCreate, "hit").mockReturnValue({ allowed: true });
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
        lastMessage: null,
      },
    ]);
    expect(JSON.stringify(outsiderSeen)).not.toContain("비밀");
    // Not even who wrote it: the public copy has no sender.
    expect(JSON.stringify(outsiderSeen.activity)).not.toContain(alice.user.id);
    expect(JSON.stringify(outsiderSeen.activity)).not.toContain(
      alice.user.username,
    );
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

type Gate = { promise: Promise<void>; open: () => void };
const newGate = (): Gate => {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { promise, open: resolve };
};

async function familyIdOf(user: TestUser): Promise<string> {
  const session = await prisma.session.findFirst({
    where: { userId: user.user.id },
    orderBy: { createdAt: "desc" },
    select: { familyId: true },
  });
  if (!session) throw new Error("no session for user");
  return session.familyId;
}

const total = (seen: Seen): number =>
  Object.values(seen).reduce((sum, events) => sum + events.length, 0);

// E1/F3: room, list, and member notices obey the same exclusion rooms as `message:new`: a socket
// that is still in setup (pending), whose revocation was decided (revoked), or whose expiry bucket
// started receives none of them, member copies included.
describe("room, list, and member notices honor the exclusion rooms (F3/E1)", () => {
  let realtime: TestRealtime;
  let owner: TestUser;
  let actor: TestUser;
  let watcher: TestUser;
  let ownerSocket: TestSocket;
  let fakeNow = Date.now();
  let gate: Gate | undefined;

  beforeAll(async () => {
    allowAllSends();
    vi.spyOn(rateLimits.roomCreate, "hit").mockReturnValue({ allowed: true });
    realtime = await startRealtime({
      now: () => fakeNow,
      onSetupStage: async (socket, stage) => {
        if (stage === "joined" && socket.data.userId === watcher.user.id)
          await gate?.promise;
      },
    });
    owner = await registerUser("owner");
    actor = await registerUser("actor");
    watcher = await registerUser("watcher");
    ownerSocket = await connectReady(realtime.url, owner);
  });
  afterAll(async () => {
    gate?.open();
    ownerSocket.disconnect();
    vi.restoreAllMocks();
    await realtime.close();
    await cleanupTestData();
    await prisma.$disconnect();
  });

  // Every notice type, one action each, in a room the watcher is a member of.
  async function exercise(roomId: string): Promise<void> {
    await createRoom(owner);
    await call("PATCH", `/api/rooms/${roomId}`, owner, { name: "이름 변경" });
    await joinRoom(actor, roomId);
    expectMessage(await sendMessage(ownerSocket, { roomId, text: "안녕" }));
    await call("DELETE", `/api/rooms/${roomId}/members/me`, actor);
    await call("DELETE", `/api/rooms/${roomId}`, owner);
  }

  it.each(["pending", "revoked", "expired"] as const)(
    "sends a %s socket no room, list, or member notice",
    async (state) => {
      const roomId = await createRoom(owner);
      await joinRoom(watcher, roomId);
      gate = state === "pending" ? newGate() : undefined;
      const socket = createSocketClient(realtime.url, {
        auth: { token: watcher.accessToken },
        reconnection: false,
        transports: ["websocket"],
      }) as TestSocket;
      const seen = watch(socket);
      const ready = new Promise<void>((resolve) =>
        socket.once("session:ready", () => resolve()),
      );
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", () => resolve());
        socket.once("connect_error", reject);
      });
      let revocation: ReturnType<typeof markFamilyRevoked> | undefined;
      try {
        if (state === "pending") {
          // Held in `pending`, with its conversation rooms already joined.
          await waitFor(() =>
            [...realtime.io.sockets.sockets.values()].some(
              (held) =>
                held.data.userId === watcher.user.id &&
                held.rooms.has("pending") &&
                held.rooms.has(`conversation:${roomId}`),
            ),
          );
        } else {
          await ready;
          if (state === "revoked")
            revocation = markFamilyRevoked(await familyIdOf(watcher));
          else
            fakeNow =
              (await verifyAccessToken(watcher.accessToken)).expiresAt + 30_000;
        }
        await exercise(roomId);
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(total(seen)).toBe(0);

        // The same actions reach the socket once the boundary is lifted.
        gate?.open();
        if (revocation)
          unmarkFamilyRevoked(await familyIdOf(watcher), revocation);
        fakeNow = Date.now();
        await ready;
        const created = await createRoom(owner);
        await waitFor(() =>
          seen.created.some((event) => event.roomId === created),
        );
      } finally {
        gate?.open();
        fakeNow = Date.now();
        socket.disconnect();
      }
    },
  );
});
