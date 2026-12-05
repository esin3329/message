import { useEffect, useState } from "react";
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
//
// F6: `mineUnverified` is true from the moment a notice arrives that may have changed *this user's*
// own room list (their membership, their own new room, activity of a room the list does not hold,
// a reconnect or a restored page) until the refetch it triggered has finished. In that window an
// empty "mine" cache is not known to be empty. Notices about other people's rooms or memberships
// do not set it. A notice still on its way to the browser cannot be seen here: that gap stays.
export function useRoomListRealtime(selfId: string | undefined): {
  mineUnverified: boolean;
} {
  const queryClient = useQueryClient();
  const [mineUnverified, setMineUnverified] = useState(false);
  useEffect(() => {
    const stale = new Set<"mine" | "discover" | "all">();
    let timer: number | undefined;
    let disposed = false;
    let unverified = false;
    // Counts the notices that raised the flag, so a refetch that started before a later notice
    // cannot clear what that notice raised.
    let epoch = 0;
    const refetchSoon = (
      scope: "mine" | "discover" | "all",
      affectsMine: boolean,
    ): void => {
      stale.add(scope);
      if (affectsMine) {
        epoch += 1;
        if (!unverified) {
          unverified = true;
          setMineUnverified(true);
        }
      }
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const scopes = stale.has("all") ? ["all"] : [...stale];
        stale.clear();
        const flushed = epoch;
        void Promise.all(
          scopes.map((scope) =>
            queryClient.invalidateQueries({
              queryKey: scope === "all" ? ["rooms"] : ["rooms", scope],
            }),
          ),
        ).finally(() => {
          if (disposed || !unverified || epoch !== flushed) return;
          unverified = false;
          setMineUnverified(false);
        });
      }, refetchDelayMs);
    };

    // Everyone's browse list gains the new room; only its creator's own list (they join it)
    // changes too.
    const offCreated = onRoomCreated((created) => {
      if (selfId !== undefined && created.createdById === selfId)
        refetchSoon("all", true);
      else refetchSoon("discover", false);
    });
    const offUpdated = onRoomUpdated((update) => {
      // A rename can add rooms to, or drop them from, a search result.
      if (applyRoomRenamed(queryClient, update)) refetchSoon("discover", false);
    });
    const offDeleted = onRoomDeleted(({ roomId }) =>
      applyRoomDeleted(queryClient, roomId),
    );
    const offMembers = onMemberChanged((change) => {
      if (selfId && change.userId === selfId) {
        // This user joined or left (another tab, another device): the lists change sections.
        refetchSoon("all", true);
        return;
      }
      applyMemberCount(queryClient, change);
    });
    const offActivity = onRoomActivity((activity) => {
      const unplaced = applyRoomActivity(queryClient, activity, selfId);
      if (unplaced) refetchSoon(unplaced, unplaced === "mine");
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
      refetchSoon("all", true);
    });
    // A page restored from the back/forward cache shows what it showed when it was left.
    const onPageShow = (event: PageTransitionEvent): void => {
      if (event.persisted) refetchSoon("all", true);
    };
    window.addEventListener("pageshow", onPageShow);

    return () => {
      disposed = true;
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
  return { mineUnverified };
}
