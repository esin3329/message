import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  getConnectionState,
  onMemberChanged,
  onRoomActivity,
  onRoomCreated,
  onRoomDeleted,
  onRoomUpdated,
  onSessionReady,
  subscribeConnectionState,
} from "../socket";
import {
  applyMemberCount,
  applyRoomActivity,
  applyRoomDeleted,
  applyRoomRenamed,
} from "../roomListCache";

// How long notices are collected before the lists they could not patch are refetched.
const refetchDelayMs = 300;

// F3: keeps the room lists live while the list screen is mounted. Notices that the cache can
// apply in place (rename, delete, member count, activity of a loaded room) never hit the
// network; anything else (a new room, a membership change of this user, a room outside the loaded
// pages, a reconnect that may have missed notices, a page restored from the back/forward cache)
// refetches the affected list once after a short quiet period.
export function useRoomListRealtime(selfId: string | undefined): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    const stale = new Set<"mine" | "discover" | "all">();
    let timer: number | undefined;
    const refetchSoon = (scope: "mine" | "discover" | "all"): void => {
      stale.add(scope);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const scopes = stale.has("all") ? ["all"] : [...stale];
        stale.clear();
        for (const scope of scopes)
          void queryClient.invalidateQueries({
            queryKey: scope === "all" ? ["rooms"] : ["rooms", scope],
          });
      }, refetchDelayMs);
    };

    const offCreated = onRoomCreated(() => refetchSoon("all"));
    const offUpdated = onRoomUpdated((update) => {
      // A rename can add rooms to, or drop them from, a search result.
      if (applyRoomRenamed(queryClient, update)) refetchSoon("discover");
    });
    const offDeleted = onRoomDeleted(({ roomId }) =>
      applyRoomDeleted(queryClient, roomId),
    );
    const offMembers = onMemberChanged((change) => {
      if (selfId && change.userId === selfId) {
        // This user joined or left (another tab, another device): the lists change sections.
        refetchSoon("all");
        return;
      }
      applyMemberCount(queryClient, change);
    });
    const offActivity = onRoomActivity((activity) => {
      const unplaced = applyRoomActivity(queryClient, activity, selfId);
      if (unplaced) refetchSoon(unplaced);
    });
    // Notices sent while the socket was down are gone. Once the connection was lost and its
    // successor finished setup (`session:ready`, when it starts receiving), the lists are
    // refetched.
    const lost = (): boolean =>
      getConnectionState() === "reconnecting" ||
      getConnectionState() === "offline";
    let disrupted = lost();
    const offState = subscribeConnectionState(() => {
      if (lost()) disrupted = true;
    });
    const offReady = onSessionReady((rooms) => {
      if (!disrupted || !rooms) return;
      disrupted = false;
      refetchSoon("all");
    });
    // A page restored from the back/forward cache shows what it showed when it was left.
    const onPageShow = (event: PageTransitionEvent): void => {
      if (event.persisted) refetchSoon("all");
    };
    window.addEventListener("pageshow", onPageShow);

    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pageshow", onPageShow);
      offCreated();
      offUpdated();
      offDeleted();
      offMembers();
      offActivity();
      offReady();
      offState();
    };
  }, [queryClient, selfId]);
}
