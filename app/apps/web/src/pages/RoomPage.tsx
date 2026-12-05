import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import {
  hashKey,
  skipToken,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type InfiniteData,
} from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { api } from "../api";
import { ChatInput } from "../components/ChatInput";
import {
  MessageBubble,
  type MessageDelivery,
} from "../components/MessageBubble";
import { ThemeToggle } from "../components/Inputs";
import { useAuth } from "../hooks/AuthContext";
import { useLoadMoreSentinel } from "../hooks/useLoadMoreSentinel";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useFocusOnMount } from "../hooks/useFocusOnMount";
import { planLiveMerge } from "../messageOrder";
import { layoutMessages, type MessageLayout } from "../messageLayout";
import { RoomSeqSync, type SyncBoundary } from "../messageSync";
import { ApiRequestError, errorMessage, requestError } from "../errorMessages";
import {
  onMemberChanged,
  onNewMessage,
  onRoomDeleted,
  onRoomHeads,
  onRoomUpdated,
  onSessionReady,
  useConnectionState,
} from "../socket";
import {
  dropSentMessages,
  keepSendQueueFor,
  removeQueued,
  retryQueued,
  subscribeSendConfirmed,
  useSendQueue,
} from "../sendQueue";
import type {
  ChatMessage,
  MessagePage,
  MessageSlice,
  RoomDetail,
} from "../types";

// A message list entry: a stored row, the sender's own row that is still being delivered, or a
// non-message marker (the B2 history boundary and the C4 unread divider).
type MessageRow =
  | {
      key: string;
      kind: "message";
      message: ChatMessage;
      delivery?: MessageDelivery;
      // F4: date divider / run continuation, derived from the neighbouring rows.
      layout?: MessageLayout | null;
    }
  | { key: string; kind: "boundary"; boundary: SyncBoundary }
  | { key: string; kind: "unread" };

export default function RoomPage(): ReactElement {
  const { roomId = "" } = useParams();
  return <RoomConversation key={roomId} roomId={roomId} />;
}

function RoomConversation({ roomId }: { roomId: string }): ReactElement {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const listRef = useRef<VirtuosoHandle>(null);
  const loadingPrevious = useRef(false);
  const [firstItemIndex, setFirstItemIndex] = useState(1_000_000);
  const [isPrepending, setIsPrepending] = useState(false);
  const pendingPrependCount = useRef(0);
  const queue = useSendQueue();
  const boundaryKey = ["message-boundaries", roomId] as const;
  const { data: boundaries } = useQuery<SyncBoundary[]>({
    queryKey: boundaryKey,
    queryFn: skipToken,
  });
  // C4: the read position of this visit; the unread divider sits above the first row past it.
  const [readSeq, setReadSeq] = useState<number | null>(null);
  // The entry position, frozen at arrival: the divider appears once per visit (above what was
  // unread on arrival) and does not flicker while later marks advance.
  const [entryReadSeq, setEntryReadSeq] = useState(0);
  const entryReadSet = useRef(false);
  const [atBottom, setAtBottom] = useState(true);
  const [documentVisible, setDocumentVisible] = useState(true);
  const [renaming, setRenaming] = useState(false);
  const [roomNameDraft, setRoomNameDraft] = useState("");
  const [actionError, setActionError] = useState("");
  const [joining, setJoining] = useState(false);
  const [seqSync] = useState(() => {
    const fetchSlice = async (cursor: {
      afterSeq?: string;
      beforeSeq?: string;
    }): Promise<MessageSlice> => {
      const response = await api.api.rooms[":id"].messages.$get({
        param: { id: roomId },
        query: { ...cursor, limit: "100" },
      });
      if (!response.ok) throw new Error("메시지를 불러오지 못했습니다");
      const slice = await response.json();
      if (!("hasMore" in slice))
        throw new Error("메시지 응답 형식이 올바르지 않습니다");
      return slice;
    };
    return new RoomSeqSync(
      {
        fetchAfter: (afterSeq) => fetchSlice({ afterSeq: String(afterSeq) }),
        fetchNewest: () => fetchSlice({}),
        fetchBefore: (beforeSeq) =>
          fetchSlice({ beforeSeq: String(beforeSeq) }),
        onBoundaries: (next) => queryClient.setQueryData(boundaryKey, next),
      },
      boundaries,
    );
  });
  const [liveMessage, setLiveMessage] = useState<{
    id: string;
    label: string;
  } | null>(null);
  // C1: the room screen reads one room, not the whole list.
  const roomQuery = useQuery({
    queryKey: ["room", roomId],
    queryFn: async (): Promise<RoomDetail | null> => {
      const response = await api.api.rooms[":id"].$get({
        param: { id: roomId },
      });
      if (response.status === 404) return null;
      if (!response.ok) throw await requestError(response);
      return response.json();
    },
  });
  const room = roomQuery.data;
  const member = Boolean(room?.isMember);
  // C4: seed this visit's read position once, from the room detail.
  useEffect(() => {
    if (!room?.isMember || entryReadSet.current) return;
    entryReadSet.current = true;
    const start = room.lastReadSeq ?? 0;
    setEntryReadSeq(start);
    setReadSeq(start);
  }, [room]);
  const messagesQuery = useInfiniteQuery({
    queryKey: ["messages", roomId],
    enabled: member,
    // Cached history survives visits and reconnects. B2 reconciles only the new range.
    staleTime: Infinity,
    refetchOnMount: false,
    refetchOnReconnect: false,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }): Promise<MessagePage> => {
      const response = await api.api.rooms[":id"].messages.$get({
        param: { id: roomId },
        query: pageParam ? { cursor: pageParam } : {},
      });
      if (!response.ok) throw await requestError(response);
      const page = await response.json();
      if (!("nextCursor" in page)) throw new ApiRequestError("UNKNOWN", 200);
      return page;
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
  // Deduplicate by id so a live message that arrives during initial history loading is not rendered twice
  // once the refetched page containing it resolves.
  const hasMore = Boolean(messagesQuery.hasNextPage);
  const messages = useMemo(() => {
    const merged =
      messagesQuery.data?.pages
        .slice()
        .reverse()
        .flatMap((page) => page.messages.slice().reverse()) ?? [];
    const seen = new Set<string>();
    return merged
      .filter((message) => {
        if (seen.has(message.id)) return false;
        seen.add(message.id);
        return true;
      })
      .sort((a, b) => a.seq - b.seq);
  }, [messagesQuery.data]);
  // The sender's own queued messages follow the stored ones: "sending"/"failed" entries, and
  // acked rows that the list does not show yet (they keep the stored id as key, so the bubble
  // does not remount when the list takes over).
  const userId = user?.id;
  const username = user?.username;
  const rows = useMemo(() => {
    const listed: MessageRow[] = messages.map((message) => ({
      key: message.id,
      kind: "message",
      message,
    }));
    if (userId && username) {
      const shown = new Set(messages.map((message) => message.id));
      for (const item of queue.items) {
        if (item.roomId !== roomId || item.userId !== userId) continue;
        if (item.status === "sent" && item.message) {
          if (!shown.has(item.message.id))
            listed.push({
              key: item.message.id,
              kind: "message",
              message: item.message,
            });
          continue;
        }
        if (item.status === "sent") continue;
        listed.push({
          key: `local:${item.clientId}`,
          kind: "message",
          message: {
            id: `local:${item.clientId}`,
            roomId,
            senderId: userId,
            seq: 0,
            text: item.text,
            createdAt: item.createdAt,
            sender: { id: userId, username },
            clientId: item.clientId,
          },
          delivery: {
            status: item.status,
            note: item.status === "failed" ? item.error : item.notice,
            onRetry: () => retryQueued(item.clientId),
            onDelete: () => removeQueued(item.clientId),
          },
        });
      }
    }
    // B2: the boundary marker sits above the newest backfilled block. C4: the unread divider
    // sits above the first row that was unread on arrival; it does not come back for later
    // marks of this visit, so live messages do not make it flicker.
    const marked = [...listed];
    for (const boundary of boundaries ?? []) {
      const index = marked.findIndex(
        (row) =>
          row.kind === "message" && row.message.seq >= boundary.beforeSeq,
      );
      if (index >= 0)
        marked.splice(index, 0, {
          key: `boundary:${boundary.beforeSeq}`,
          kind: "boundary",
          boundary,
        });
    }
    if (readSeq !== null && readSeq <= entryReadSeq) {
      const index = marked.findIndex(
        (row) =>
          row.kind === "message" &&
          row.message.seq > entryReadSeq &&
          row.message.senderId !== userId,
      );
      if (index >= 0)
        marked.splice(index, 0, { key: "unread-divider", kind: "unread" });
    }
    // F4: dividers and grouping come last, after every marker is in place: a marker ends a run.
    const layouts = layoutMessages(marked, { historyStart: !hasMore });
    return marked.map((row, index) =>
      row.kind === "message" ? { ...row, layout: layouts[index] } : row,
    );
  }, [
    messages,
    queue.items,
    roomId,
    userId,
    username,
    boundaries,
    readSeq,
    entryReadSeq,
    hasMore,
  ]);
  const fetchOlderPage = messagesQuery.fetchNextPage;

  // InfiniteQuery can still replace data while loading initial or older history (N04).
  // Incremental sync merges into the current cache after any such write.
  const pendingHistoryMerge = useRef<ChatMessage[]>([]);
  const initialHeadSet = useRef(false);
  const updateMessages = useCallback(
    (batch: ChatMessage[]) => {
      const key = ["messages", roomId] as const;
      const current = queryClient.getQueryData<InfiniteData<MessagePage>>(key);
      if (
        !current ||
        loadingPrevious.current ||
        queryClient.getQueryState(key)?.fetchStatus !== "idle"
      ) {
        pendingHistoryMerge.current.push(...batch);
        return;
      }

      let pages = current.pages;
      let announcement: ChatMessage | undefined;
      let prepended = 0;
      const oldestSeq = pages.reduce(
        (oldest, page) =>
          page.messages.reduce(
            (seq, message) => Math.min(seq, message.seq),
            oldest,
          ),
        Number.POSITIVE_INFINITY,
      );
      for (const message of batch) {
        const merged = planLiveMerge(pages, message);
        if (!merged.changed) continue;
        pages = merged.pages;
        if (merged.announce) announcement = message;
        if (Number.isFinite(oldestSeq) && message.seq < oldestSeq)
          prepended += 1;
      }
      if (pages === current.pages) return;
      if (prepended) {
        pendingPrependCount.current = prepended;
        setIsPrepending(true);
        setFirstItemIndex((index) => Math.max(1, index - prepended));
      }
      queryClient.setQueryData(key, { ...current, pages });
      // Older recovered rows must not replace the latest announcement (N11).
      if (announcement)
        setLiveMessage({
          id: announcement.id,
          label: `${announcement.sender.username}: ${announcement.text}`,
        });
    },
    [queryClient, roomId],
  );

  const settleHistoryBuffer = useCallback(() => {
    const key = ["messages", roomId] as const;
    // Paused queries may still overwrite the cache. An error without data must not
    // put the same batch back into the buffer and trigger a cache event loop (N04/N10).
    if (
      loadingPrevious.current ||
      queryClient.getQueryState(key)?.fetchStatus !== "idle"
    )
      return;
    const current = queryClient.getQueryData<InfiniteData<MessagePage>>(key);
    if (!current) return;
    const buffered = pendingHistoryMerge.current.splice(0);
    if (buffered.length) updateMessages(buffered);
    if (initialHeadSet.current) return;
    initialHeadSet.current = true;
    const newest = current.pages.reduce(
      (head, page) =>
        page.messages.reduce(
          (seq, message) => Math.max(seq, message.seq),
          head,
        ),
      0,
    );
    seqSync.init(newest);
  }, [queryClient, roomId, seqSync, updateMessages]);

  useEffect(() => {
    seqSync.setDeliver(updateMessages);
    const hash = hashKey(["messages", roomId]);
    const offCache = queryClient.getQueryCache().subscribe((event) => {
      if (event.query.queryHash === hash) settleHistoryBuffer();
    });
    // A revisit can start with cached pages and never execute the initial query function.
    settleHistoryBuffer();
    return offCache;
  }, [queryClient, roomId, seqSync, settleHistoryBuffer, updateMessages]);

  useEffect(() => {
    // The persistent socket survives token refresh, so listeners attach to the socket itself rather than a single generation.
    const offMessages = onNewMessage((message) => {
      if (message.roomId === roomId) seqSync.receive(message);
    });
    const offHeads = onRoomHeads((heads) => {
      const head = heads.find((item) => item.roomId === roomId);
      if (head) seqSync.onHead(head.lastSeq);
    });
    const offReady = onSessionReady((rooms) => {
      const head = rooms?.find((item) => item.roomId === roomId);
      seqSync.onSessionReady(rooms ? (head?.lastSeq ?? 0) : null);
    });
    // C3: room lifecycle notices update the screen in place.
    const offUpdated = onRoomUpdated((update) => {
      if (update.roomId !== roomId) return;
      queryClient.setQueryData<RoomDetail>(["room", roomId], (current) =>
        current ? { ...current, name: update.name } : current,
      );
    });
    const offDeleted = onRoomDeleted((update) => {
      if (update.roomId !== roomId) return;
      queryClient.setQueryData(["room", roomId], null);
      void queryClient.invalidateQueries({ queryKey: ["rooms"] });
      navigate("/rooms");
    });
    const offMembers = onMemberChanged((change) => {
      if (change.roomId !== roomId) return;
      // A former owner's departure can also change the caller's role.
      void queryClient.invalidateQueries({ queryKey: ["room", roomId] });
      void queryClient.invalidateQueries({ queryKey: ["rooms"] });
    });
    return () => {
      offMessages();
      offHeads();
      offReady();
      offUpdated();
      offDeleted();
      offMembers();
      seqSync.onSessionReady(null);
    };
  }, [roomId, queryClient, navigate, seqSync]);

  // Another account must never see or send this account's queued text.
  useEffect(() => {
    if (userId) keepSendQueueFor(userId);
  }, [userId]);
  // An acked own message joins the list through the normal merge path; once the list shows the
  // stored row, its queue entry is redundant and is dropped (below).
  useEffect(
    () =>
      subscribeSendConfirmed((message) => {
        if (message.roomId !== roomId) return;
        seqSync.receive(message);
      }),
    [roomId, seqSync],
  );
  useEffect(() => {
    if (!queue.items.some((item) => item.status === "sent")) return;
    dropSentMessages(new Set(messages.map((message) => message.id)));
  }, [messages, queue.items]);

  // F5: a failed action keeps the screen and says why (role="alert"); the code decides the text.
  const attempt = async (action: () => Promise<void>): Promise<void> => {
    setActionError("");
    try {
      await action();
    } catch (failure) {
      setActionError(errorMessage(failure));
    }
  };

  const join = async (): Promise<void> => {
    if (joining) return;
    setJoining(true);
    await attempt(async () => {
      const response = await api.api.rooms[":id"].members.me.$post({
        param: { id: roomId },
      });
      if (!response.ok) throw await requestError(response);
      await queryClient.invalidateQueries({ queryKey: ["rooms"] });
      await queryClient.invalidateQueries({ queryKey: ["room", roomId] });
      await queryClient.invalidateQueries({ queryKey: ["messages", roomId] });
    });
    setJoining(false);
  };

  // C3: self-leave — the server drops this user's sockets from the room and tells the rest.
  const leave = (): Promise<void> =>
    attempt(async () => {
      const response = await api.api.rooms[":id"].members.me.$delete({
        param: { id: roomId },
      });
      if (!response.ok) throw await requestError(response);
      await queryClient.invalidateQueries({ queryKey: ["rooms"] });
      navigate("/rooms");
    });

  // C3: owner-only rename.
  const rename = (): Promise<void> =>
    attempt(async () => {
      const response = await api.api.rooms[":id"].$patch({
        param: { id: roomId },
        json: { name: roomNameDraft },
      });
      if (!response.ok) throw await requestError(response);
      queryClient.setQueryData(["room", roomId], await response.json());
      setRenaming(false);
      await queryClient.invalidateQueries({ queryKey: ["rooms"] });
    });

  // C3: owner-only soft delete.
  const remove = (): Promise<void> =>
    attempt(async () => {
      const response = await api.api.rooms[":id"].$delete({
        param: { id: roomId },
      });
      if (!response.ok) throw await requestError(response);
      await queryClient.invalidateQueries({ queryKey: ["rooms"] });
      navigate("/rooms");
    });

  const loadOlder = useCallback(async () => {
    if (loadingPrevious.current || !hasMore) return;
    loadingPrevious.current = true;
    setIsPrepending(true);
    try {
      const before = queryClient.getQueryData<{
        pages: MessagePage[];
        pageParams: (string | undefined)[];
      }>(["messages", roomId]);
      const knownIds = new Set(
        before?.pages.flatMap((page) =>
          page.messages.map((message) => message.id),
        ) ?? [],
      );
      const result = await fetchOlderPage();
      // 실제로 새로 추가된 고유 메시지 id 수만큼만 창을 이동한다.
      // 취소되었거나 중복 id만 있는 응답은 firstItemIndex를 건드리지 않는다 (F07).
      if (result.status === "success") {
        const beforeCount = before?.pages.length ?? 0;
        const newPages = result.data.pages.slice(beforeCount);
        const added = new Set(
          newPages
            .flatMap((page) => page.messages)
            .map((message) => message.id)
            .filter((id) => !knownIds.has(id)),
        ).size;
        if (added > 0) {
          pendingPrependCount.current = added;
          setFirstItemIndex((index) => Math.max(1, index - added));
        } else {
          setIsPrepending(false);
        }
      } else {
        setIsPrepending(false);
      }
    } finally {
      loadingPrevious.current = false;
      settleHistoryBuffer();
    }
  }, [hasMore, fetchOlderPage, queryClient, roomId, settleHistoryBuffer]);

  // Prepend 데이터가 렌더에 반영된 후에만 isPrepending을 해제해 followOutput 차단을 유지한다 (F07).
  useEffect(() => {
    if (!isPrepending || pendingPrependCount.current === 0) return;
    pendingPrependCount.current = 0;
    setIsPrepending(false);
  }, [messages, isPrepending]);

  // C4: entering a room with unread messages scrolls to the divider, not the bottom.
  const initialScrollDone = useRef(false);
  useEffect(() => {
    if (initialScrollDone.current || !rows.length) return;
    const divider = rows.findIndex((row) => row.kind === "unread");
    initialScrollDone.current = true;
    if (divider >= 0)
      requestAnimationFrame(() =>
        listRef.current?.scrollToIndex({
          index: divider,
          align: "start",
          behavior: "auto",
        }),
      );
  }, [rows]);

  // C4: read position advances when the newest row is visible at the bottom of a visible tab.
  useEffect(() => {
    const onVisibility = (): void =>
      setDocumentVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);
  const lastMarkedSeq = useRef(0);
  useEffect(() => {
    if (!member || readSeq === null || !atBottom || !documentVisible) return;
    const message = messages.at(-1);
    if (!message || message.seq <= lastMarkedSeq.current) return;
    const { id, seq } = message;
    const timer = window.setTimeout(() => {
      if (lastMarkedSeq.current >= seq) return;
      lastMarkedSeq.current = seq;
      void api.api.rooms[":id"].read
        .$put({ param: { id: roomId }, json: { messageId: id } })
        .then(async (response) => {
          if (!response.ok) {
            if (lastMarkedSeq.current === seq) lastMarkedSeq.current = 0;
            return;
          }
          const mark = await response.json();
          setReadSeq((current) =>
            Math.max(current ?? 0, mark.lastReadSeq ?? seq),
          );
          queryClient.setQueryData<RoomDetail | null>(
            ["room", roomId],
            (current) =>
              current && (current.lastReadSeq ?? 0) < (mark.lastReadSeq ?? 0)
                ? { ...current, ...mark }
                : current,
          );
          await queryClient.invalidateQueries({ queryKey: ["rooms"] });
        })
        .catch(() => {
          if (lastMarkedSeq.current === seq) lastMarkedSeq.current = 0;
        });
    }, 500);
    return () => window.clearTimeout(timer);
  }, [
    member,
    readSeq,
    atBottom,
    documentVisible,
    messages,
    roomId,
    queryClient,
  ]);

  // F5: a failed lookup goes through the central mapping; a missing room (404) is not an error.
  const roomError = roomQuery.isError
    ? errorMessage(roomQuery.error)
    : "대화방을 찾을 수 없습니다";
  useDocumentTitle(
    roomQuery.isPending
      ? "불러오는 중"
      : room && user && !roomQuery.isError
        ? room.name
        : roomError,
  );
  const headingRef = useFocusOnMount<HTMLHeadingElement>(!roomQuery.isPending);

  if (roomQuery.isPending)
    return <main className="loading-screen">대화방 불러오는 중…</main>;
  if (roomQuery.isError || !room || !user)
    return (
      <main className="loading-screen">
        <h1 ref={headingRef} tabIndex={-1}>
          {roomError}.
        </h1>
        {roomQuery.isError && (
          <button
            type="button"
            className="quiet-button"
            onClick={() => void roomQuery.refetch()}
          >
            다시 시도
          </button>
        )}
        <Link to="/rooms">목록으로</Link>
      </main>
    );

  return (
    <main className="chat-layout">
      <header className="chat-header">
        <Link className="back-button" to="/rooms" aria-label="대화방 목록으로">
          ←
        </Link>
        <div className="chat-title">
          <span className="room-mark">#</span>
          <div>
            {renaming ? (
              <form
                className="rename-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void rename();
                }}
              >
                <input
                  aria-label="새 방 이름"
                  value={roomNameDraft}
                  onChange={(event) => setRoomNameDraft(event.target.value)}
                  autoFocus
                />
                <button type="submit" className="quiet-button">
                  저장
                </button>
                <button
                  type="button"
                  className="quiet-button"
                  onClick={() => setRenaming(false)}
                >
                  취소
                </button>
              </form>
            ) : (
              <h1 ref={headingRef} tabIndex={-1}>
                {room.name}
              </h1>
            )}
            <p>{room.memberCount}명이 함께하는 대화</p>
          </div>
        </div>
        <div className="header-actions">
          <ThemeToggle />
          {member && (
            <div className="room-actions">
              {room.role === "owner" && (
                <>
                  <button
                    className="quiet-button"
                    onClick={() => {
                      setRoomNameDraft(room.name);
                      setRenaming(true);
                    }}
                  >
                    이름 변경
                  </button>
                  <button
                    className="quiet-button"
                    onClick={() => {
                      if (
                        window.confirm(
                          "방을 삭제하시겠습니까? 삭제한 방은 되돌릴 수 없습니다.",
                        )
                      )
                        void remove();
                    }}
                  >
                    방 삭제
                  </button>
                </>
              )}
              <button className="quiet-button" onClick={() => void leave()}>
                나가기
              </button>
            </div>
          )}
          <button
            className="quiet-button"
            onClick={async () => {
              await logout();
              navigate("/login");
            }}
          >
            로그아웃
          </button>
        </div>
      </header>
      <ConnectionBanner />
      {actionError && (
        <p className="form-error" role="alert">
          {actionError}
        </p>
      )}
      {!member ? (
        <section className="join-panel">
          <span className="join-star" aria-hidden="true">
            ✳
          </span>
          <h2>이 대화에 참여해 보세요</h2>
          <p>대화방에 참여하면 메시지 기록을 읽고 대화를 나눌 수 있어요.</p>
          <button
            className="primary-button"
            disabled={joining}
            aria-busy={joining}
            onClick={() => {
              void join();
            }}
          >
            {joining ? "참여하는 중…" : "대화방 참여하기"}{" "}
            <span aria-hidden="true">→</span>
          </button>
        </section>
      ) : (
        <>
          <section className="conversation" aria-label={`${room.name} 메시지`}>
            {rows.length > 0 ? (
              <Virtuoso
                key={roomId}
                ref={listRef}
                data={rows}
                firstItemIndex={firstItemIndex}
                alignToBottom
                atBottomStateChange={setAtBottom}
                initialTopMostItemIndex={
                  rows.length
                    ? { index: rows.length - 1, align: "end" }
                    : undefined
                }
                computeItemKey={(_index, row) => row.key}
                startReached={() => {
                  void loadOlder();
                }}
                followOutput={(isAtBottom) => {
                  if (isPrepending) return false;
                  const last = rows.at(-1);
                  const own =
                    last?.kind === "message" &&
                    last.message.senderId === user.id;
                  return isAtBottom || own ? "auto" : false;
                }}
                itemContent={(_index, row) =>
                  row.kind === "boundary" ? (
                    <BoundaryMarker sync={seqSync} boundary={row.boundary} />
                  ) : row.kind === "unread" ? (
                    <div className="unread-divider" role="separator">
                      여기부터 안 읽음
                    </div>
                  ) : (
                    <MessageBubble
                      message={row.message}
                      own={row.message.senderId === user.id}
                      delivery={row.delivery}
                      layout={row.layout}
                    />
                  )
                }
                components={{
                  Footer: () =>
                    messagesQuery.isFetchingNextPage ? (
                      <p className="history-loading">
                        이전 메시지를 불러오는 중…
                      </p>
                    ) : null,
                }}
              />
            ) : (
              <div className="conversation-empty">
                첫 메시지를 남겨 대화를 시작해 보세요.
              </div>
            )}
            <div
              className="sr-only"
              role="status"
              aria-live="polite"
              aria-atomic="true"
              aria-label="새 메시지 알림"
            >
              {liveMessage ? (
                <span key={liveMessage.id}>{liveMessage.label}</span>
              ) : null}
            </div>
          </section>
          {messagesQuery.isError && (
            <p className="form-error" role="alert">
              {errorMessage(messagesQuery.error)}{" "}
              <button
                type="button"
                className="quiet-button"
                onClick={() => {
                  void (messagesQuery.isFetchNextPageError
                    ? messagesQuery.fetchNextPage()
                    : messagesQuery.refetch());
                }}
              >
                다시 시도
              </button>
            </p>
          )}
          <ChatInput
            roomId={roomId}
            userId={user.id}
            onSent={() => {
              // The optimistic bubble is rendered on the next frame; scroll to it then.
              requestAnimationFrame(() =>
                listRef.current?.scrollToIndex({
                  index: "LAST",
                  align: "end",
                  behavior: "auto",
                }),
              );
            }}
          />
        </>
      )}
    </main>
  );
}

// The marker can be rendered by Virtuoso before it is visible in the scroll viewport.
function BoundaryMarker({
  sync,
  boundary,
}: {
  sync: RoomSeqSync;
  boundary: SyncBoundary;
}): ReactElement {
  const load = useCallback(() => {
    void sync.loadBoundaryChunk(boundary);
  }, [sync, boundary]);
  const sentinel = useLoadMoreSentinel(load);
  return (
    <div className="sync-boundary" ref={sentinel}>
      <p>여기 사이에 메시지가 더 있습니다</p>
      <button type="button" className="quiet-button" onClick={load}>
        이전 메시지 불러오기
      </button>
    </div>
  );
}

// F2: connection banner. It stays out of the way until a connection that was working is lost;
// the first, healthy connect never shows it. After a loss it shows "연결됨" for one second once
// the socket is back. Typing and sending stay available throughout: unsent text waits in the
// B1 queue and goes out when the connection returns.
const connectedNoticeMs = 1000;
function ConnectionBanner(): ReactElement {
  const state = useConnectionState();
  const lost = state === "reconnecting" || state === "offline";
  const [phase, setPhase] = useState<"ok" | "lost" | "recovered">(
    lost ? "lost" : "ok",
  );
  if (lost && phase !== "lost") setPhase("lost");
  else if (phase === "lost" && state === "connected") setPhase("recovered");
  useEffect(() => {
    if (phase !== "recovered") return;
    const timer = window.setTimeout(() => setPhase("ok"), connectedNoticeMs);
    return () => window.clearTimeout(timer);
  }, [phase]);

  let text = "";
  if (phase === "recovered") text = "연결됨";
  else if (phase === "lost")
    text =
      state === "offline"
        ? "오프라인 상태입니다. 연결되면 자동으로 전송됩니다."
        : "다시 연결하는 중…";
  // The region stays mounted while empty so assistive technology announces the changes.
  return (
    <div role="status" aria-live="polite" aria-label="연결 상태">
      {text && (
        <p
          className={
            phase === "recovered"
              ? "connection-banner connection-banner-ok"
              : "connection-banner"
          }
        >
          {text}
        </p>
      )}
    </div>
  );
}
