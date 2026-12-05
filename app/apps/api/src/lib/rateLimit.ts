import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context, Env, MiddlewareHandler } from "hono";
import { MemoryStore, type Store } from "hono-rate-limiter";
import { errorBody } from "./errors.js";

// D1: in-memory abuse limits. State lives in this process only (one API instance), so a restart
// forgives everyone; that is acceptable for abuse control and keeps the service dependency-free.
// Every store is bounded: idle entries are swept periodically and a hard key cap evicts the
// oldest entry, so an attacker rotating keys cannot grow memory without limit. H1 puts the whole
// set behind `RateLimitStore` (bottom of this file).

export type Clock = () => number;
// Looked up on every call so fake timers that replace Date.now are honored.
const systemClock: Clock = () => Date.now();

export type Decision =
  { allowed: true } | { allowed: false; retryAfterMs: number };
const allowed: Decision = { allowed: true };

const defaultMaxKeys = 10_000;
const sweepIntervalMs = 60_000;
// Float refill arithmetic must not turn an exact whole token into a rejection.
const epsilon = 1e-9;

class BoundedStore<T> {
  private readonly entries = new Map<string, T>();
  private lastSweep = 0;

  constructor(
    private readonly maxKeys: number,
    private readonly isIdle: (entry: T, now: number) => boolean,
  ) {}

  get(key: string): T | undefined {
    return this.entries.get(key);
  }

  // Re-inserting moves the key to the end, so the first key is always the least recently used.
  set(key: string, entry: T, now: number): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.prune(now);
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  get size(): number {
    return this.entries.size;
  }

  private prune(now: number): void {
    if (now - this.lastSweep >= sweepIntervalMs || now < this.lastSweep) {
      this.lastSweep = now;
      for (const [key, entry] of this.entries)
        if (this.isIdle(entry, now)) this.entries.delete(key);
    }
    while (this.entries.size > this.maxKeys) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }
}

type LimiterOptions = { now?: Clock; maxKeys?: number };

// Token bucket: `capacity` bounds an instantaneous burst, `refillPerSecond` bounds sustained
// throughput. Tokens are fractional so the refill is exact between calls.
type Bucket = { tokens: number; updatedAt: number };
export class TokenBucket {
  private readonly buckets: BoundedStore<Bucket>;
  private readonly now: Clock;

  constructor(
    private readonly options: LimiterOptions & {
      capacity: number;
      refillPerSecond: number;
    },
  ) {
    this.now = options.now ?? systemClock;
    this.buckets = new BoundedStore(
      options.maxKeys ?? defaultMaxKeys,
      (bucket, now) => this.refilled(bucket, now) >= options.capacity,
    );
  }

  consume(key: string): Decision {
    const now = this.now();
    const existing = this.buckets.get(key);
    const tokens = existing
      ? this.refilled(existing, now)
      : this.options.capacity;
    if (tokens >= 1 - epsilon) {
      this.buckets.set(
        key,
        { tokens: Math.max(0, tokens - 1), updatedAt: now },
        now,
      );
      return allowed;
    }
    return {
      allowed: false,
      retryAfterMs: Math.ceil(
        ((1 - tokens) / this.options.refillPerSecond) * 1000,
      ),
    };
  }

  get size(): number {
    return this.buckets.size;
  }

  private refilled(bucket: Bucket, now: number): number {
    const elapsedSeconds = Math.max(0, now - bucket.updatedAt) / 1000;
    return Math.min(
      this.options.capacity,
      bucket.tokens + elapsedSeconds * this.options.refillPerSecond,
    );
  }
}

// Sliding-window log: at most `limit` accepted hits in any `windowMs` span. Rejected hits are not
// recorded, so hammering a full window never extends it.
export class SlidingWindowLimiter {
  private readonly hits: BoundedStore<number[]>;
  private readonly now: Clock;

  constructor(
    private readonly options: LimiterOptions & {
      limit: number;
      windowMs: number;
    },
  ) {
    this.now = options.now ?? systemClock;
    this.hits = new BoundedStore(
      options.maxKeys ?? defaultMaxKeys,
      (timestamps, now) => this.live(timestamps, now).length === 0,
    );
  }

  hit(key: string): Decision {
    const now = this.now();
    const timestamps = this.live(this.hits.get(key) ?? [], now);
    if (timestamps.length >= this.options.limit) {
      return {
        allowed: false,
        retryAfterMs: Math.max(1, timestamps[0]! + this.options.windowMs - now),
      };
    }
    timestamps.push(now);
    this.hits.set(key, timestamps, now);
    return allowed;
  }

  get size(): number {
    return this.hits.size;
  }

  private live(timestamps: number[], now: number): number[] {
    const cutoff = now - this.options.windowMs;
    return timestamps.filter((timestamp) => timestamp > cutoff);
  }
}

// Failed-login accounting per account. The first `maxFailures` failures inside `windowMs` cost
// nothing; from then on every further failure doubles the delay before the next attempt is even
// evaluated (base, 2x, 4x, ... capped). A success clears the account.
type FailureState = { failures: number[]; blockedUntil: number };
export class LoginFailureTracker {
  private readonly accounts: BoundedStore<FailureState>;
  private readonly now: Clock;
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;

  constructor(
    options: LimiterOptions & {
      maxFailures: number;
      windowMs: number;
      baseDelayMs: number;
      maxDelayMs?: number;
    },
  ) {
    this.now = options.now ?? systemClock;
    this.maxFailures = options.maxFailures;
    this.windowMs = options.windowMs;
    this.baseDelayMs = options.baseDelayMs;
    this.maxDelayMs = options.maxDelayMs ?? options.windowMs;
    this.accounts = new BoundedStore(
      options.maxKeys ?? defaultMaxKeys,
      (state, now) =>
        state.blockedUntil <= now &&
        this.live(state.failures, now).length === 0,
    );
  }

  check(key: string): Decision {
    const now = this.now();
    const state = this.accounts.get(key);
    if (state && state.blockedUntil > now)
      return { allowed: false, retryAfterMs: state.blockedUntil - now };
    return allowed;
  }

  recordFailure(key: string): void {
    const now = this.now();
    const failures = this.live(this.accounts.get(key)?.failures ?? [], now);
    failures.push(now);
    const excess = failures.length - this.maxFailures;
    const blockedUntil =
      excess >= 0
        ? now + Math.min(this.baseDelayMs * 2 ** excess, this.maxDelayMs)
        : 0;
    this.accounts.set(key, { failures, blockedUntil }, now);
  }

  reset(key: string): void {
    this.accounts.delete(key);
  }

  get size(): number {
    return this.accounts.size;
  }

  private live(failures: number[], now: number): number[] {
    const cutoff = now - this.windowMs;
    return failures.filter((failure) => failure > cutoff);
  }
}

// Remote peer address, or undefined when the transport does not expose one (in-process
// `app.request` calls). Behind a reverse proxy this is the proxy's address.
export function clientAddress(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address ?? undefined;
  } catch {
    return undefined;
  }
}

export function retryAfterSeconds(retryAfterMs: number): number {
  return Math.max(1, Math.ceil(retryAfterMs / 1000));
}

export function tooManyRequests(c: Context, retryAfterMs: number) {
  c.header("Retry-After", String(retryAfterSeconds(retryAfterMs)));
  return c.json(
    errorBody(
      "RATE_LIMITED",
      "요청 횟수를 초과했습니다. 잠시 후 다시 시도해 주세요",
    ),
    429,
  );
}

// Counts the request against `limiter` under the key returned by `keyOf`. A request without an
// attributable key (e.g. no peer address) is not limited: there is nobody to blame.
export function limitRequests<E extends Env>(
  limiter: { hit(key: string): Decision },
  keyOf: (c: Context<E>) => string | undefined | Promise<string | undefined>,
): MiddlewareHandler<E> {
  return async (c, next) => {
    const key = await keyOf(c);
    if (key !== undefined) {
      const decision = limiter.hit(key);
      if (!decision.allowed) return tooManyRequests(c, decision.retryAfterMs);
    }
    await next();
  };
}

const hour = 60 * 60 * 1000;
const minute = 60 * 1000;

// H1: every abuse limit the API applies, behind one interface. The in-memory implementation
// below is the only one and the default; the members keep to what the limiters of this file
// answer synchronously. Contract for a replacement: one process-wide counter per key (this
// implementation is per process, so N instances allow N times the limit — the reason the API
// runs as a single instance), decisions made at call time, and nothing that blocks the caller.
// A Redis-backed store would have to turn these calls into atomic scripts and make them
// asynchronous, which also changes every caller (`limitRequests`, the socket send handler).
export interface HitLimiter {
  hit(key: string): Decision;
}
export interface TokenLimiter {
  consume(key: string): Decision;
}
export interface LoginFailureLimiter {
  check(key: string): Decision;
  recordFailure(key: string): void;
  reset(key: string): void;
}
export interface RateLimitStore {
  // `message:send`: burst of 10, then 5 per second per user.
  readonly messageSend: TokenLimiter;
  readonly roomCreate: HitLimiter;
  readonly register: HitLimiter;
  readonly refresh: HitLimiter;
  // D1: five login attempts per minute per username and address. Counted by
  // `hono-rate-limiter` (routes/auth.ts: fixed window, `RateLimit-*` and `Retry-After`
  // headers); only its counter store sits behind this interface, so the answers clients see do
  // not change. The library's `Store` already allows an asynchronous (Redis) implementation.
  readonly loginAttempt: Store;
  // D4: CSP violation reports per address. A broken policy can make every page view report
  // several violations; this bounds what one address can write to the log.
  readonly cspReport: HitLimiter;
  // D1: per-account failure accounting, independent of the client address.
  readonly loginFailures: LoginFailureLimiter;
}

export function createInMemoryRateLimitStore(
  options: LimiterOptions = {},
): RateLimitStore {
  return {
    messageSend: new TokenBucket({
      ...options,
      capacity: 10,
      refillPerSecond: 5,
    }),
    roomCreate: new SlidingWindowLimiter({
      ...options,
      limit: 10,
      windowMs: hour,
    }),
    register: new SlidingWindowLimiter({
      ...options,
      limit: 5,
      windowMs: hour,
    }),
    refresh: new SlidingWindowLimiter({
      ...options,
      limit: 10,
      windowMs: minute,
    }),
    loginAttempt: new MemoryStore(),
    cspReport: new SlidingWindowLimiter({
      ...options,
      limit: 60,
      windowMs: minute,
    }),
    loginFailures: new LoginFailureTracker({
      ...options,
      maxFailures: 20,
      windowMs: 15 * minute,
      baseDelayMs: 1000,
    }),
  };
}

export const rateLimits: RateLimitStore = createInMemoryRateLimitStore();
