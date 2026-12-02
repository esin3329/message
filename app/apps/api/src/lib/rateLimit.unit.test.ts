import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  LoginFailureTracker,
  SlidingWindowLimiter,
  TokenBucket,
  type Decision,
} from "./rateLimit.js";
import { Semaphore, argonGate, hashPassword } from "./password.js";

function fakeClock(start = 1_000_000): {
  now: () => number;
  advance: (ms: number) => void;
} {
  let current = start;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
  };
}

const sendBucket = (now: () => number): TokenBucket =>
  new TokenBucket({ capacity: 10, refillPerSecond: 5, now });

const nextTurn = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

describe("message:send token bucket", () => {
  it("allows a full burst of 10 and rejects the 11th within 200ms of retry", () => {
    const clock = fakeClock();
    const bucket = sendBucket(clock.now);
    for (let sent = 0; sent < 10; sent += 1)
      expect(bucket.consume("u1")).toEqual({ allowed: true });
    const rejected = bucket.consume("u1");
    expect(rejected.allowed).toBe(false);
    if (!rejected.allowed) {
      expect(rejected.retryAfterMs).toBeGreaterThan(0);
      expect(rejected.retryAfterMs).toBeLessThanOrEqual(200);
    }
  });

  it("accepts the retried send once retryAfterMs has elapsed", () => {
    const clock = fakeClock();
    const bucket = sendBucket(clock.now);
    for (let sent = 0; sent < 10; sent += 1) bucket.consume("u1");
    const rejected = bucket.consume("u1");
    if (rejected.allowed) throw new Error("expected a rejection");
    clock.advance(rejected.retryAfterMs);
    expect(bucket.consume("u1").allowed).toBe(true);
    expect(bucket.consume("u1").allowed).toBe(false);
  });

  it("never rejects a sustained 5 sends per second for 60 seconds", () => {
    const clock = fakeClock();
    const bucket = sendBucket(clock.now);
    let rejections = 0;
    for (let second = 0; second < 60; second += 1) {
      for (let sent = 0; sent < 5; sent += 1) {
        if (!bucket.consume("u1").allowed) rejections += 1;
        clock.advance(200);
      }
    }
    expect(rejections).toBe(0);
  });

  it("accepts 60 of 100 sends at 10 per second over 10 seconds", () => {
    const clock = fakeClock();
    const bucket = sendBucket(clock.now);
    let accepted = 0;
    let rejected = 0;
    for (let sent = 0; sent < 100; sent += 1) {
      if (bucket.consume("u1").allowed) accepted += 1;
      else rejected += 1;
      clock.advance(100);
    }
    expect(Math.abs(accepted - 60)).toBeLessThanOrEqual(1);
    expect(accepted + rejected).toBe(100);
    expect(Math.abs(rejected - 40)).toBeLessThanOrEqual(1);
  });

  it("keeps users independent and refills a drained bucket to capacity, not beyond", () => {
    const clock = fakeClock();
    const bucket = sendBucket(clock.now);
    for (let sent = 0; sent < 10; sent += 1) bucket.consume("u1");
    expect(bucket.consume("u1").allowed).toBe(false);
    expect(bucket.consume("u2").allowed).toBe(true);
    clock.advance(3_600_000);
    let accepted = 0;
    for (let sent = 0; sent < 20; sent += 1)
      if (bucket.consume("u1").allowed) accepted += 1;
    expect(accepted).toBe(10);
  });

  it("drops idle buckets and caps the number of tracked keys", () => {
    const clock = fakeClock();
    const bucket = new TokenBucket({
      capacity: 10,
      refillPerSecond: 5,
      now: clock.now,
      maxKeys: 50,
    });
    for (let user = 0; user < 500; user += 1) {
      bucket.consume(`u${user}`);
      clock.advance(1);
    }
    expect(bucket.size).toBeLessThanOrEqual(50);
    // Every bucket is full again after capacity / refill = 2s, so the next sweep empties the map.
    clock.advance(120_000);
    bucket.consume("late");
    expect(bucket.size).toBe(1);
  });
});

function sequenceOutcome(decisions: Decision[]): boolean[] {
  return decisions.map((decision) => decision.allowed);
}

describe("sliding window limiter", () => {
  it("allows up to the limit, rejects the next with a retry time, and recovers after the window", () => {
    const clock = fakeClock();
    const hourly = new SlidingWindowLimiter({
      limit: 10,
      windowMs: 3_600_000,
      now: clock.now,
    });
    const first = Array.from({ length: 10 }, () => hourly.hit("user"));
    expect(sequenceOutcome(first).every(Boolean)).toBe(true);
    clock.advance(60_000);
    const over = hourly.hit("user");
    expect(over).toEqual({ allowed: false, retryAfterMs: 3_540_000 });
    // Rejected hits are not recorded, so they cannot extend the window.
    clock.advance(3_540_000 - 1);
    expect(hourly.hit("user").allowed).toBe(false);
    clock.advance(1);
    expect(hourly.hit("user").allowed).toBe(true);
  });

  it("frees slots one by one as old hits leave the window", () => {
    const clock = fakeClock();
    const perMinute = new SlidingWindowLimiter({
      limit: 3,
      windowMs: 60_000,
      now: clock.now,
    });
    perMinute.hit("k");
    clock.advance(20_000);
    perMinute.hit("k");
    clock.advance(20_000);
    perMinute.hit("k");
    expect(perMinute.hit("k").allowed).toBe(false);
    clock.advance(20_000);
    expect(perMinute.hit("k").allowed).toBe(true);
    expect(perMinute.hit("k").allowed).toBe(false);
  });

  it("tracks keys separately and bounds its memory", () => {
    const clock = fakeClock();
    const limiter = new SlidingWindowLimiter({
      limit: 1,
      windowMs: 60_000,
      now: clock.now,
      maxKeys: 20,
    });
    expect(limiter.hit("a").allowed).toBe(true);
    expect(limiter.hit("b").allowed).toBe(true);
    expect(limiter.hit("a").allowed).toBe(false);
    for (let key = 0; key < 200; key += 1) limiter.hit(`k${key}`);
    expect(limiter.size).toBeLessThanOrEqual(20);
    clock.advance(120_000);
    limiter.hit("fresh");
    expect(limiter.size).toBe(1);
  });
});

describe("login failure tracker", () => {
  const options = (now: () => number) => ({
    maxFailures: 20,
    windowMs: 15 * 60_000,
    baseDelayMs: 1000,
    now,
  });

  it("allows 20 failures freely, then blocks with a doubling delay", () => {
    const clock = fakeClock();
    const tracker = new LoginFailureTracker(options(clock.now));
    for (let failure = 0; failure < 19; failure += 1) {
      expect(tracker.check("alice").allowed).toBe(true);
      tracker.recordFailure("alice");
    }
    expect(tracker.check("alice").allowed).toBe(true);
    tracker.recordFailure("alice");
    expect(tracker.check("alice")).toEqual({
      allowed: false,
      retryAfterMs: 1000,
    });
    clock.advance(1000);
    expect(tracker.check("alice").allowed).toBe(true);
    tracker.recordFailure("alice");
    expect(tracker.check("alice")).toEqual({
      allowed: false,
      retryAfterMs: 2000,
    });
    clock.advance(2000);
    tracker.recordFailure("alice");
    expect(tracker.check("alice")).toEqual({
      allowed: false,
      retryAfterMs: 4000,
    });
  });

  it("caps the delay at the window length", () => {
    const clock = fakeClock();
    const tracker = new LoginFailureTracker(options(clock.now));
    for (let failure = 0; failure < 40; failure += 1) {
      tracker.recordFailure("alice");
    }
    const blocked = tracker.check("alice");
    expect(blocked).toEqual({ allowed: false, retryAfterMs: 15 * 60_000 });
  });

  it("clears the account on success and forgets failures after the window", () => {
    const clock = fakeClock();
    const tracker = new LoginFailureTracker(options(clock.now));
    for (let failure = 0; failure < 21; failure += 1)
      tracker.recordFailure("alice");
    tracker.reset("alice");
    expect(tracker.check("alice").allowed).toBe(true);
    for (let failure = 0; failure < 20; failure += 1)
      tracker.recordFailure("bob");
    expect(tracker.check("bob").allowed).toBe(false);
    clock.advance(15 * 60_000 + 1);
    expect(tracker.check("bob").allowed).toBe(true);
    // The old failures no longer count: a single new failure is nowhere near the threshold.
    tracker.recordFailure("bob");
    expect(tracker.check("bob").allowed).toBe(true);
  });

  it("bounds the number of tracked accounts", () => {
    const clock = fakeClock();
    const tracker = new LoginFailureTracker({
      ...options(clock.now),
      maxKeys: 30,
    });
    for (let account = 0; account < 300; account += 1)
      tracker.recordFailure(`user-${account}`);
    expect(tracker.size).toBeLessThanOrEqual(30);
    clock.advance(16 * 60_000);
    tracker.recordFailure("late");
    expect(tracker.size).toBe(1);
  });
});

describe("argon2 concurrency gate", () => {
  it("never runs more than the limit at once and serves waiters in order", async () => {
    const gate = new Semaphore(2);
    const started: number[] = [];
    const releases: (() => void)[] = [];
    let peak = 0;
    const tasks = Array.from({ length: 6 }, (_, index) =>
      gate.run(async () => {
        started.push(index);
        peak = Math.max(peak, gate.active);
        await new Promise<void>((resolve) => releases.push(resolve));
      }),
    );
    await Promise.resolve();
    expect(started).toEqual([0, 1]);
    expect(gate.waiting).toBe(4);
    for (let finished = 0; finished < 6; finished += 1) {
      await nextTurn();
      releases[finished]!();
    }
    await Promise.all(tasks);
    expect(started).toEqual([0, 1, 2, 3, 4, 5]);
    expect(peak).toBe(2);
    expect(gate.active).toBe(0);
    expect(gate.waiting).toBe(0);
  });

  it("releases the slot when a task throws", async () => {
    const gate = new Semaphore(1);
    await expect(
      gate.run(() => Promise.reject(new Error("boom"))),
    ).rejects.toThrow("boom");
    await expect(gate.run(() => Promise.resolve("next"))).resolves.toBe("next");
    expect(gate.active).toBe(0);
  });

  it("keeps a hashing flood from starving other thread-pool work", async () => {
    const completions: string[] = [];
    const flood = Array.from({ length: 8 }, () =>
      hashPassword("flood-password-2026").then(() => completions.push("hash")),
    );
    // randomBytes runs on the same libuv pool as argon2; it needs a free slot to finish.
    const { promise: other, resolve, reject } = Promise.withResolvers<void>();
    randomBytes(16, (error) => {
      completions.push("other");
      if (error) reject(error);
      else resolve();
    });
    const everything = Promise.all([other, ...flood]);
    let settled = false;
    void everything.finally(() => {
      settled = true;
    });
    let peakActive = 0;
    while (!settled) {
      peakActive = Math.max(peakActive, argonGate.active);
      await nextTurn();
    }
    await everything;
    expect(peakActive).toBeGreaterThan(0);
    expect(peakActive).toBeLessThanOrEqual(2);
    expect(argonGate.active).toBe(0);
    expect(completions[0]).toBe("other");
    expect(completions).toHaveLength(9);
  }, 30_000);
});
