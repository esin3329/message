import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAuthSession,
  type AuthEvent,
  type AuthSession,
  type ChannelLike,
  type LocksLike,
} from "./authSession";
import type { User } from "./types";

const second = 1000;
const user = { id: "u1", username: "alice" } as User;

// ---- test doubles -------------------------------------------------------------------------

// BroadcastChannel stand-in: every opened channel hears every other one.
function createHub(deliveryDelayMs = 0): { open: () => ChannelLike } {
  const members = new Set<ChannelLike>();
  return {
    open() {
      const channel: ChannelLike = {
        onmessage: null,
        postMessage(message) {
          for (const other of members)
            if (other !== channel) {
              const deliver = (): void =>
                other.onmessage?.({ data: structuredClone(message) });
              if (deliveryDelayMs > 0) setTimeout(deliver, deliveryDelayMs);
              else queueMicrotask(deliver);
            }
        },
        close() {
          members.delete(channel);
        },
      };
      members.add(channel);
      return channel;
    },
  };
}

// navigator.locks stand-in: exclusive, FIFO, held until the callback's promise settles.
function createLocks(): LocksLike {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    request(_name, callback) {
      const run = tail.then(() => callback());
      tail = run.catch(() => undefined);
      return run;
    },
  };
}

const json = (body: unknown, status = 200, headers?: HeadersInit): Response =>
  new Response(JSON.stringify(body), { status, headers });
const tokenResponse = (accessToken: string): Response =>
  json({
    accessToken,
    expiresAt: new Date(Date.now() + 15 * 60 * second).toISOString(),
  });
const rejection = (code = "INVALID_SESSION"): Response =>
  json({ error: { code, message: "세션을 복원할 수 없습니다" } }, 401);

// A request that never answers; it fails only when aborted (after `abortDelayMs`).
function hang(
  signal: AbortSignal | null | undefined,
  abortDelayMs = 0,
): Promise<Response> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => {
      const fail = (): void =>
        reject(new DOMException("The operation was aborted.", "AbortError"));
      if (abortDelayMs > 0) setTimeout(fail, abortDelayMs);
      else fail();
    });
  });
}

type Script = (call: {
  index: number;
  signal: AbortSignal;
}) => Promise<Response>;
function setup(
  script: Script,
  shared?: { hub: ReturnType<typeof createHub>; locks: LocksLike },
) {
  const hub = shared?.hub ?? createHub();
  const locks = shared?.locks ?? createLocks();
  const calls: number[] = [];
  const events: AuthEvent[] = [];
  const session = createAuthSession({
    fetch: (_url, init) => {
      calls.push(Date.now());
      return script({ index: calls.length - 1, signal: init.signal! });
    },
    locks,
    openChannel: () => hub.open(),
    random: () => 0.5,
  });
  session.subscribe((event) => events.push(event));
  return { session, hub, locks, calls, events };
}
const signIn = (
  session: AuthSession,
  token = "t1",
  lifetimeMs = 15 * 60 * second,
): void =>
  session.signIn(user, {
    accessToken: token,
    expiresAt: Date.now() + lifetimeMs,
  });
const types = (events: AuthEvent[]): string[] =>
  events.map((event) => event.type);
const ended = (events: AuthEvent[]) =>
  events.filter((event) => event.type === "ended");

describe("authSession", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-02T09:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  describe("retryable refresh failures keep the user signed in", () => {
    // [name, how the first request fails, how long until the failure is known]
    const failures: [string, Script, number][] = [
      [
        "network error",
        async () => Promise.reject(new TypeError("Failed to fetch")),
        0,
      ],
      ["timeout", ({ signal }) => hang(signal), 8 * second],
      ["503", async () => json({}, 503), 0],
    ];
    it.each(failures)(
      "%s: degraded, then recovered after the backoff",
      async (_name, failing, failureAfterMs) => {
        let failuresLeft = 1;
        const { session, events, calls } = setup((call) => {
          if (failuresLeft-- > 0) return failing(call);
          return Promise.resolve(tokenResponse("t2"));
        });
        signIn(session);
        const first = session.refresh();
        await vi.advanceTimersByTimeAsync(failureAfterMs);
        expect(await first).toEqual({ status: "unavailable" });
        expect(session.getHealth()).toBe("degraded");
        expect(session.getAccessToken()).toBe("t1");
        expect(ended(events)).toHaveLength(0);

        await vi.advanceTimersByTimeAsync(500);
        expect(session.getHealth()).toBe("ok");
        expect(session.getAccessToken()).toBe("t2");
        expect(calls).toHaveLength(2);
        expect(ended(events)).toHaveLength(0);
        expect(types(events)).toContain("session");
      },
    );
  });

  it("retries on the 0.5, 2, 4, 8, 16, 32 s schedule after each 8 s timeout", async () => {
    const { session, calls } = setup(({ signal }) => hang(signal));
    const start = Date.now();
    signIn(session);
    void session.refresh();
    await vi.advanceTimersByTimeAsync(120 * second);
    const offsets = calls.map((at) => (at - start) / second);
    expect(offsets).toEqual([0, 8.5, 18.5, 30.5, 46.5, 70.5, 110.5]);
    // The last request began before t0 + 115 s; nothing starts after that.
    expect(session.getHealth()).toBe("stalled");
  });

  it("recovers without logging out when the network returns 100 s after a lost response", async () => {
    const t0 = Date.now();
    const { session, events } = setup(({ signal }) =>
      Date.now() - t0 >= 100 * second
        ? Promise.resolve(tokenResponse("t2"))
        : hang(signal),
    );
    signIn(session);
    void session.refresh();
    await vi.advanceTimersByTimeAsync(125 * second);
    expect(session.getHealth()).toBe("ok");
    expect(session.getAccessToken()).toBe("t2");
    expect(ended(events)).toHaveLength(0);
  });

  it("asks for a re-login (reason=network) when the refusal comes after 130 s without a prior answer", async () => {
    const t0 = Date.now();
    const { session, events } = setup(({ signal }) =>
      Date.now() - t0 >= 130 * second
        ? Promise.resolve(rejection("SESSION_REUSED"))
        : hang(signal),
    );
    const detach = session.attach();
    signIn(session);
    void session.refresh();
    await vi.advanceTimersByTimeAsync(125 * second);
    expect(session.getHealth()).toBe("stalled");
    expect(ended(events)).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(5 * second);
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(ended(events)).toEqual([
      { type: "ended", reason: "network", remote: false },
    ]);
    expect(session.getAccessToken()).toBeNull();
    detach();
  });

  it("a plain 401 ends the session as expired and tells every other tab", async () => {
    const shared = { hub: createHub(), locks: createLocks() };
    const tabA = setup(async () => rejection(), shared);
    const tabB = setup(async () => tokenResponse("unused"), shared);
    tabA.session.attach();
    tabB.session.attach();
    signIn(tabA.session);
    await vi.advanceTimersByTimeAsync(0); // tab B follows the login through the channel

    expect(await tabA.session.refresh()).toEqual({
      status: "rejected",
      reason: "expired",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ended(tabA.events)).toEqual([
      { type: "ended", reason: "expired", remote: false },
    ]);
    expect(ended(tabB.events)).toEqual([
      { type: "ended", reason: "expired", remote: true },
    ]);
    expect(tabB.session.getAccessToken()).toBeNull();
    // Nothing more goes to the server once the session ended.
    expect(await tabA.session.refresh()).toEqual({
      status: "rejected",
      reason: "expired",
    });
    expect(tabA.calls).toHaveLength(1);
  });

  it("follows Retry-After on 429", async () => {
    let call = 0;
    const { session, calls } = setup(async () =>
      call++ === 0
        ? json({}, 429, { "Retry-After": "10" })
        : tokenResponse("t2"),
    );
    signIn(session);
    await session.refresh();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    expect(session.getAccessToken()).toBe("t2");
  });

  it("an online event ends the backoff wait early", async () => {
    let call = 0;
    const { session, calls } = setup(async () =>
      call++ === 0
        ? Promise.reject(new TypeError("offline"))
        : tokenResponse("t2"),
    );
    const detach = session.attach();
    signIn(session);
    await session.refresh();
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toHaveLength(1);
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(2);
    expect(session.getHealth()).toBe("ok");
    detach();
  });

  describe("cross-tab lock and channel", () => {
    it("keeps the lock until the first request has ended, including its abort", async () => {
      const shared = { hub: createHub(), locks: createLocks() };
      // Aborting takes a further 1 s to finish; the lock must cover that too.
      const tabA = setup(({ signal }) => hang(signal, 1000), shared);
      const tabB = setup(async () => tokenResponse("tB"), shared);
      tabA.session.attach();
      tabB.session.attach();
      signIn(tabA.session);
      await vi.advanceTimersByTimeAsync(0); // tab B follows the login through the channel
      void tabA.session.refresh();
      void tabB.session.refresh();

      await vi.advanceTimersByTimeAsync(7_900);
      expect(tabA.calls).toHaveLength(1);
      expect(tabB.calls).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(100); // timeout fires, abort starts
      expect(tabB.calls).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(999);
      expect(tabB.calls).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1); // abort finished, lock released
      await vi.advanceTimersByTimeAsync(100); // tab B's turn (it first lets a late announcement land)
      expect(tabB.calls).toHaveLength(1);
    });

    it("reuses the token another tab received while waiting for the lock", async () => {
      const shared = { hub: createHub(), locks: createLocks() };
      let release: (response: Response) => void = () => undefined;
      const tabA = setup(
        () => new Promise<Response>((resolve) => (release = resolve)),
        shared,
      );
      const tabB = setup(async () => tokenResponse("never-requested"), shared);
      tabA.session.attach();
      tabB.session.attach();
      signIn(tabA.session);
      await vi.advanceTimersByTimeAsync(0); // tab B follows the login through the channel

      const refreshA = tabA.session.refresh();
      const refreshB = tabB.session.refresh();
      await vi.advanceTimersByTimeAsync(1000);
      release(tokenResponse("shared-token"));
      await refreshA;
      await vi.advanceTimersByTimeAsync(1);
      const resultB = await refreshB;

      expect(resultB).toMatchObject({
        status: "ok",
        session: { accessToken: "shared-token" },
      });
      expect(tabB.calls).toHaveLength(0);
      expect(tabB.session.getAccessToken()).toBe("shared-token");
    });

    it("still reuses the token when the channel delivers it a few macrotasks late", async () => {
      // Real BroadcastChannel delivery is a separate task, not ordered against the lock hand-over.
      const shared = { hub: createHub(5), locks: createLocks() };
      let release: (response: Response) => void = () => undefined;
      const tabA = setup(
        () => new Promise<Response>((resolve) => (release = resolve)),
        shared,
      );
      const tabB = setup(async () => tokenResponse("never-requested"), shared);
      tabA.session.attach();
      tabB.session.attach();
      signIn(tabA.session);
      await vi.advanceTimersByTimeAsync(10); // tab B follows the login

      const refreshA = tabA.session.refresh();
      const refreshB = tabB.session.refresh();
      await vi.advanceTimersByTimeAsync(1000);
      release(tokenResponse("shared-token"));
      await vi.advanceTimersByTimeAsync(20);
      await refreshA;
      const resultB = await refreshB;

      expect(resultB).toMatchObject({
        status: "ok",
        session: { accessToken: "shared-token" },
      });
      expect(tabB.calls).toHaveLength(0);
    });

    it("ignores a token that arrives late but expires earlier than the one it already has", async () => {
      const hub = createHub();
      const tab = setup(async () => tokenResponse("unused"), {
        hub,
        locks: createLocks(),
      });
      tab.session.attach();
      signIn(tab.session, "mine", 60 * second);
      const other = hub.open();
      const base = Date.now();
      other.postMessage({
        type: "token",
        session: { accessToken: "newer", expiresAt: base + 900 * second },
      });
      other.postMessage({
        type: "token",
        session: { accessToken: "older", expiresAt: base + 300 * second },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(tab.session.getAccessToken()).toBe("newer");
    });

    it("a refusal in a second tab after the first tab lost a response is a long outage, not an expiry", async () => {
      const shared = { hub: createHub(), locks: createLocks() };
      // Tab A's request reaches the server (which rotates) but its answer never arrives; tab B
      // then sends the old token with its own, later clock and is refused as reused.
      const tabA = setup(({ signal }) => hang(signal), shared);
      const tabB = setup(async () => rejection("SESSION_REUSED"), shared);
      tabA.session.attach();
      tabB.session.attach();
      signIn(tabA.session);
      await vi.advanceTimersByTimeAsync(0);

      void tabA.session.refresh();
      await vi.advanceTimersByTimeAsync(8 * second); // A times out: its answer is lost
      expect(tabA.session.getHealth()).toBe("degraded");
      await vi.advanceTimersByTimeAsync(300 * second);
      expect(tabA.session.getHealth()).toBe("stalled");

      const result = await Promise.all([
        tabB.session.refresh(),
        vi.advanceTimersByTimeAsync(200),
      ]).then(([outcome]) => outcome);
      expect(result).toEqual({ status: "rejected", reason: "network" });
      await vi.advanceTimersByTimeAsync(0);
      expect(ended(tabB.events)).toEqual([
        { type: "ended", reason: "network", remote: false },
      ]);
      expect(ended(tabA.events)).toEqual([
        { type: "ended", reason: "network", remote: true },
      ]);
    });

    it("a refusal with no earlier lost answer in any tab is an expiry for all tabs", async () => {
      const shared = { hub: createHub(), locks: createLocks() };
      const tabA = setup(async () => tokenResponse("unused"), shared);
      const tabB = setup(async () => rejection("SESSION_REUSED"), shared);
      tabA.session.attach();
      tabB.session.attach();
      signIn(tabA.session);
      await vi.advanceTimersByTimeAsync(0);
      expect(await tabB.session.refresh()).toEqual({
        status: "rejected",
        reason: "expired",
      });
    });

    it("tabs on the login page follow a login and a logout elsewhere", async () => {
      const shared = { hub: createHub(), locks: createLocks() };
      const tabA = setup(async () => tokenResponse("x"), shared);
      const tabB = setup(async () => tokenResponse("x"), shared);
      tabA.session.attach();
      tabB.session.attach();

      signIn(tabA.session, "fresh");
      await vi.advanceTimersByTimeAsync(0);
      expect(tabB.events).toMatchObject([
        { type: "peer-login", user, session: { accessToken: "fresh" } },
      ]);
      expect(tabB.session.getAccessToken()).toBe("fresh");

      tabA.session.signOut();
      await vi.advanceTimersByTimeAsync(0);
      expect(ended(tabB.events)).toEqual([
        { type: "ended", reason: "logout", remote: true },
      ]);
      expect(tabB.session.getAccessToken()).toBeNull();
    });
  });

  describe("expiry timing", () => {
    it("refreshes one minute before the expiresAt the server reported", async () => {
      const { session, calls } = setup(async () => tokenResponse("t2"));
      session.attach();
      signIn(session, "t1", 10 * 60 * second);
      await vi.advanceTimersByTimeAsync(9 * 60 * second - 1);
      expect(calls).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toHaveLength(1);
      expect(session.getAccessToken()).toBe("t2");
    });

    it.each([
      [
        "visibilitychange (visible)",
        () => document.dispatchEvent(new Event("visibilitychange")),
      ],
      [
        "pageshow (persisted)",
        () =>
          window.dispatchEvent(
            Object.assign(new Event("pageshow"), { persisted: true }),
          ),
      ],
      ["online", () => window.dispatchEvent(new Event("online"))],
    ])(
      "%s refreshes at once when 2 minutes or less remain",
      async (_name, trigger) => {
        const { session, calls } = setup(async () => tokenResponse("t2"));
        const detach = session.attach();
        signIn(session, "t1", 119 * second);
        // The proactive timer (at -60 s) has not fired yet; the lifecycle event must not wait for it.
        trigger();
        await vi.advanceTimersByTimeAsync(0);
        expect(calls).toHaveLength(1);
        detach();
      },
    );

    it("lifecycle events do nothing while plenty of time remains, or when pageshow is not a bfcache restore", async () => {
      const { session, calls } = setup(async () => tokenResponse("t2"));
      const detach = session.attach();
      signIn(session, "t1", 10 * 60 * second);
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(0);
      detach();

      const near = setup(async () => tokenResponse("t2"));
      const detachNear = near.session.attach();
      signIn(near.session, "t1", 90 * second);
      window.dispatchEvent(
        Object.assign(new Event("pageshow"), { persisted: false }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(near.calls).toHaveLength(0);
      detachNear();
    });
  });

  it("a stalled session makes one attempt per trigger, and a success clears the state", async () => {
    let call = 0;
    const { session } = setup(({ signal }) =>
      call++ < 7 ? hang(signal) : Promise.resolve(tokenResponse("t2")),
    );
    const detach = session.attach();
    signIn(session);
    void session.refresh();
    await vi.advanceTimersByTimeAsync(125 * second);
    expect(session.getHealth()).toBe("stalled");
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(session.getHealth()).toBe("ok");
    expect(session.getAccessToken()).toBe("t2");
    detach();
  });
});
