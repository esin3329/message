import type { RevocationStore } from "./revocationStore.js";

// E2: REST authentication reads the `Session` row only when the answer is not cached. The cache
// is a bounded TTL/LRU map of sessions that were live when read. It may only ever make a request
// pass that the database would also pass, so every way a session can stop being valid is
// checked on top of it:
//   - Revocation decided by this process: the revocation registry is consulted on EVERY answer
//     (cache hit, and again after a database read finishes), and the cache entries of a family
//     are dropped the moment its revocation is marked, before the recording write (see
//     `invalidateFamily`, called from `markFamilyRevoked`). A read that was already in flight
//     when the mark landed is rejected by the post-read registry check and is never cached.
//   - Two clocks, two jobs. Durations (the 30 s TTL, the staleness budget of a database read)
//     are measured on a MONOTONIC clock (`performance.now()`), which wall-clock steps (NTP, a
//     resumed VM, a manual change) cannot move, so no step can stretch an entry's life or shrink
//     a read's measured age. The session's absolute expiry (`Session.expiresAt`) is a wall-clock
//     instant and is compared with the WALL clock on every hit and after every read. Both are
//     injectable (`monotonic`, `wallClock`) for tests.
//   - Expiry: an entry never outlives the session's own `expiresAt`. Besides the wall comparison
//     (which also catches a wall clock that jumped forward), the entry's monotonic deadline is
//     capped at the time that was left until `expiresAt` when the read started, so a wall clock
//     that was later stepped BACK cannot keep an expired session alive.
//   - Staleness budget: an answer is at most `ttlMs` (never more than 30 s) old, counted on the
//     monotonic clock from the moment its database read STARTED, not from when it finished. A
//     slow read therefore leaves its entry less life, never a fresh TTL. A read that used up the
//     whole budget is not used to let the request through at all: the check fails closed with
//     `SessionCheckUnavailableError` (the middleware answers 503) and nothing is stored. There is
//     no re-read inside the request; under load a retry would only add to the load, and the
//     client's own retry is the bounded second attempt. A negative answer (revoked, expired,
//     unknown, foreign) is final however old it is: refusing is always safe.
// What the cache does NOT see is a change made outside this process (another instance, a manual
// SQL update): that takes up to `ttlMs` to show. This is the weakening E2 accepts, and the reason
// the cache assumes the single-process premise documented in H1. With more than one instance the
// registry would have to be shared (RevocationStore) or the cache switched off before scaling.
//
// Socket handshake, setup, send, and `auth:refresh` deliberately do NOT use this cache: they sit
// on the E1 revocation boundary and keep reading the database inside their own checks.

export const maxSessionCacheTtlMs = 30_000;
export const defaultSessionCacheMaxEntries = 5_000;

export type Clock = () => number;
// Both are looked up on every call so fake timers that replace them are honoured.
const systemWallClock: Clock = () => Date.now();
const systemMonotonicClock: Clock = () => performance.now();

// What is kept of a live session row.
export type CachedSession = {
  userId: string;
  familyId: string;
  // Wall-clock milliseconds since epoch (`Session.expiresAt`).
  expiresAt: number;
};
// Both clocks read at the same moment: the start of a database read.
export type ClockStamp = { monoMs: number; wallMs: number };
// `monoDeadline` is the monotonic instant the entry stops being served: the read's start plus
// the TTL, or plus the time that was left until `expiresAt` at that start if that is less.
type Entry = CachedSession & { monoDeadline: number };

// The session row could not be confirmed inside the staleness budget. Transient: the request is
// refused (fail closed) and a later request reads again.
export class SessionCheckUnavailableError extends Error {
  constructor(readonly ageMs: number) {
    super("session lookup exceeded its staleness budget");
    this.name = "SessionCheckUnavailableError";
  }
}

export class SessionCache {
  // Map insertion order is the recency order: the first key is the least recently used.
  private readonly entries = new Map<string, Entry>();
  private readonly ttl: number;
  private readonly maxEntries: number;
  private readonly monotonic: Clock;
  private readonly wall: Clock;
  private epoch = 0;

  constructor(
    options: {
      ttlMs?: number;
      maxEntries?: number;
      // Durations: TTL and the staleness budget. Must never go backwards.
      monotonic?: Clock;
      // Absolute instants: compared with `Session.expiresAt`.
      wallClock?: Clock;
    } = {},
  ) {
    const ttlMs = options.ttlMs ?? maxSessionCacheTtlMs;
    if (!(ttlMs > 0 && ttlMs <= maxSessionCacheTtlMs))
      throw new RangeError(
        `session cache TTL must be in (0, ${maxSessionCacheTtlMs}] ms`,
      );
    const maxEntries = options.maxEntries ?? defaultSessionCacheMaxEntries;
    if (!Number.isInteger(maxEntries) || maxEntries < 1)
      throw new RangeError("session cache needs room for at least one entry");
    this.ttl = ttlMs;
    this.maxEntries = maxEntries;
    this.monotonic = options.monotonic ?? systemMonotonicClock;
    this.wall = options.wallClock ?? systemWallClock;
  }

  // How old an answer may be (monotonic time since its read started).
  get ttlMs(): number {
    return this.ttl;
  }

  // Counts invalidations. A loader that started before an invalidation must not store what it
  // read (see `createSessionAuthorizer`).
  get generation(): number {
    return this.epoch;
  }

  get size(): number {
    return this.entries.size;
  }

  // Both clocks, read together. A database read takes one before it starts and one after.
  stamp(): ClockStamp {
    return { monoMs: this.monotonic(), wallMs: this.wall() };
  }

  get(sessionId: string): CachedSession | undefined {
    const entry = this.entries.get(sessionId);
    if (!entry) return undefined;
    if (
      this.monotonic() >= entry.monoDeadline ||
      // The absolute expiry, on the wall clock; a wall clock that jumped forward ends it early.
      entry.expiresAt <= this.wall()
    ) {
      this.entries.delete(sessionId);
      return undefined;
    }
    this.entries.delete(sessionId);
    this.entries.set(sessionId, entry);
    return entry;
  }

  // `readStart` is the stamp taken before the database read of this session began. The entry
  // lives (monotonic time) until `readStart + min(ttl, time left until expiresAt at that
  // start)`, whenever the read finished; a read that took all of that stores nothing.
  set(sessionId: string, session: CachedSession, readStart: ClockStamp): void {
    const life = Math.min(this.ttl, session.expiresAt - readStart.wallMs);
    const monoDeadline = readStart.monoMs + life;
    if (this.monotonic() >= monoDeadline || session.expiresAt <= this.wall())
      return;
    this.entries.delete(sessionId);
    this.entries.set(sessionId, { ...session, monoDeadline });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }

  // Drops every entry of the family. Revocations are rare, so a scan of the bounded map is
  // cheaper than keeping a second index consistent with eviction and expiry.
  invalidateFamily(familyId: string): void {
    this.epoch += 1;
    for (const [sessionId, entry] of this.entries)
      if (entry.familyId === familyId) this.entries.delete(sessionId);
  }

  clear(): void {
    this.epoch += 1;
    this.entries.clear();
  }
}

// The session row as the database holds it.
export type SessionRow = {
  userId: string;
  familyId: string;
  expiresAt: Date;
  revokedAt: Date | null;
};

export type SessionAuthorizerDeps = {
  // Also the source of both clocks, so cache and authorizer can never disagree about time.
  cache: SessionCache;
  revocations: Pick<RevocationStore, "isRevoked">;
  load: (sessionId: string) => Promise<SessionRow | null>;
};

// Answers "is this verified access token's session alive right now?". The only await is the
// database read; everything after it (age, revocation re-check, expiry, caching) runs in one
// synchronous step, so a revocation decided before that step is always honoured. Throws
// `SessionCheckUnavailableError` when the read finished too late to vouch for the session; any
// error of the read itself propagates, so a database failure never lets a request through.
export function createSessionAuthorizer({
  cache,
  revocations,
  load,
}: SessionAuthorizerDeps): (claims: {
  userId: string;
  sessionId: string;
}) => Promise<boolean> {
  return async ({ userId, sessionId }) => {
    const hit = cache.get(sessionId);
    if (hit)
      // Re-checked on every hit: the registry (revocation decided since the entry was stored)
      // and, in `cache.get`, the entry's monotonic deadline and the session's wall-clock expiry.
      return hit.userId === userId && !revocations.isRevoked(hit.familyId);
    const start = cache.stamp();
    const generation = cache.generation;
    const row = await load(sessionId);
    const end = cache.stamp();
    const ageMs = end.monoMs - start.monoMs;
    const expiresAt = row?.expiresAt.getTime() ?? 0;
    if (
      !row ||
      row.userId !== userId ||
      row.revokedAt ||
      expiresAt <= end.wallMs ||
      // The same expiry measured on the monotonic clock: if at least as much real time passed
      // as was left when the read began, the session has expired, even if the wall clock was
      // stepped back in the meantime.
      ageMs >= expiresAt - start.wallMs ||
      // A revocation decided while the read was in flight: the row may predate it.
      revocations.isRevoked(row.familyId)
    )
      return false;
    // Only a positive answer needs to be fresh. A read that took the whole budget is refused
    // instead of being allowed on an answer this old.
    if (ageMs >= cache.ttlMs) throw new SessionCheckUnavailableError(ageMs);
    // An invalidation that happened during the read (any family) means the row may be stale:
    // answer from it, as the database would have, but do not remember it.
    if (cache.generation === generation)
      cache.set(
        sessionId,
        { userId: row.userId, familyId: row.familyId, expiresAt },
        start,
      );
    return true;
  };
}
