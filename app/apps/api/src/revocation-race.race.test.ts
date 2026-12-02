import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "./lib/db.js";
import {
  markFamilyRevoked,
  unmarkFamilyRevoked,
  verifyAccessToken,
} from "./lib/session.js";
import {
  allowAllSends,
  cleanupTestData,
  collectLive,
  connectReady,
  createRoom,
  expectMessage,
  joinRoom,
  registerUser,
  requestHeads,
  sendMessage,
  startRealtime,
  type TestRealtime,
  type TestSocket,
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

describe("revocation vs broadcast (E1 race)", () => {
  let realtime: TestRealtime;
  let roomId: string;
  let receiver: TestSocket;
  let sender: TestSocket;
  let familyId: string;
  let beforeEmit: (() => void) | undefined;

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    allowAllSends();
    realtime = await startRealtime({ onBeforeBroadcast: () => beforeEmit?.() });
    const alice = await registerUser("alice");
    const bob = await registerUser("bob");
    roomId = await createRoom(alice);
    await joinRoom(bob, roomId);
    sender = await connectReady(realtime.url, alice);
    receiver = await connectReady(realtime.url, bob);
    const { sessionId } = await verifyAccessToken(bob.accessToken);
    ({ familyId } = await prisma.session.findUniqueOrThrow({
      where: { id: sessionId },
    }));
  });
  afterAll(async () => {
    receiver?.disconnect();
    sender?.disconnect();
    vi.useRealTimers();
    vi.restoreAllMocks();
    await realtime?.close();
    await cleanupTestData();
    await prisma.$disconnect();
  });

  it(
    "never delivers when the mark wins any of 1,000 seeded orders",
    { timeout: 180_000 },
    async () => {
      const seed = 0xe1;
      const random = mulberry32(seed);
      const received = collectLive(receiver);
      const expected: string[] = [];

      for (let round = 0; round < 1_000; round += 1) {
        vi.setSystemTime(Date.now() + 1);
        const markFirst = random() < 0.5;
        let owner: symbol | undefined;
        beforeEmit = markFirst
          ? () => {
              owner = markFamilyRevoked(familyId);
            }
          : undefined;
        try {
          // Mark inside the post-commit hook when it wins. Otherwise the send ack proves
          // the emit already finished. Roll back so both orders can reuse the same socket.
          const sent = expectMessage(
            await sendMessage(sender, { roomId, text: `round ${round}` }),
          );
          if (markFirst) {
            expect(owner, `seed ${seed}, round ${round}`).toBeTypeOf("symbol");
          } else {
            owner = markFamilyRevoked(familyId);
            expected.push(sent.id);
          }
        } finally {
          if (owner) unmarkFamilyRevoked(familyId, owner);
        }
      }

      // The receiver's own ack drains all prior message packets on its connection.
      await requestHeads(receiver);
      expect(expected.length).toBeGreaterThan(0);
      expect(expected.length).toBeLessThan(1_000);
      expect(received.map(({ id }) => id)).toEqual(expected);
    },
  );
});
