import { beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryRevocationStore } from "./revocationStore.js";
import {
  SessionCache,
  SessionCheckUnavailableError,
  createSessionAuthorizer,
  maxSessionCacheTtlMs,
  type SessionRow,
} from "./sessionCache.js";

const second = 1000;
const hour = 60 * 60 * second;

// Two independent synthetic clocks, deliberately started at unrelated values so that code mixing
// them up cannot pass by accident. `tick` is real time passing on both. `stepWall` moves only the
// wall clock: an NTP step, a manual change, a VM resume. The monotonic clock never moves except
// through `tick`.
const clocks = { mono: 5_000, wall: 1_700_000_000_000 };
const monotonic = (): number => clocks.mono;
const wallClock = (): number => clocks.wall;
const tick = (ms: number): void => {
  clocks.mono += ms;
  clocks.wall += ms;
};
const stepWall = (ms: number): void => {
  clocks.wall += ms;
};
const newCache = (
  options: { ttlMs?: number; maxEntries?: number } = {},
): SessionCache => new SessionCache({ ...options, monotonic, wallClock });
const stampNow = () => ({ monoMs: clocks.mono, wallMs: clocks.wall });

beforeEach(() => {
  clocks.mono = 5_000;
  clocks.wall = 1_700_000_000_000;
});

describe("SessionCache (E2)", () => {
  it("refuses a TTL above 30 seconds or below one millisecond", () => {
    expect(() => new SessionCache({ ttlMs: maxSessionCacheTtlMs + 1 })).toThrow(
      RangeError,
    );
    expect(() => new SessionCache({ ttlMs: 0 })).toThrow(RangeError);
    expect(() => new SessionCache({ maxEntries: 0 })).toThrow(RangeError);
    expect(new SessionCache().get("none")).toBeUndefined();
  });

  it("measures durations on the monotonic clock of the real clocks by default", () => {
    // Real clocks: a freshly read entry is served, and `stamp` reads both clocks.
    const cache = new SessionCache();
    const stamp = cache.stamp();
    expect(stamp.monoMs).toBeLessThanOrEqual(performance.now());
    expect(Math.abs(stamp.wallMs - Date.now())).toBeLessThan(1000);
    cache.set(
      "s",
      { userId: "u", familyId: "f", expiresAt: Date.now() + hour },
      stamp,
    );
    expect(cache.get("s")).toBeDefined();
  });

  it("drops an entry once its TTL has passed", () => {
    const cache = newCache({ ttlMs: 10 * second });
    cache.set(
      "s",
      { userId: "u", familyId: "f", expiresAt: clocks.wall + hour },
      stampNow(),
    );
    tick(10 * second - 1);
    expect(cache.get("s")).toBeDefined();
    // The hit above does not extend the TTL: it is measured from the database read.
    tick(1);
    expect(cache.get("s")).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it("never serves a session past its own expiry, even inside the TTL", () => {
    const cache = newCache({ ttlMs: 30 * second });
    cache.set(
      "s",
      { userId: "u", familyId: "f", expiresAt: clocks.wall + 5 * second },
      stampNow(),
    );
    tick(5 * second - 1);
    expect(cache.get("s")).toBeDefined();
    tick(1);
    expect(cache.get("s")).toBeUndefined();
  });

  it("does not store a session that has already expired", () => {
    const cache = newCache();
    cache.set(
      "s",
      { userId: "u", familyId: "f", expiresAt: clocks.wall },
      stampNow(),
    );
    expect(cache.size).toBe(0);
  });

  it("evicts the least recently used entry beyond its bound", () => {
    const cache = newCache({ maxEntries: 2 });
    const live = { userId: "u", familyId: "f", expiresAt: clocks.wall + hour };
    cache.set("a", live, stampNow());
    cache.set("b", live, stampNow());
    expect(cache.get("a")).toBeDefined();
    cache.set("c", live, stampNow());
    expect(cache.size).toBe(2);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBeDefined();
    expect(cache.get("c")).toBeDefined();
  });

  it("counts an entry's age from the start of its read, never from when the read finished", () => {
    const cache = newCache({ ttlMs: 30 * second });
    const readStart = stampNow();
    tick(29 * second); // a slow read finishes
    cache.set(
      "s",
      { userId: "u", familyId: "f", expiresAt: clocks.wall + hour },
      readStart,
    );
    tick(second - 1);
    expect(cache.get("s")).toBeDefined();
    tick(1); // 30 s after the read began, not 30 s after it finished
    expect(cache.get("s")).toBeUndefined();
  });

  it("stores nothing for a read that took the whole TTL", () => {
    const cache = newCache({ ttlMs: 30 * second });
    const readStart = stampNow();
    tick(30 * second);
    cache.set(
      "s",
      { userId: "u", familyId: "f", expiresAt: clocks.wall + hour },
      readStart,
    );
    expect(cache.size).toBe(0);
  });

  describe("wall-clock steps", () => {
    const live = () => ({
      userId: "u",
      familyId: "f",
      expiresAt: clocks.wall + hour,
    });

    it("cannot keep an entry past 30 real seconds when the wall clock is stepped back", () => {
      const cache = newCache({ ttlMs: 30 * second });
      cache.set("s", live(), stampNow());
      tick(10 * second);
      stepWall(-hour); // the wall clock jumps back an hour
      tick(20 * second - 1);
      expect(cache.get("s")).toBeDefined();
      tick(1); // 30 s of real time since the read began
      expect(cache.get("s")).toBeUndefined();
    });

    it("cannot keep an entry past 30 real seconds when the wall clock only ran slow", () => {
      const cache = newCache({ ttlMs: 30 * second });
      cache.set("s", live(), stampNow());
      // 30 s of real time pass but the wall clock advanced 5 s (never earlier than the start).
      clocks.mono += 30 * second;
      clocks.wall += 5 * second;
      expect(cache.get("s")).toBeUndefined();
    });

    it("does not end an entry early because the wall clock stepped back", () => {
      const cache = newCache({ ttlMs: 30 * second });
      cache.set("s", live(), stampNow());
      stepWall(-hour);
      tick(29 * second);
      expect(cache.get("s")).toBeDefined();
    });

    it("keeps the absolute expiry: a wall clock that jumped forward past it ends the entry at once", () => {
      const cache = newCache({ ttlMs: 30 * second });
      cache.set(
        "s",
        { userId: "u", familyId: "f", expiresAt: clocks.wall + 10 * second },
        stampNow(),
      );
      tick(second);
      stepWall(10 * second); // wall clock is now past expiresAt, only 1 s of real time passed
      expect(cache.get("s")).toBeUndefined();
    });

    it("cannot keep a session past its expiry when the wall clock is stepped back", () => {
      const cache = newCache({ ttlMs: 30 * second });
      // 10 s were left until expiresAt when the read started.
      cache.set(
        "s",
        { userId: "u", familyId: "f", expiresAt: clocks.wall + 10 * second },
        stampNow(),
      );
      tick(5 * second);
      stepWall(-hour); // expiresAt now looks an hour away
      tick(5 * second - 1);
      expect(cache.get("s")).toBeDefined();
      tick(1); // 10 s of real time since the read began: expired
      expect(cache.get("s")).toBeUndefined();
    });

    it("caps the life of an entry stored late by the time that was left at the read's start", () => {
      const cache = newCache({ ttlMs: 30 * second });
      const readStart = stampNow();
      tick(6 * second); // the read finishes 6 s in
      stepWall(-hour); // and the wall clock was stepped back meanwhile
      cache.set(
        "s",
        {
          userId: "u",
          familyId: "f",
          expiresAt: readStart.wallMs + 10 * second,
        },
        readStart,
      );
      tick(4 * second - 1);
      expect(cache.get("s")).toBeDefined();
      tick(1);
      expect(cache.get("s")).toBeUndefined();
    });
  });

  it("invalidates every entry of one family and leaves other families", () => {
    const cache = newCache();
    const base = { userId: "u", expiresAt: clocks.wall + hour };
    cache.set("a", { ...base, familyId: "f1" }, stampNow());
    cache.set("b", { ...base, familyId: "f1" }, stampNow());
    cache.set("c", { ...base, familyId: "f2" }, stampNow());
    const before = cache.generation;
    cache.invalidateFamily("f1");
    expect(cache.generation).toBe(before + 1);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("c")).toBeDefined();
  });
});

// A database read the test can hold open, to place a revocation inside it.
function gate<T>(): { promise: Promise<T>; release: (value: T) => void } {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, release: resolve };
}

describe("session authorizer (E2)", () => {
  const claims = { userId: "u1", sessionId: "s1" };
  const liveRow = (overrides: Partial<SessionRow> = {}): SessionRow => ({
    userId: "u1",
    familyId: "f1",
    expiresAt: new Date(clocks.wall + hour),
    revokedAt: null,
    ...overrides,
  });

  function setup(load: (sessionId: string) => Promise<SessionRow | null>) {
    const cache = newCache();
    const revocations = new InMemoryRevocationStore(7 * 24 * hour);
    const loader = vi.fn(load);
    const authorize = createSessionAuthorizer({
      cache,
      revocations,
      load: loader,
    });
    // What `markFamilyRevoked` does: mark, then drop the family's cached answers.
    const revoke = (familyId: string): symbol => {
      const owner = revocations.mark(familyId);
      cache.invalidateFamily(familyId);
      return owner;
    };
    return { cache, revocations, loader, authorize, revoke };
  }

  // A database read that takes `latencyMs` of real time (both clocks) before it answers.
  const slowRead =
    (latencyMs: number, row: () => SessionRow | null) => async () => {
      tick(latencyMs);
      return row();
    };

  it("reads the database once and answers repeats from the cache", async () => {
    const { authorize, loader } = setup(async () => liveRow());
    expect(await authorize(claims)).toBe(true);
    expect(await authorize(claims)).toBe(true);
    expect(await authorize(claims)).toBe(true);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("rejects without caching a missing, foreign, revoked, or expired session", async () => {
    const cases: (SessionRow | null)[] = [
      null,
      liveRow({ userId: "someone-else" }),
      liveRow({ revokedAt: new Date(clocks.wall - 1) }),
      liveRow({ expiresAt: new Date(clocks.wall) }),
    ];
    for (const row of cases) {
      const { authorize, cache, loader } = setup(async () => row);
      expect(await authorize(claims)).toBe(false);
      expect(await authorize(claims)).toBe(false);
      expect(cache.size).toBe(0);
      expect(loader).toHaveBeenCalledTimes(2);
    }
  });

  it("revokes at once for the process that decided it, even though the answer was cached", async () => {
    const { authorize, loader, revoke } = setup(async () => liveRow());
    expect(await authorize(claims)).toBe(true);
    revoke("f1");
    expect(await authorize(claims)).toBe(false);
    // Rejected from the registry after the read, not from the stale cache entry.
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("re-checks the registry on a cache hit, independent of cache invalidation", async () => {
    const { authorize, cache, loader, revocations } = setup(async () =>
      liveRow(),
    );
    expect(await authorize(claims)).toBe(true);
    // A revocation that reached the registry but, hypothetically, not the cache.
    revocations.mark("f1");
    expect(cache.get("s1")).toBeDefined();
    expect(await authorize(claims)).toBe(false);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("re-checks the registry after the database read when revocation lands mid-read", async () => {
    const read = gate<SessionRow>();
    const { authorize, cache, revoke } = setup(() => read.promise);
    const pending = authorize(claims);
    // The row read below still shows the session alive: the revocation is not recorded yet.
    revoke("f1");
    read.release(liveRow());
    expect(await pending).toBe(false);
    expect(cache.size).toBe(0);
  });

  it("does not remember a read that raced with an invalidation, but still answers from it", async () => {
    const read = gate<SessionRow>();
    const { authorize, cache, revoke } = setup(() => read.promise);
    const pending = authorize(claims);
    revoke("unrelated-family");
    read.release(liveRow());
    expect(await pending).toBe(true);
    expect(cache.size).toBe(0);
  });

  it("keeps a revoked family rejected after the recording write rolled back only when another attempt holds it", async () => {
    const { authorize, revocations, revoke } = setup(async () => liveRow());
    const failed = revoke("f1");
    const committed = revoke("f1");
    revocations.commit("f1", committed);
    revocations.rollback("f1", failed);
    expect(await authorize(claims)).toBe(false);
  });

  it("serves a session again after its only revocation attempt rolled back", async () => {
    const { authorize, revocations, revoke } = setup(async () => liveRow());
    const owner = revoke("f1");
    expect(await authorize(claims)).toBe(false);
    revocations.rollback("f1", owner);
    expect(await authorize(claims)).toBe(true);
  });

  it("stops answering true the moment the session's own expiry passes, inside the TTL", async () => {
    const expiresAt = new Date(clocks.wall + 5 * second);
    const { authorize, loader } = setup(async () => liveRow({ expiresAt }));
    expect(await authorize(claims)).toBe(true);
    tick(5 * second - 1);
    expect(await authorize(claims)).toBe(true);
    expect(loader).toHaveBeenCalledTimes(1);
    tick(1);
    expect(await authorize(claims)).toBe(false);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("expires while the database read is in flight", async () => {
    const read = gate<SessionRow>();
    const { authorize, cache } = setup(() => read.promise);
    const pending = authorize(claims);
    read.release(liveRow({ expiresAt: new Date(clocks.wall + 5 * second) }));
    tick(5 * second);
    expect(await pending).toBe(false);
    expect(cache.size).toBe(0);
  });

  it("re-reads after the TTL so a change made outside this process shows within 30 seconds", async () => {
    let row: SessionRow | null = liveRow();
    const { authorize, loader } = setup(async () => row);
    expect(await authorize(claims)).toBe(true);
    row = liveRow({ revokedAt: new Date(clocks.wall) });
    tick(maxSessionCacheTtlMs - 1);
    expect(await authorize(claims)).toBe(true);
    tick(1);
    expect(await authorize(claims)).toBe(false);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("allows a read that finished just inside the budget, but only for what is left of it", async () => {
    const { authorize, loader } = setup(
      slowRead(maxSessionCacheTtlMs - 1, () => liveRow()),
    );
    expect(await authorize(claims)).toBe(true);
    // 29.999 s after the read began, 1 ms of the budget is left; not a fresh 30 s.
    expect(await authorize(claims)).toBe(true);
    expect(loader).toHaveBeenCalledTimes(1);
    tick(1);
    expect(await authorize(claims)).toBe(true);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("fails closed when the read used up the whole budget, and stores nothing", async () => {
    const { authorize, cache, loader } = setup(
      slowRead(maxSessionCacheTtlMs, () => liveRow()),
    );
    await expect(authorize(claims)).rejects.toBeInstanceOf(
      SessionCheckUnavailableError,
    );
    expect(cache.size).toBe(0);
    // No retry inside the request: one read, then the error.
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("reports how old the refused answer was", async () => {
    const { authorize } = setup(slowRead(45 * second, () => liveRow()));
    await expect(authorize(claims)).rejects.toMatchObject({
      ageMs: 45 * second,
    });
  });

  it("keeps refusing a slow read's negative answer as an ordinary denial", async () => {
    for (const row of [
      null,
      liveRow({ userId: "someone-else" }),
      liveRow({ revokedAt: new Date(clocks.wall) }),
    ]) {
      const { authorize, cache } = setup(
        slowRead(maxSessionCacheTtlMs * 2, () => row),
      );
      expect(await authorize(claims)).toBe(false);
      expect(cache.size).toBe(0);
    }
  });

  it("denies a slow read whose session expired or was revoked while it ran", async () => {
    const { authorize, revoke } = setup(async () => {
      tick(40 * second);
      revoke("f1");
      return liveRow({ expiresAt: new Date(clocks.wall + hour) });
    });
    expect(await authorize(claims)).toBe(false);
    const expiresAt = new Date(clocks.wall + 10 * second);
    const expiring = setup(slowRead(40 * second, () => liveRow({ expiresAt })));
    // The row expires 10 s after the read began; the read ends 40 s in: expired, not stale.
    expect(await expiring.authorize(claims)).toBe(false);
  });

  it("recovers on the next request after a refused slow read", async () => {
    let latency = maxSessionCacheTtlMs;
    const { authorize, cache, loader } = setup(async () => {
      tick(latency);
      return liveRow();
    });
    await expect(authorize(claims)).rejects.toBeInstanceOf(
      SessionCheckUnavailableError,
    );
    latency = 5;
    expect(await authorize(claims)).toBe(true);
    expect(cache.size).toBe(1);
    expect(await authorize(claims)).toBe(true);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("lets a failed read through to the caller instead of answering from the cache", async () => {
    let fail = false;
    const { authorize } = setup(async () => {
      if (fail) throw new Error("database down");
      return liveRow();
    });
    expect(await authorize(claims)).toBe(true);
    tick(maxSessionCacheTtlMs); // the entry has aged out
    fail = true;
    await expect(authorize(claims)).rejects.toThrow("database down");
  });

  describe("wall-clock steps during a lookup", () => {
    // Fixed before any step, so a stepped clock cannot move the session's own expiry.
    let farExpiry: Date;
    beforeEach(() => {
      farExpiry = new Date(clocks.wall + 24 * hour);
    });

    // A read of `monoMs` of real time during which the wall clock advanced `wallMs` instead.
    const driftingRead =
      (monoMs: number, wallMs: number, row: () => SessionRow | null) =>
      async () => {
        clocks.mono += monoMs;
        clocks.wall += wallMs;
        return row();
      };

    it("refuses a read that took 30 real seconds although the wall clock stepped back during it", async () => {
      // Wall time at the end is EARLIER than at the start: the wall age is negative.
      const { authorize, cache } = setup(
        driftingRead(maxSessionCacheTtlMs, -hour, () =>
          liveRow({ expiresAt: farExpiry }),
        ),
      );
      await expect(authorize(claims)).rejects.toBeInstanceOf(
        SessionCheckUnavailableError,
      );
      expect(cache.size).toBe(0);
    });

    it("refuses a read that took 30 real seconds although the wall clock advanced only 5 s", async () => {
      // Never earlier than the start, but delayed: wall elapsed 5 s, real elapsed 30 s.
      const { authorize, cache } = setup(
        driftingRead(maxSessionCacheTtlMs, 5 * second, () =>
          liveRow({ expiresAt: farExpiry }),
        ),
      );
      await expect(authorize(claims)).rejects.toBeInstanceOf(
        SessionCheckUnavailableError,
      );
      expect(cache.size).toBe(0);
    });

    it("does not refuse a quick read because the wall clock jumped forward by an hour", async () => {
      const { authorize } = setup(
        driftingRead(50, hour, () =>
          liveRow({ expiresAt: new Date(clocks.wall + 3 * hour) }),
        ),
      );
      expect(await authorize(claims)).toBe(true);
    });

    it("stores a timely read for the monotonic rest of the budget even if the wall clock stepped back", async () => {
      const { authorize, cache } = setup(
        driftingRead(10 * second, -hour, () =>
          liveRow({ expiresAt: farExpiry }),
        ),
      );
      expect(await authorize(claims)).toBe(true);
      clocks.mono += 20 * second - 1;
      expect(cache.get(claims.sessionId)).toBeDefined();
      clocks.mono += 1;
      expect(cache.get(claims.sessionId)).toBeUndefined();
    });

    it("denies a session that expired in real time during the read although the stepped-back wall clock still shows it alive", async () => {
      const expiresAt = new Date(clocks.wall + 10 * second);
      // 12 s of real time pass, the wall clock is stepped back an hour: expiresAt looks far away.
      const { authorize, cache } = setup(
        driftingRead(12 * second, -hour, () => liveRow({ expiresAt })),
      );
      expect(await authorize(claims)).toBe(false);
      expect(cache.size).toBe(0);
    });

    it("keeps the absolute expiry on the wall clock: a session past expiresAt is denied", async () => {
      const expiresAt = new Date(clocks.wall + 10 * second);
      const { authorize } = setup(
        driftingRead(second, 10 * second, () => liveRow({ expiresAt })),
      );
      // Only 1 s of real time passed, but the wall clock is now past expiresAt.
      expect(await authorize(claims)).toBe(false);
    });

    it("serves a hit for at most 30 real seconds whatever the wall clock does in between", async () => {
      const { authorize, loader } = setup(async () =>
        liveRow({ expiresAt: farExpiry }),
      );
      expect(await authorize(claims)).toBe(true);
      tick(10 * second);
      stepWall(-hour);
      tick(10 * second);
      expect(await authorize(claims)).toBe(true);
      expect(loader).toHaveBeenCalledTimes(1);
      tick(10 * second); // 30 real seconds since the read began
      expect(await authorize(claims)).toBe(true);
      expect(loader).toHaveBeenCalledTimes(2);
    });
  });

  it("never allows a request on a read that took the whole budget, under random latencies and wall steps", async () => {
    let seed = 0x51f15e;
    const random = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    for (let round = 0; round < 500; round += 1) {
      clocks.mono = 5_000;
      clocks.wall = 1_700_000_000_000;
      const latency = Math.floor(random() * 2 * maxSessionCacheTtlMs);
      // Whatever the wall clock does during the read: back, slow, normal, or forward.
      const wallDelta = [-hour, 0, latency / 3, latency, hour][
        Math.floor(random() * 5)
      ]!;
      const expiresAt = new Date(clocks.wall + 24 * hour);
      const { authorize, cache } = setup(async () => {
        clocks.mono += latency;
        clocks.wall += wallDelta;
        return liveRow({ expiresAt });
      });
      const startedAt = clocks.mono;
      let allowed: boolean | "refused";
      try {
        allowed = await authorize(claims);
      } catch (error) {
        expect(error).toBeInstanceOf(SessionCheckUnavailableError);
        allowed = "refused";
      }
      // Allowed exactly when the read left some of the budget, refused otherwise.
      expect(allowed).toBe(latency < maxSessionCacheTtlMs ? true : "refused");
      if (allowed === true) {
        // The entry dies when the monotonic budget measured from the read's start runs out,
        // whatever the wall clock does afterwards.
        clocks.mono = startedAt + maxSessionCacheTtlMs - 1;
        clocks.wall -= hour;
        expect(cache.get(claims.sessionId)).toBeDefined();
        clocks.mono = startedAt + maxSessionCacheTtlMs;
        expect(cache.get(claims.sessionId)).toBeUndefined();
      } else {
        expect(cache.size).toBe(0);
      }
    }
  });

  it("never answers true after a revocation was decided, whatever order requests, reads and the revocation interleave", async () => {
    // Property: once `revoke` has returned, no authorize call that starts later, and none whose
    // read is still in flight, may resolve true. Interleavings are drawn from a seeded PRNG.
    let seed = 0x2f6e2b1;
    const random = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    for (let round = 0; round < 300; round += 1) {
      const gates = Array.from({ length: 4 }, () => gate<SessionRow>());
      let nextGate = 0;
      let finalCheck = false;
      const { authorize, revoke } = setup(() =>
        finalCheck ? Promise.resolve(liveRow()) : gates[nextGate++]!.promise,
      );
      const results: { startedAfterRevoke: boolean; answer: boolean }[] = [];
      const started: Promise<void>[] = [];
      let revoked = false;
      const start = (): void => {
        const startedAfterRevoke = revoked;
        started.push(
          authorize(claims).then((answer) => {
            results.push({ startedAfterRevoke, answer });
          }),
        );
      };
      const steps = [
        ...Array.from({ length: 4 }, () => start),
        () => {
          revoke("f1");
          revoked = true;
        },
      ];
      // Shuffle the order of starts and the revocation.
      for (let i = steps.length - 1; i > 0; i -= 1) {
        const j = Math.floor(random() * (i + 1));
        [steps[i], steps[j]] = [steps[j]!, steps[i]!];
      }
      const released: number[] = [];
      for (const step of steps) {
        step();
        // Release a random earlier read between steps.
        const pendingReads = nextGate - released.length;
        if (pendingReads > 0 && random() < 0.5) {
          const index = [...Array(nextGate).keys()].find(
            (i) => !released.includes(i),
          );
          if (index !== undefined) {
            released.push(index);
            gates[index]!.release(liveRow());
            await Promise.resolve();
          }
        }
      }
      for (let i = 0; i < nextGate; i += 1)
        if (!released.includes(i)) gates[i]!.release(liveRow());
      await Promise.all(started);
      for (const { startedAfterRevoke, answer } of results) {
        if (startedAfterRevoke) expect(answer).toBe(false);
      }
      // Whatever happened above, the family stays rejected afterwards.
      finalCheck = true;
      expect(await authorize(claims)).toBe(false);
    }
  });
});
