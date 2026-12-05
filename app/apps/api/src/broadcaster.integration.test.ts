import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getBroadcaster } from "./lib/realtime.js";
import { verifyAccessToken } from "./lib/session.js";
import {
  cleanupTestData,
  connectReady,
  registerUser,
  startRealtime,
  waitFor,
  type TestRealtime,
  type TestSocket,
  type TestUser,
} from "./testing/harness.js";
import type { RoomUpdated } from "./ws/events.js";

// H1: `Broadcaster` is the one way REST handlers and the session code reach sockets. Its
// contract is synchronous: a room operation is in effect when the call returns, so an emit made
// right after it already honours it (the E1 boundary).
describe("Broadcaster (H1)", () => {
  let realtime: TestRealtime;
  let alice: TestUser;
  let socket: TestSocket;
  let familyId: string;
  let seen: RoomUpdated[];

  beforeAll(async () => {
    realtime = await startRealtime();
    alice = await registerUser("alice");
    familyId = (await verifyAccessToken(alice.accessToken)).sessionId;
    socket = await connectReady(realtime.url, alice);
    seen = [];
    socket.on("room:updated", (event) => seen.push(event));
  });
  afterAll(async () => {
    socket.disconnect();
    await realtime.close();
    await cleanupTestData();
  });

  const notice = (name: string): RoomUpdated => ({ roomId: "r1", name });
  // A round trip through the server: everything the server emitted before is on the wire.
  const flush = async (): Promise<void> => {
    await new Promise<void>((resolve) =>
      socket.emit("sync:heads", () => resolve()),
    );
  };

  it("excludes a family from broadcasts the instant it is excluded, and restores it", async () => {
    const broadcaster = getBroadcaster();
    broadcaster.excludeFamily(familyId);
    // Same synchronous section: no await between the room operation and the emit.
    broadcaster.emitPublic("room:updated", notice("while excluded"));
    await flush();
    expect(seen).toEqual([]);

    broadcaster.restoreFamily(familyId);
    broadcaster.emitPublic("room:updated", notice("after restore"));
    await waitFor(() => seen.length === 1);
    expect(seen[0]).toEqual(notice("after restore"));
    seen.length = 0;
  });

  it("delivers conversation notices only while the user's sockets are in the room", async () => {
    const broadcaster = getBroadcaster();
    const { userId } = await verifyAccessToken(alice.accessToken);
    const members: unknown[] = [];
    socket.on("member:joined", (event) => members.push(event));
    const payload = { roomId: "r-contract", userId, memberCount: 2 };

    broadcaster.emitToConversation("r-contract", "member:joined", payload);
    await flush();
    expect(members).toEqual([]);

    broadcaster.joinConversation(userId, "r-contract");
    broadcaster.emitToConversation("r-contract", "member:joined", payload);
    await waitFor(() => members.length === 1);

    broadcaster.leaveConversation(userId, "r-contract");
    broadcaster.emitToConversation("r-contract", "member:joined", payload);
    await flush();
    expect(members).toHaveLength(1);

    broadcaster.joinConversation(userId, "r-contract");
    broadcaster.dropConversation("r-contract");
    broadcaster.emitToConversation("r-contract", "member:joined", payload);
    await flush();
    expect(members).toHaveLength(1);
  });

  it("disconnects every socket of a family", async () => {
    const other = await registerUser("bob");
    const sibling = await connectReady(realtime.url, other);
    const closed = new Promise((resolve) =>
      sibling.once("disconnect", resolve),
    );
    const { sessionId } = await verifyAccessToken(other.accessToken);
    getBroadcaster().disconnectFamily(sessionId);
    expect(await closed).toBe("io server disconnect");
  });

  it("does nothing, and does not throw, while no realtime server is attached", async () => {
    await realtime.close();
    const detached = getBroadcaster();
    expect(() => {
      detached.excludeFamily("f");
      detached.restoreFamily("f");
      detached.disconnectFamily("f");
      detached.joinConversation("u", "r");
      detached.leaveConversation("u", "r");
      detached.dropConversation("r");
      detached.emitPublic("room:updated", notice("nobody"));
      detached.emitToConversation("r", "room:updated", notice("nobody"));
    }).not.toThrow();
    realtime = await startRealtime();
  });
});
