import { afterEach, describe, expect, it, vi } from "vitest";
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

describe("SessionCache (E2)", () => {
  let clock = 1_000_000;
  const now = (): number => clock;
  afterEach(() => {
    clock = 1_000_000;
  });

  it("refuses a TTL above 30 seconds or below one millisecond", () => {
    expect(() => new SessionCache({ ttlMs: maxSessionCacheTtlMs + 1 })).toThrow(
      RangeError,
    );
    expect(() => new SessionCache({ ttlMs: 0 })).toThrow(RangeError);
    expect(() => new SessionCache({ maxEntries: 0 })).toThrow(RangeError);
    expect(new SessionCache().get("none")).toBeUndefined();
  });

  it("drops an entry once its TTL has passed", () => {
    const cache = new SessionCache({ ttlMs: 10 * second, now });
    cache.set(
      "s",
      { userId: "u", familyId: "f", expiresAt: clock + hour },
      clock,
    );
    clock += 10 * second - 1;
    expect(cache.get("s")).toBeDefined();
    // The hit above does not extend the TTL: it is measured from the database read.
    clock += 1;
    expect(cache.get("s")).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it("never serves a session past its own expiry, even inside the TTL", () => {
    const cache = new SessionCache({ ttlMs: 30 * second, now });
    cache.set(
      "s",
      { userId: "u", familyId: "f", expiresAt: clock + 5 * second },
      clock,
    );
    clock += 5 * second - 1;
    expect(cache.get("s")).toBeDefined();
    clock += 1;
    expect(cache.get("s")).toBeUndefined();
  });

  it("does not store a session that has already expired", () => {
    const cache = new SessionCache({ now });
    cache.set("s", { userId: "u", familyId: "f", expiresAt: clock }, clock);
    expect(cache.size).toBe(0);
  });

  it("evicts the least recently used entry beyond its bound", () => {
    const cache = new SessionCache({ maxEntries: 2, now });
    const live = { userId: "u", familyId: "f", expiresAt: clock + hour };
    cache.set("a", live, clock);
    cache.set("b", live, clock);
    expect(cache.get("a")).toBeDefined();
    cache.set("c", live, clock);
    expect(cache.size).toBe(2);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBeDefined();
    expect(cache.get("c")).toBeDefined();
  });

  it("counts an entry's age from the start of its read, never from when the read finished", () => {
    const cache = new SessionCache({ ttlMs: 30 * second, now });
    const readStartedAt = clock;
    clock += 29 * second; // a slow read finishes
    cache.set(
      "s",
      { userId: "u", familyId: "f", expiresAt: clock + hour },
      readStartedAt,
    );
    clock += second - 1;
    expect(cache.get("s")).toBeDefined();
    clock += 1; // 30 s after the read began, not 30 s after it finished
    expect(cache.get("s")).toBeUndefined();
  });

  it("stores nothing for a read that took the whole TTL", () => {
    const cache = new SessionCache({ ttlMs: 30 * second, now });
    const readStartedAt = clock;
    clock += 30 * second;
    cache.set(
      "s",
      { userId: "u", familyId: "f", expiresAt: clock + hour },
      readStartedAt,
    );
    expect(cache.size).toBe(0);
  });

  it("does not let a clock that stepped back stretch an entry's life", () => {
    const cache = new SessionCache({ ttlMs: 30 * second, now });
    // A read that is stamped in the future (the clock stepped back since) is aged from now.
    cache.set(
      "s",
      { userId: "u", familyId: "f", expiresAt: clock + hour },
      clock + hour,
    );
    clock += 30 * second;
    expect(cache.get("s")).toBeUndefined();
    // An entry stored before the clock stepped back is dropped, not kept for the extra hour.
    cache.set(
      "t",
      { userId: "u", familyId: "f", expiresAt: clock + hour },
      clock,
    );
    clock -= 10 * second;
    expect(cache.get("t")).toBeUndefined();
  });

  it("invalidates every entry of one family and leaves other families", () => {
    const cache = new SessionCache({ now });
    const base = { userId: "u", expiresAt: clock + hour };
    cache.set("a", { ...base, familyId: "f1" }, clock);
    cache.set("b", { ...base, familyId: "f1" }, clock);
    cache.set("c", { ...base, familyId: "f2" }, clock);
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
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe("session authorizer (E2)", () => {
  let clock = 1_000_000;
  const now = (): number => clock;
  const claims = { userId: "u1", sessionId: "s1" };
  const liveRow = (overrides: Partial<SessionRow> = {}): SessionRow => ({
    userId: "u1",
    familyId: "f1",
    expiresAt: new Date(clock + hour),
    revokedAt: null,
    ...overrides,
  });

  function setup(load: (sessionId: string) => Promise<SessionRow | null>) {
    const cache = new SessionCache({ now });
    const revocations = new InMemoryRevocationStore(7 * 24 * hour);
    const loader = vi.fn(load);
    const authorize = createSessionAuthorizer({
      cache,
      revocations,
      load: loader,
      now,
    });
    // What `markFamilyRevoked` does: mark, then drop the family's cached answers.
    const revoke = (familyId: string): symbol => {
      const owner = revocations.mark(familyId);
      cache.invalidateFamily(familyId);
      return owner;
    };
    return { cache, revocations, loader, authorize, revoke };
  }

  afterEach(() => {
    clock = 1_000_000;
  });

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
      liveRow({ revokedAt: new Date(clock - 1) }),
      liveRow({ expiresAt: new Date(clock) }),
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
    const expiresAt = new Date(clock + 5 * second);
    const { authorize, loader } = setup(async () => liveRow({ expiresAt }));
    expect(await authorize(claims)).toBe(true);
    clock += 5 * second - 1;
    expect(await authorize(claims)).toBe(true);
    expect(loader).toHaveBeenCalledTimes(1);
    clock += 1;
    expect(await authorize(claims)).toBe(false);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("expires while the database read is in flight", async () => {
    const read = gate<SessionRow>();
    const { authorize, cache } = setup(() => read.promise);
    const pending = authorize(claims);
    read.release(liveRow({ expiresAt: new Date(clock + 5 * second) }));
    clock += 5 * second;
    expect(await pending).toBe(false);
    expect(cache.size).toBe(0);
  });

  it("re-reads after the TTL so a change made outside this process shows within 30 seconds", async () => {
    let row: SessionRow | null = liveRow();
    const { authorize, loader } = setup(async () => row);
    expect(await authorize(claims)).toBe(true);
    row = liveRow({ revokedAt: new Date(clock) });
    clock += maxSessionCacheTtlMs - 1;
    expect(await authorize(claims)).toBe(true);
    clock += 1;
    expect(await authorize(claims)).toBe(false);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  // A database read that takes `latencyMs` of (synthetic) time.
  const slowRead =
    (latencyMs: number, row: () => SessionRow | null) => async () => {
      clock += latencyMs;
      return row();
    };

  it("allows a read that finished just inside the budget, but only for what is left of it", async () => {
    const { authorize, loader } = setup(
      slowRead(maxSessionCacheTtlMs - 1, () => liveRow()),
    );
    expect(await authorize(claims)).toBe(true);
    // 29.999 s after the read began, 1 ms of the budget is left; not a fresh 30 s.
    expect(await authorize(claims)).toBe(true);
    expect(loader).toHaveBeenCalledTimes(1);
    clock += 1;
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
      liveRow({ revokedAt: new Date(clock) }),
    ]) {
      const { authorize, cache } = setup(
        slowRead(maxSessionCacheTtlMs * 2, () => row),
      );
      expect(await authorize(claims)).toBe(false);
      expect(cache.size).toBe(0);
      clock = 1_000_000;
    }
  });

  it("denies a slow read whose session expired or was revoked while it ran", async () => {
    const { authorize, revoke } = setup(async () => {
      clock += 40 * second;
      revoke("f1");
      return liveRow({ expiresAt: new Date(clock + hour) });
    });
    expect(await authorize(claims)).toBe(false);
    clock = 1_000_000;
    const expiresAt = new Date(clock + 10 * second);
    const expiring = setup(slowRead(40 * second, () => liveRow({ expiresAt })));
    // The row expires 10 s after the read began; the read ends 40 s in: expired, not stale.
    expect(await expiring.authorize(claims)).toBe(false);
  });

  it("recovers on the next request after a refused slow read", async () => {
    let latency = maxSessionCacheTtlMs;
    const { authorize, cache, loader } = setup(async () => {
      clock += latency;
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
    clock += maxSessionCacheTtlMs; // the entry has aged out
    fail = true;
    await expect(authorize(claims)).rejects.toThrow("database down");
  });

  it("never allows a request on a read that took the whole budget, under random latencies", async () => {
    let seed = 0x51f15e;
    const random = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    for (let round = 0; round < 500; round += 1) {
      clock = 1_000_000;
      const latency = Math.floor(random() * 2 * maxSessionCacheTtlMs);
      const { authorize, cache } = setup(slowRead(latency, () => liveRow()));
      const startedAt = clock;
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
        // The entry dies when the budget measured from the read's start runs out.
        clock = startedAt + maxSessionCacheTtlMs - 1;
        expect(cache.get(claims.sessionId)).toBeDefined();
        clock = startedAt + maxSessionCacheTtlMs;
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
