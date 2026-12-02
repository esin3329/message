import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "./lib/db.js";
import {
  allowAllSends,
  cleanupTestData,
  connectReady,
  createRoom,
  expectMessage,
  registerUser,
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

const seed = 0xb1;
const rounds = 300;

describe("concurrent message:send (B1 race)", () => {
  let realtime: TestRealtime;
  let sockets: TestSocket[];
  let roomId: string;

  beforeAll(async () => {
    allowAllSends();
    vi.spyOn(console, "error").mockImplementation(() => {});
    realtime = await startRealtime();
    const sender = await registerUser("sender");
    roomId = await createRoom(sender);
    // Several sockets of the same user, so concurrent sends take different connections.
    sockets = [];
    for (let n = 0; n < 3; n += 1)
      sockets.push(await connectReady(realtime.url, sender));
  });
  afterAll(async () => {
    for (const socket of sockets) socket.disconnect();
    vi.restoreAllMocks();
    await realtime.close();
    await cleanupTestData();
    await prisma.$disconnect();
  });

  it(
    "keeps one row per clientId and gap-free unique seq under concurrent sends",
    { timeout: 180_000 },
    async () => {
      const random = mulberry32(seed);
      const pick = (max: number): number => Math.floor(random() * max);
      let expectedLastSeq = 0;
      for (let round = 0; round < rounds; round += 1) {
        // k distinct clientIds, each sent d times at once, in a shuffled order.
        const distinct = 1 + pick(6);
        const keys = Array.from({ length: distinct }, () => randomUUID());
        const attempts = keys.flatMap((clientId, index) =>
          Array.from({ length: 1 + pick(4) }, () => ({ clientId, index })),
        );
        for (let i = attempts.length - 1; i > 0; i -= 1) {
          const j = pick(i + 1);
          [attempts[i], attempts[j]] = [attempts[j]!, attempts[i]!];
        }
        const results = await Promise.all(
          attempts.map(({ clientId, index }) =>
            sendMessage(sockets[pick(sockets.length)]!, {
              roomId,
              text: `r${round}-k${index}`,
              clientId,
            }).then(expectMessage),
          ),
        );
        const context = `seed ${seed}, round ${round}`;
        // Every attempt with the same clientId converges on one stored message.
        const idByKey = new Map<string, string>();
        for (const [at, result] of results.entries()) {
          const clientId = attempts[at]!.clientId;
          const known = idByKey.get(clientId);
          if (known) expect(result.id, context).toBe(known);
          else idByKey.set(clientId, result.id);
        }
        expect(new Set(idByKey.values()).size, context).toBe(distinct);
        // The distinct messages took seq expectedLastSeq+1 .. +distinct with no gap or repeat.
        const seqs = [
          ...new Map(results.map((result) => [result.id, result.seq])).values(),
        ].sort((a, b) => a - b);
        expect(seqs, context).toEqual(
          Array.from({ length: distinct }, (_, n) => expectedLastSeq + n + 1),
        );
        expectedLastSeq += distinct;
      }
      const room = await prisma.room.findUniqueOrThrow({
        where: { id: roomId },
      });
      expect(room.lastSeq).toBe(expectedLastSeq);
      expect(await prisma.message.count({ where: { roomId } })).toBe(
        expectedLastSeq,
      );
      const stored = await prisma.message.findMany({
        where: { roomId },
        select: { seq: true },
        orderBy: { seq: "asc" },
      });
      expect(stored.map((row) => row.seq)).toEqual(
        Array.from({ length: expectedLastSeq }, (_, n) => n + 1),
      );
    },
  );
});
