import {
  afterAll,
  beforeAll,
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { prisma } from "./lib/db.js";
import { markFamilyRevoked, unmarkFamilyRevoked } from "./lib/session.js";
import app from "./app.js";
import {
  allowAllSends,
  cleanupTestData,
  connectReady,
  createRoom,
  emitAck,
  expectMessage,
  joinRoom,
  registerUser,
  sendMessage,
  startRealtime,
  type TestRealtime,
  type TestSocket,
  type TestUser,
} from "./testing/harness.js";
import type { Ack, AuthRefreshResult } from "./ws/events.js";

// B3: a rotated access token re-authenticates a live connection. The order per the design is
// verify → DB confirm (same user and family) → re-check the revocation registry and swap the
// session in one synchronous section. Wrong family is refused and disconnected; a revocation
// that lands during the DB wait is honored.

const password = "Integration-test-2026!";

async function loginWithCookie(
  username: string,
): Promise<{ user: TestUser; refreshCookie: string }> {
  const response = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  if (response.status !== 200) throw new Error("login failed");
  const body = (await response.json()) as {
    accessToken: string;
    user: { id: string; username: string };
  };
  const cookie = /refreshToken=([^;,]+)/.exec(
    response.headers.get("set-cookie") ?? "",
  )?.[1];
  if (!cookie) throw new Error("login did not set a refresh cookie");
  return {
    user: { accessToken: body.accessToken, user: body.user },
    refreshCookie: cookie,
  };
}

async function refreshAccess(refreshCookie: string): Promise<string> {
  const response = await app.request("/api/auth/refresh", {
    method: "POST",
    headers: { Cookie: `refreshToken=${refreshCookie}` },
  });
  if (response.status !== 200) throw new Error("refresh failed");
  return ((await response.json()) as { accessToken: string }).accessToken;
}

function requestAuthRefresh(
  socket: TestSocket,
  token: string,
): Promise<Ack<AuthRefreshResult>> {
  return emitAck((ack) => socket.emit("auth:refresh", { token }, ack));
}

describe("auth:refresh keeps the connection alive (B3)", () => {
  let realtime: TestRealtime;
  let alice: TestUser;
  let bob: TestUser;
  // bobLive is the login whose refresh cookie this file keeps, so same-family rotations are
  // possible; every socket below connects with ITS token.
  let bobLive: TestUser;
  let bobCookie: string;
  let roomId: string;
  const restored: Array<() => void> = [];

  beforeAll(async () => {
    allowAllSends();
    realtime = await startRealtime();
    alice = await registerUser("alice");
    bob = await registerUser("bob");
    const session = await loginWithCookie(bob.user.username);
    bobLive = session.user;
    bobCookie = session.refreshCookie;
    roomId = await createRoom(alice);
    await joinRoom(bob, roomId);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await realtime.close();
    await cleanupTestData();
    await prisma.$disconnect();
  });
  afterEach(() => {
    for (const restore of restored.splice(0)) restore();
  });

  it("re-authenticates in place across repeated rotations, with no reconnect and messages flowing throughout", async () => {
    const sender = await connectReady(realtime.url, alice);
    const receiver = await connectReady(realtime.url, bobLive);
    const socketId = receiver.id;
    try {
      const live: string[] = [];
      receiver.on("message:new", (message) => live.push(message.id));
      // Several rotations in a row stand in for the hour-long "auth:refresh only" run (the
      // connection is never dropped in between; a real hour is impractical in CI).
      for (let rotation = 1; rotation <= 3; rotation += 1) {
        const token = await refreshAccess(bobCookie);
        const ack = await requestAuthRefresh(receiver, token);
        expect(ack).toMatchObject({
          expiresAt: expect.any(String),
        });
        expect(receiver.connected).toBe(true);
        expect(receiver.id).toBe(socketId);
        const sent = expectMessage(
          await sendMessage(sender, {
            roomId,
            text: `rotation ${rotation}`,
          }),
        );
        await vi.waitFor(() => expect(live).toEqual([sent.id]));
        live.length = 0;
      }
    } finally {
      sender.disconnect();
      receiver.disconnect();
    }
  });

  it("refuses and disconnects a token from a different family", async () => {
    const receiver = await connectReady(realtime.url, bobLive);
    try {
      // A fresh login creates a new family; the live socket belongs to the old one.
      const other = await loginWithCookie(bob.user.username);
      const ack = await requestAuthRefresh(receiver, other.user.accessToken);
      expect(ack).toMatchObject({ error: { code: "INVALID_SESSION" } });
      await vi.waitFor(() => expect(receiver.connected).toBe(false));
    } finally {
      receiver.disconnect();
    }
  });

  it("disconnects when the family was revoked during the DB confirmation", async () => {
    const token = await refreshAccess(bobCookie);
    const claims = JSON.parse(
      Buffer.from(token.split(".")[1]!, "base64url").toString(),
    ) as { sid: string; sub: string };
    // The family of the very session the token names — not "the user's newest", which other
    // logins in this file keep moving.
    const family = await prisma.session.findUniqueOrThrow({
      where: { id: claims.sid },
      select: { familyId: true },
    });
    // Hold the DB confirmation for the NEW session until the family is revoked underneath it.
    const real = prisma.session.findUnique.bind(prisma);
    let inFlight: (() => void) | undefined;
    const spy = vi.spyOn(prisma.session, "findUnique");
    spy.mockImplementation((async (args: unknown) => {
      const where = (args as { where?: { id?: string } })?.where;
      if (where?.id === claims.sid && inFlight) {
        const go = inFlight;
        inFlight = undefined;
        go();
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return real(args as Parameters<typeof real>[0]);
    }) as typeof prisma.session.findUnique);
    restored.push(() => spy.mockRestore());

    const receiver = await connectReady(realtime.url, bobLive);
    try {
      let confirmStarted: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        confirmStarted = resolve;
      });
      inFlight = () => confirmStarted!();
      const ackPromise = requestAuthRefresh(receiver, token);
      await started;
      const owner = markFamilyRevoked(family.familyId);
      const ack = await ackPromise;
      expect(ack).toMatchObject({ error: { code: "INVALID_SESSION" } });
      await vi.waitFor(() => expect(receiver.connected).toBe(false));
      unmarkFamilyRevoked(family.familyId, owner);
    } finally {
      receiver.disconnect();
    }
  });
});
