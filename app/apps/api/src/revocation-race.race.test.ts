import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { io as createSocketClient } from "socket.io-client";
import { prisma } from "./lib/db.js";
import { markFamilyRevoked, unmarkFamilyRevoked } from "./lib/session.js";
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
  type TestRealtime,
  type TestSocket,
  type TestUser,
} from "./testing/harness.js";

// Deterministic PRNG so a failing round is reproducible from the seed and the round number.
function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// E1: the revocation decision and the broadcast emit are shuffled 1000 times. Whenever the
// decision ran first, the family's socket must have received nothing; a socket still pending
// must receive nothing in every round. A decision that ran after the emit is "decided after
// the message" and does not count against it.
const seed = 0xe1;
const rounds = 1_000;

describe("revocation vs broadcast (E1 race)", () => {
  let realtime: TestRealtime;
  let alice: TestUser;
  let bob: TestUser;
  let carol: TestUser;
  let roomId: string;
  let bobSocket: TestSocket;
  let sender: TestSocket;
  let carolSocket: TestSocket;
  let carolFamilyId: string;

  beforeAll(async () => {
    allowAllSends();
    vi.spyOn(console, "error").mockImplementation(() => {});
    realtime = await startRealtime();
    alice = await registerUser("alice");
    bob = await registerUser("bob");
    carol = await registerUser("carol");
    roomId = await createRoom(alice);
    await joinRoom(bob, roomId);
    await joinRoom(carol, roomId);
    sender = await connectReady(realtime.url, alice);
    bobSocket = await connectReady(realtime.url, bob);
    // Carol connects but her setup is held before the room joins: she stays pending for the
    // whole race, which is exactly the state the pending room must shield from broadcasts.
    const real = prisma.roomMember.findMany.bind(prisma);
    const gate = new Promise<void>(() => undefined);
    vi.spyOn(prisma.roomMember, "findMany").mockImplementation(
      (async (args: unknown) => {
        const where = (args as { where?: { userId?: string } })?.where;
        if (where?.userId === carol.user.id) await gate;
        return real(args as Parameters<typeof real>[0]);
      }) as typeof prisma.roomMember.findMany,
    );
    carolSocket = createSocketClient(realtime.url, {
      auth: { token: carol.accessToken },
      reconnection: false,
      transports: ["websocket"],
    });
    await new Promise<void>((resolve, reject) => {
      carolSocket.once("connect", resolve);
      carolSocket.once("connect_error", reject);
    });
    const carolSession = await prisma.session.findFirstOrThrow({
      where: { userId: carol.user.id },
      select: { familyId: true },
    });
    carolFamilyId = carolSession.familyId;
  });
  afterAll(async () => {
    for (const socket of [sender, bobSocket, carolSocket])
      socket.disconnect();
    vi.restoreAllMocks();
    void carolFamilyId;
    await realtime.close();
    await cleanupTestData();
    await prisma.$disconnect();
  });

  it(
    "never delivers past a revocation decided first, and never to a pending socket",
    { timeout: 180_000 },
    async () => {
      const random = mulberry32(seed);
      const bobFamilyId = (
        await prisma.session.findFirstOrThrow({
          where: { userId: bob.user.id },
          select: { familyId: true },
        })
      ).familyId;
      const bobReceived: string[] = [];
      const carolReceived: string[] = [];
      bobSocket.on("message:new", (message) => bobReceived.push(message.id));
      carolSocket.on("message:new", (message) => carolReceived.push(message.id));

      let emitFirst = 0;
      for (let round = 0; round < rounds; round += 1) {
        const context = `seed ${seed}, round ${round}`;
        if (random() < 0.5) {
          // The revocation is decided first (marked synchronously, before any await): the
          // broadcast that follows must not reach the family's socket.
          const owner = markFamilyRevoked(bobFamilyId);
          const blocked = expectMessage(
            await sendMessage(sender, {
              roomId,
              text: `blocked ${round}`,
            }),
          );
          expect(
            bobReceived.filter((id) => id === blocked.id),
            context,
          ).toHaveLength(0);
          // The decision is rolled back: delivery resumes for later rounds.
          unmarkFamilyRevoked(bobFamilyId, owner);
        } else {
          // The emit ran before any decision: exactly one delivery, then it is history.
          const delivered = expectMessage(
            await sendMessage(sender, {
              roomId,
              text: `delivered ${round}`,
            }),
          );
          emitFirst += 1;
          await new Promise((resolve) => setTimeout(resolve, 1));
          expect(
            bobReceived.filter((id) => id === delivered.id),
            context,
          ).toHaveLength(1);
        }
      }
      // Nothing was delivered twice, and the pending socket saw nothing at all.
      expect(new Set(bobReceived).size).toBe(emitFirst);
      expect(carolReceived).toEqual([]);
    },
  );
});
