import { describe, expect, it } from "vitest";
import { createInMemoryRateLimitStore, rateLimits } from "./rateLimit.js";

const hour = 60 * 60 * 1000;

describe("in-memory RateLimitStore (H1)", () => {
  it("keeps its limits independent of each other and of the process-wide store", () => {
    let now = 0;
    const store = createInMemoryRateLimitStore({ now: () => now });
    for (let hit = 0; hit < 5; hit += 1)
      expect(store.register.hit("ip:1").allowed).toBe(true);
    expect(store.register.hit("ip:1").allowed).toBe(false);
    // Another limiter and another key are untouched.
    expect(store.refresh.hit("ip:1").allowed).toBe(true);
    expect(store.register.hit("ip:2").allowed).toBe(true);
    expect(rateLimits.register.hit("ip:isolated").allowed).toBe(true);
    now += hour;
    expect(store.register.hit("ip:1").allowed).toBe(true);
  });

  it("gives every store its own login attempt counters", async () => {
    const first = createInMemoryRateLimitStore();
    const second = createInMemoryRateLimitStore();
    expect((await first.loginAttempt.increment("alice:local")).totalHits).toBe(
      1,
    );
    expect((await first.loginAttempt.increment("alice:local")).totalHits).toBe(
      2,
    );
    expect((await second.loginAttempt.increment("alice:local")).totalHits).toBe(
      1,
    );
    expect(
      (await rateLimits.loginAttempt.increment("isolated:local")).totalHits,
    ).toBe(1);
  });

  it("delays a login account from its 20th failure on, doubling, until it succeeds", () => {
    let now = 0;
    const { loginFailures } = createInMemoryRateLimitStore({ now: () => now });
    for (let failure = 0; failure < 19; failure += 1)
      loginFailures.recordFailure("victim");
    expect(loginFailures.check("victim").allowed).toBe(true);
    loginFailures.recordFailure("victim");
    expect(loginFailures.check("victim")).toEqual({
      allowed: false,
      retryAfterMs: 1000,
    });
    now += 1000;
    expect(loginFailures.check("victim").allowed).toBe(true);
    loginFailures.recordFailure("victim");
    expect(loginFailures.check("victim")).toEqual({
      allowed: false,
      retryAfterMs: 2000,
    });
    loginFailures.reset("victim");
    expect(loginFailures.check("victim").allowed).toBe(true);
  });

  it("gives a message sender a burst of ten, then refills", () => {
    let now = 0;
    const { messageSend } = createInMemoryRateLimitStore({ now: () => now });
    for (let send = 0; send < 10; send += 1)
      expect(messageSend.consume("u").allowed).toBe(true);
    const blocked = messageSend.consume("u");
    expect(blocked.allowed).toBe(false);
    now += 200;
    expect(messageSend.consume("u").allowed).toBe(true);
  });
});
