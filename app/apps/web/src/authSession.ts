import { apiOrigin } from "./apiOrigin";
import {
  classifyRefreshFailure,
  nextRetryDelay,
  parseRetryAfter,
  refreshLeadMs,
  refreshTimeoutMs,
  wakeThresholdMs,
  type RefreshFailure,
} from "./refreshPolicy";
import type { User } from "./types";

// Owns the access token and everything that keeps it fresh (A1/A2): the refresh request, the
// cross-tab lock and channel, the retry loop, and the page-lifecycle triggers. React code only
// subscribes to what happens here.

export type Session = { accessToken: string; expiresAt: number };
// ok: refresh works. degraded: the last refresh failed in a retryable way and is being retried.
// stalled: the retries ran out; the refresh token may already have been rotated by the server.
export type Health = "ok" | "degraded" | "stalled";
// expired: the server refuses the session. network: it refused after a long outage, so the
// screen stays and asks for a new login. logout: ended on purpose (here or in another tab).
export type EndReason = "expired" | "network" | "logout";
export type RefreshResult =
  | { status: "ok"; session: Session }
  | { status: "rejected"; reason: EndReason }
  | { status: "unavailable" };
export type AuthEvent =
  | { type: "session"; session: Session }
  | { type: "health"; health: Health }
  | { type: "ended"; reason: EndReason; remote: boolean }
  | { type: "peer-login"; user: User; session: Session };

type ChannelMessage =
  | { type: "token"; session: Session }
  | { type: "login"; user: User; session: Session }
  | { type: "logout"; reason: EndReason }
  | { type: "doubt" };
// How long a tab that waited for the refresh lock lets the previous holder's token announcement
// arrive before it decides to send its own request.
const peerSettleMs = 100;
export type ChannelLike = {
  postMessage: (message: ChannelMessage) => void;
  onmessage: ((event: { data: unknown }) => void) | null;
  close: () => void;
};
export type LocksLike = {
  request: (name: string, callback: () => Promise<unknown>) => Promise<unknown>;
};
export type AuthSessionDeps = {
  fetch: (input: string, init: RequestInit) => Promise<Response>;
  locks: LocksLike | undefined;
  openChannel: () => ChannelLike | undefined;
  now: () => number;
  random: () => number;
};

type Attempt =
  | { kind: "ok"; session: Session; reused: boolean }
  | { kind: "failed"; failure: RefreshFailure };

function defaultDeps(): AuthSessionDeps {
  return {
    fetch: (input, init) => globalThis.fetch(input, init),
    locks: typeof navigator === "undefined" ? undefined : navigator.locks,
    openChannel: () =>
      typeof BroadcastChannel === "undefined"
        ? undefined
        : (new BroadcastChannel("moa-auth") as ChannelLike),
    now: () => Date.now(),
    random: () => Math.random(),
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
function toSession(value: unknown): Session | null {
  if (!isRecord(value) || typeof value.accessToken !== "string") return null;
  const expiresAt =
    typeof value.expiresAt === "number"
      ? value.expiresAt
      : typeof value.expiresAt === "string"
        ? Date.parse(value.expiresAt)
        : NaN;
  return Number.isFinite(expiresAt)
    ? { accessToken: value.accessToken, expiresAt }
    : null;
}
function toMessage(value: unknown): ChannelMessage | null {
  if (!isRecord(value)) return null;
  if (value.type === "doubt") return { type: "doubt" };
  if (value.type === "logout")
    return value.reason === "expired" ||
      value.reason === "network" ||
      value.reason === "logout"
      ? { type: "logout", reason: value.reason }
      : null;
  const session = toSession(value.session);
  if (!session) return null;
  if (value.type === "token") return { type: "token", session };
  if (value.type === "login" && isRecord(value.user))
    return { type: "login", user: value.user as User, session };
  return null;
}

export interface AuthSession {
  getAccessToken: () => string | null;
  getSession: () => Session | null;
  getHealth: () => Health;
  subscribe: (listener: (event: AuthEvent) => void) => () => void;
  refresh: (options?: { restore?: boolean }) => Promise<RefreshResult>;
  recoverFromUnauthorized: (
    staleToken: string | null,
  ) => Promise<RefreshResult>;
  attach: () => () => void;
  signIn: (user: User, next: Session) => void;
  signOut: () => void;
  forget: () => void;
}

export function createAuthSession(
  overrides: Partial<AuthSessionDeps> = {},
): AuthSession {
  const deps: AuthSessionDeps = { ...defaultDeps(), ...overrides };
  const listeners = new Set<(event: AuthEvent) => void>();
  let session: Session | null = null;
  // Newest token seen anywhere in this browser (own refresh or another tab), with the local
  // time it arrived. A refresh that was requested earlier can use it instead of asking again.
  let shared: (Session & { receivedAt: number }) | null = null;
  let health: Health = "ok";
  // Set once the session ended; refreshes are refused until a login clears it, so late 401s
  // cannot hit the server with a cookie that is already gone.
  let needsLogin: EndReason | null = null;
  let inflight: Promise<RefreshResult> | null = null;
  let recovery: { wake: () => void } | null = null;
  // Bumped whenever the token is replaced or the session ends; results of work started under
  // an older epoch are dropped.
  let epoch = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let channel: ChannelLike | undefined | null = null;
  // A refresh went out whose answer never arrived, in this tab or another one, and nothing has
  // succeeded since. The refresh token may already be rotated on the server.
  let inDoubt = false;
  const tokenWaiters = new Set<() => void>();

  const emit = (event: AuthEvent): void => {
    for (const listener of [...listeners]) listener(event);
  };
  function peers(): ChannelLike | undefined {
    if (channel === null) {
      channel = deps.openChannel();
      if (channel) channel.onmessage = (event) => onPeerMessage(event.data);
    }
    return channel;
  }
  const announce = (message: ChannelMessage): void =>
    peers()?.postMessage(message);
  function setHealth(next: Health): void {
    if (health === next) return;
    health = next;
    emit({ type: "health", health });
  }

  function schedule(): void {
    clearTimeout(timer);
    timer = undefined;
    if (!session) return;
    const delay = Math.max(0, session.expiresAt - refreshLeadMs - deps.now());
    timer = setTimeout(() => {
      timer = undefined;
      void refresh();
    }, delay);
  }

  function adopt(next: Session, options: { notify: boolean }): void {
    epoch += 1;
    session = next;
    shared = { ...next, receivedAt: deps.now() };
    inDoubt = false;
    setHealth("ok");
    schedule();
    if (options.notify) emit({ type: "session", session: next });
  }

  function clearLocal(reason: EndReason): void {
    epoch += 1;
    clearTimeout(timer);
    timer = undefined;
    session = null;
    shared = null;
    inDoubt = false;
    needsLogin = reason;
    setHealth("ok");
  }

  function end(reason: EndReason, remote: boolean): void {
    const had = session !== null;
    clearLocal(reason);
    // A tab that never had a session (a restore without a cookie) has nothing to announce.
    if (!had) return;
    emit({ type: "ended", reason, remote });
    if (!remote) announce({ type: "logout", reason });
  }

  function onPeerMessage(data: unknown): void {
    const message = toMessage(data);
    if (!message) return;
    if (message.type === "doubt") {
      inDoubt = true;
    } else if (message.type === "token") {
      inDoubt = false;
      // Messages can arrive late and out of order; only a token that lives longer is newer.
      if (!shared || message.session.expiresAt > shared.expiresAt)
        shared = { ...message.session, receivedAt: deps.now() };
      if (session && message.session.expiresAt > session.expiresAt)
        adopt(message.session, { notify: true });
      for (const waiter of [...tokenWaiters]) waiter();
    } else if (message.type === "login") {
      needsLogin = null;
      adopt(message.session, { notify: false });
      shared = null;
      emit({
        type: "peer-login",
        user: message.user,
        session: message.session,
      });
    } else if (session) {
      end(message.reason, true);
    } else {
      clearLocal(message.reason);
    }
  }

  // The server may have rotated the refresh token although no answer arrived. Every tab has to
  // know that, because a later refusal in any of them is then most likely a consequence of it.
  function markInDoubt(): void {
    if (inDoubt) return;
    inDoubt = true;
    announce({ type: "doubt" });
  }

  // Resolves when another tab announces a token, or after a short wait.
  function peerToken(): Promise<void> {
    return new Promise((resolve) => {
      const waiter = (): void => {
        clearTimeout(giveUp);
        tokenWaiters.delete(waiter);
        resolve();
      };
      const giveUp = setTimeout(waiter, peerSettleMs);
      tokenWaiters.add(waiter);
    });
  }

  // One refresh request, serialized across tabs by the Web Lock. The lock is held until the
  // fetch has settled or its abort has completed, so a response from an older request can never
  // land after the one that follows it (A1). What the request learned is shared with the other
  // tabs before the lock is released.
  async function attempt(requestedAt: number): Promise<Attempt> {
    const run = async (): Promise<Attempt> => {
      // Another tab (or an earlier request of this one) got a fresh token since we asked.
      const reusable = (): Session | null =>
        shared &&
        shared.receivedAt >= requestedAt &&
        shared.expiresAt - deps.now() > refreshLeadMs
          ? { accessToken: shared.accessToken, expiresAt: shared.expiresAt }
          : null;
      // We may have waited for the lock. The holder announces its token through the channel,
      // whose delivery is not ordered against the lock hand-over, so give it a moment to arrive.
      if (!reusable() && deps.now() > requestedAt) await peerToken();
      const fresh = reusable();
      if (fresh) return { kind: "ok", session: fresh, reused: true };
      const result = await send();
      if (result.kind === "ok") {
        inDoubt = false;
        shared = { ...result.session, receivedAt: deps.now() };
        announce({ type: "token", session: result.session });
      } else if (classifyRefreshFailure(result.failure) === "retryable") {
        markInDoubt();
      }
      return result;
    };
    try {
      return deps.locks
        ? ((await deps.locks.request("moa-refresh", run)) as Attempt)
        : await run();
    } catch {
      return { kind: "failed", failure: { kind: "network" } };
    }
  }

  async function send(): Promise<Attempt> {
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, refreshTimeoutMs);
    try {
      const response = await deps.fetch(`${apiOrigin}/api/auth/refresh`, {
        method: "POST",
        credentials: "include",
        signal: controller.signal,
      });
      if (!response.ok)
        return {
          kind: "failed",
          failure: {
            kind: "http",
            status: response.status,
            retryAfterMs: parseRetryAfter(
              response.headers.get("Retry-After"),
              deps.now(),
            ),
          },
        };
      const next = toSession(await response.json());
      return next
        ? { kind: "ok", session: next, reused: false }
        : {
            kind: "failed",
            failure: { kind: "http", status: response.status },
          };
    } catch {
      return {
        kind: "failed",
        failure: { kind: timedOut ? "timeout" : "network" },
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  function reject(): RefreshResult {
    // A refusal after a refresh whose answer never arrived (in this tab or another one) may only
    // mean that request rotated the token and its response was lost: the screen is kept and a
    // re-login dialog is shown instead of sending the user to the login page.
    const reason: EndReason =
      health === "stalled" || inDoubt ? "network" : "expired";
    end(reason, false);
    return { status: "rejected", reason };
  }

  function startRecovery(startedAt: number, first: RefreshFailure): void {
    let wakeUp = (): void => undefined;
    const mine = { wake: (): void => wakeUp() };
    recovery = mine;
    const myEpoch = epoch;
    let failure = first;
    let failedAttempts = 1;
    void (async () => {
      try {
        for (;;) {
          const delay = nextRetryDelay({
            failedAttempts,
            startedAt,
            now: deps.now(),
            retryAfterMs:
              failure.kind === "http" ? failure.retryAfterMs : undefined,
            random: deps.random,
          });
          if (delay === null) {
            setHealth("stalled");
            return;
          }
          await new Promise<void>((resolve) => {
            const wait = setTimeout(resolve, delay);
            wakeUp = () => {
              clearTimeout(wait);
              resolve();
            };
          });
          if (myEpoch !== epoch) return;
          const result = await attempt(deps.now());
          if (myEpoch !== epoch) return;
          if (result.kind === "ok") {
            adopt(result.session, { notify: true });
            return;
          }
          if (classifyRefreshFailure(result.failure) === "rejected") {
            reject();
            return;
          }
          failure = result.failure;
          failedAttempts += 1;
        }
      } finally {
        if (recovery === mine) recovery = null;
      }
    })();
  }

  async function runRefresh(recover: boolean): Promise<RefreshResult> {
    const startedAt = deps.now();
    const startEpoch = epoch;
    const result = await attempt(startedAt);
    // A token that arrived meanwhile (another tab refreshed, or a login) already answers this.
    if (startEpoch !== epoch)
      return session ? { status: "ok", session } : { status: "unavailable" };
    if (result.kind === "ok") {
      adopt(result.session, { notify: true });
      return { status: "ok", session: result.session };
    }
    if (classifyRefreshFailure(result.failure) === "rejected") return reject();
    // After the retries ran out (stalled) the window is over: a failure only keeps that state.
    if (recover && health !== "stalled") {
      setHealth("degraded");
      startRecovery(startedAt, result.failure);
    }
    return { status: "unavailable" };
  }

  // Single flight per tab. While a retry loop owns the recovery, callers get "unavailable"
  // at once instead of piling more requests onto a server that is already failing.
  // `restore` is the first refresh of a page load: it makes one attempt and never retries, and
  // it is allowed even after an earlier session ended.
  function refresh(
    options: { restore?: boolean } = {},
  ): Promise<RefreshResult> {
    if (options.restore) needsLogin = null;
    if (needsLogin)
      return Promise.resolve({ status: "rejected", reason: needsLogin });
    if (inflight) return inflight;
    if (health === "degraded")
      return Promise.resolve({ status: "unavailable" });
    inflight = runRefresh(!options.restore).finally(() => {
      inflight = null;
    });
    return inflight;
  }

  // A request got 401 with `staleToken`. If the token was replaced meanwhile, just use that.
  function recoverFromUnauthorized(
    staleToken: string | null,
  ): Promise<RefreshResult> {
    if (session && session.accessToken !== staleToken)
      return Promise.resolve({ status: "ok", session });
    return refresh();
  }

  function ensureFresh(): void {
    if (!session) return;
    if (health === "degraded") {
      recovery?.wake();
      return;
    }
    if (
      health === "stalled" ||
      session.expiresAt - deps.now() <= wakeThresholdMs
    )
      void refresh();
  }

  // Page-lifecycle triggers plus the cross-tab channel. Timers in background tabs can be
  // delayed or frozen, so the token is re-checked whenever the page comes back.
  function attach(): () => void {
    peers();
    const onVisibility = (): void => {
      if (document.visibilityState === "visible") ensureFresh();
    };
    const onPageShow = (event: PageTransitionEvent): void => {
      if (event.persisted) ensureFresh();
    };
    const onOnline = (): void => ensureFresh();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("online", onOnline);
    schedule();
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("online", onOnline);
      clearTimeout(timer);
      timer = undefined;
      channel?.close();
      channel = null;
    };
  }

  return {
    getAccessToken: (): string | null => session?.accessToken ?? null,
    getSession: (): Session | null => session,
    getHealth: (): Health => health,
    subscribe(listener: (event: AuthEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    recoverFromUnauthorized,
    attach,
    // A login in this tab. Its token is not "newer than a refresh request" for the reuse check:
    // only tokens that arrive from refreshes or from other tabs are shared.
    signIn(user: User, next: Session): void {
      needsLogin = null;
      adopt(next, { notify: false });
      shared = null;
      announce({ type: "login", user, session: next });
    },
    // The user logged out here: forget the session and tell the other tabs.
    signOut(): void {
      clearLocal("logout");
      announce({ type: "logout", reason: "logout" });
    },
    // Forget the session without telling anyone (a restore that found no user).
    forget(): void {
      clearLocal("logout");
    },
  };
}

export const authSession: AuthSession = createAuthSession();
