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
//   - Expiry: an entry never outlives the session's own `expiresAt`, which is compared against
//     the current clock on every hit, so a TTL that is longer than the time left changes nothing.
//   - Staleness budget: an answer is at most `ttlMs` (never more than 30 s) old, and its age is
//     counted from the moment its database read STARTED, not from when it finished. A slow read
//     therefore leaves its entry less life, never a fresh TTL. A read that used up the whole
//     budget is not used to let the request through at all: the check fails closed with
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
// Looked up on every call so fake timers that replace Date.now are honoured.
const systemClock: Clock = () => Date.now();

// What is kept of a live session row.
export type CachedSession = {
  userId: string;
  familyId: string;
  // Milliseconds since epoch.
  expiresAt: number;
};
// `readAt` is when the database read that produced the entry started.
type Entry = CachedSession & { readAt: number };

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
  private readonly now: Clock;
  private epoch = 0;

  constructor(
    options: { ttlMs?: number; maxEntries?: number; now?: Clock } = {},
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
    this.now = options.now ?? systemClock;
  }

  // How old an answer may be, counted from the start of its database read.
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

  get(sessionId: string): CachedSession | undefined {
    const entry = this.entries.get(sessionId);
    if (!entry) return undefined;
    const now = this.now();
    if (
      now - entry.readAt >= this.ttl ||
      // The clock moved back past the read: the age cannot be trusted, so the entry is not.
      now < entry.readAt ||
      entry.expiresAt <= now
    ) {
      this.entries.delete(sessionId);
      return undefined;
    }
    this.entries.delete(sessionId);
    this.entries.set(sessionId, entry);
    return entry;
  }

  // `readStartedAt` is when the database read of this session began. The entry lives until
  // `readStartedAt + ttl`, whenever the read finished; a read that took the whole TTL stores
  // nothing.
  set(sessionId: string, session: CachedSession, readStartedAt: number): void {
    const now = this.now();
    // Never later than now, so a clock that stepped back cannot stretch the entry's life.
    const readAt = Math.min(readStartedAt, now);
    if (now - readAt >= this.ttl || session.expiresAt <= now) return;
    this.entries.delete(sessionId);
    this.entries.set(sessionId, { ...session, readAt });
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
  cache: SessionCache;
  revocations: Pick<RevocationStore, "isRevoked">;
  load: (sessionId: string) => Promise<SessionRow | null>;
  now?: Clock;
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
  now = systemClock,
}: SessionAuthorizerDeps): (claims: {
  userId: string;
  sessionId: string;
}) => Promise<boolean> {
  return async ({ userId, sessionId }) => {
    const hit = cache.get(sessionId);
    if (hit)
      // Re-checked on every hit: the registry (revocation decided since the entry was stored)
      // and, in `cache.get`, the entry's age since its read started and the session's expiry.
      return hit.userId === userId && !revocations.isRevoked(hit.familyId);
    const startedAt = now();
    const generation = cache.generation;
    const row = await load(sessionId);
    const finishedAt = now();
    if (
      !row ||
      row.userId !== userId ||
      row.revokedAt ||
      row.expiresAt.getTime() <= finishedAt ||
      // A revocation decided while the read was in flight: the row may predate it.
      revocations.isRevoked(row.familyId)
    )
      return false;
    // Only a positive answer needs to be fresh. The window is measured from the read's start
    // (the row reflects the database somewhere inside it); a read that took the whole budget, or
    // a clock that jumped, is refused instead of being allowed on an answer this old.
    const ageMs = finishedAt - startedAt;
    if (ageMs >= cache.ttlMs || ageMs < 0)
      throw new SessionCheckUnavailableError(ageMs);
    // An invalidation that happened during the read (any family) means the row may be stale:
    // answer from it, as the database would have, but do not remember it.
    if (cache.generation === generation)
      cache.set(
        sessionId,
        {
          userId: row.userId,
          familyId: row.familyId,
          expiresAt: row.expiresAt.getTime(),
        },
        startedAt,
      );
    return true;
  };
}
