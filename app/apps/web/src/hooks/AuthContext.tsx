import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import {
  authSession,
  type AuthEvent,
  type Health,
  type Session,
} from "../authSession";
import { ReloginDialog } from "../components/ReloginDialog";
import { hasActiveSocket } from "../socketLifecycle";
import type { User } from "../types";
import { rateLimitMessage } from "../rateLimitMessage";
import { clearSendQueue, keepSendQueueFor } from "../sendQueue";

export type Credentials = { username: string; password: string };
type AuthValue = {
  user: User | null;
  ready: boolean;
  // Refresh health for the connection indicator (F2): "degraded" while a failed refresh is
  // being retried, "stalled" once the retries ran out.
  sessionHealth: Health;
  // Set when the server ended the session; the login page explains it with ?reason=expired.
  endedReason: "expired" | null;
  login: (credentials: Credentials) => Promise<void>;
  register: (credentials: Credentials) => Promise<void>;
  logout: () => Promise<void>;
};
const AuthContext = createContext<AuthValue | null>(null);

const toSession = (accessToken: string, expiresAt: string): Session => ({
  accessToken,
  expiresAt: Date.parse(expiresAt),
});

export function AuthProvider({
  children,
}: {
  children: ReactNode;
}): ReactElement {
  const queryClient = useQueryClient();
  const [user, setUser] = useState<User | null>(null);
  const [ready, setReady] = useState(false);
  const [sessionHealth, setSessionHealth] = useState<Health>("ok");
  const [endedReason, setEndedReason] = useState<"expired" | null>(null);
  // The session ended after a long outage: keep the screen and ask for a new login (A1).
  const [reloginRequired, setReloginRequired] = useState(false);
  const activeUserId = useRef<string | null>(null);
  const previousHealth = useRef<Health>("ok");
  // Bumped by login/logout so a late auth response from a previous account lifecycle
  // can never re-apply its user, token, or socket after that lifecycle ended.
  const generation = useRef(0);

  const dropSession = useCallback(
    async (isCurrent: () => boolean = () => true): Promise<void> => {
      setUser(null);
      setReloginRequired(false);
      activeUserId.current = null;
      queryClient.clear();
      // Avoid loading the socket chunk when no socket was ever created (N07).
      if (!hasActiveSocket()) return;
      const { getSocket, disconnectSocket } = await import("../socket");
      // A lifecycle that started while the chunk loaded (e.g. another login) owns the
      // current socket now; this stale drop must not disconnect it (N03).
      if (!isCurrent()) return;
      if (getSocket()) disconnectSocket();
    },
    [queryClient],
  );

  const handleEvent = useCallback(
    (event: AuthEvent): void => {
      switch (event.type) {
        case "session": {
          // A rotated token (own timer, 401 recovery, or another tab) re-authenticates the
          // persistent socket in place; subscriptions and rooms stay intact (B3).
          if (!activeUserId.current) return;
          const captured = generation.current;
          void import("../socket").then(({ connectSocket, refreshSocketAuth }) => {
            if (captured !== generation.current || !activeUserId.current) return;
            if (hasActiveSocket()) refreshSocketAuth(event.session.accessToken);
            else connectSocket(event.session.accessToken);
          });
          return;
        }
        case "health": {
          const wasHealthy = previousHealth.current === "ok";
          previousHealth.current = event.health;
          setSessionHealth(event.health);
          // Requests that failed while refresh was unavailable can run again now.
          if (event.health === "ok" && !wasHealthy)
            void queryClient.refetchQueries({
              predicate: (query) => query.state.status === "error",
            });
          return;
        }
        case "ended": {
          if (event.reason === "network") {
            // Keep the user, the query cache, and everything typed; only ask to sign in again.
            setReloginRequired(true);
            return;
          }
          generation.current += 1;
          const captured = generation.current;
          setEndedReason(event.reason === "expired" ? "expired" : null);
          void dropSession(() => captured === generation.current);
          return;
        }
        case "peer-login": {
          generation.current += 1;
          const captured = generation.current;
          const changed = activeUserId.current !== event.user.id;
          if (changed) queryClient.clear();
          // The queued text belongs to the user who typed it (B1).
          keepSendQueueFor(event.user.id);
          activeUserId.current = event.user.id;
          setUser(event.user);
          setReloginRequired(false);
          setEndedReason(null);
          setReady(true);
          void import("../socket").then(
            ({ connectSocket, disconnectSocket }) => {
              if (captured !== generation.current) return;
              if (changed) disconnectSocket();
              connectSocket(event.session.accessToken);
            },
          );
        }
      }
    },
    [dropSession, queryClient],
  );

  const restoreSession = useCallback(
    async (isActive: () => boolean): Promise<void> => {
      const captured = generation.current;
      const alive = (): boolean =>
        captured === generation.current && isActive();
      try {
        const result = await authSession.refresh({ restore: true });
        if (!alive()) return;
        if (result.status !== "ok") {
          authSession.forget();
          await dropSession(alive);
          return;
        }
        const me = await api.api.auth.me.$get();
        if (!alive()) return;
        if (!me.ok) {
          authSession.forget();
          await dropSession(alive);
          return;
        }
        const restoredUser = (await me.json()).user;
        if (!alive()) return;
        if (activeUserId.current !== restoredUser.id) queryClient.clear();
        keepSendQueueFor(restoredUser.id);
        activeUserId.current = restoredUser.id;
        setUser(restoredUser);
        const { connectSocket } = await import("../socket");
        if (!alive()) return;
        connectSocket(result.session.accessToken);
      } catch {
        if (!alive()) return;
        authSession.forget();
        await dropSession(alive);
      } finally {
        if (alive()) setReady(true);
      }
    },
    [dropSession, queryClient],
  );

  useEffect(() => {
    let active = true;
    const detach = authSession.attach();
    const unsubscribe = authSession.subscribe(handleEvent);
    const restoreTimer = window.setTimeout(() => {
      void restoreSession(() => active);
    }, 0);
    return () => {
      active = false;
      // Invalidate every in-flight auth operation (login/logout/restore): their captured
      // generations no longer match, so a continuation resolving after unmount cannot create
      // a socket for an unmounted provider (N03).
      generation.current += 1;
      window.clearTimeout(restoreTimer);
      unsubscribe();
      detach();
    };
  }, [handleEvent, restoreSession]);

  async function login(credentials: Credentials): Promise<void> {
    generation.current += 1;
    const captured = generation.current;
    const response = await api.api.auth.login.$post({ json: credentials });
    const limited = rateLimitMessage(response);
    if (limited) throw new Error(limited);
    if (!response.ok)
      throw new Error(
        response.status === 401
          ? "사용자명 또는 비밀번호가 올바르지 않습니다"
          : "로그인 요청을 완료하지 못했습니다",
      );
    const data = await response.json();
    if (captured !== generation.current) return;
    // The same user signing in again (re-login dialog) keeps the cache; another user starts clean.
    if (activeUserId.current !== data.user.id) queryClient.clear();
    // Another user signing in takes over without the previous user's queued messages; the same
    // user (re-login dialog, expired session) keeps them (B1).
    keepSendQueueFor(data.user.id);
    activeUserId.current = data.user.id;
    authSession.signIn(data.user, toSession(data.accessToken, data.expiresAt));
    setUser(data.user);
    setReloginRequired(false);
    setEndedReason(null);
    // Keep socket.io-client out of the unauthenticated entry bundle; connect only after login succeeds.
    const { connectSocket, disconnectSocket } = await import("../socket");
    if (captured !== generation.current) return;
    disconnectSocket();
    connectSocket(data.accessToken);
  }

  async function register(credentials: Credentials): Promise<void> {
    generation.current += 1;
    const captured = generation.current;
    const response = await api.api.auth.register.$post({ json: credentials });
    const limited = rateLimitMessage(response);
    if (limited) throw new Error(limited);
    if (!response.ok)
      throw new Error(
        response.status === 409
          ? "이미 사용 중인 사용자명입니다"
          : "가입할 수 없습니다. 입력 내용을 확인해 주세요",
      );
    if (captured !== generation.current) return;
    await login(credentials);
  }

  async function logout(): Promise<void> {
    generation.current += 1;
    const captured = generation.current;
    // Stops the refresh timer and tells the other tabs before the request goes out.
    authSession.signOut();
    activeUserId.current = null;
    queryClient.clear();
    // Explicit logout: queued messages must not outlive the session (B1).
    clearSendQueue();
    // Skip the socket chunk entirely when this lifecycle never created a socket (N07).
    if (hasActiveSocket()) {
      const { getSocket, disconnectSocket } = await import("../socket");
      if (captured !== generation.current) return;
      if (getSocket()) disconnectSocket();
    }
    try {
      await api.api.auth.logout.$post();
    } finally {
      if (captured === generation.current) {
        setUser(null);
        setReloginRequired(false);
        setEndedReason(null);
      }
    }
  }

  return (
    <AuthContext.Provider
      value={{
        user,
        ready,
        sessionHealth,
        endedReason,
        login,
        register,
        logout,
      }}
    >
      {children}
      {user && reloginRequired && (
        <ReloginDialog
          username={user.username}
          onLogin={(password) => login({ username: user.username, password })}
          onLogout={() => void logout()}
        />
      )}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error("useAuth requires AuthProvider");
  return value;
}
