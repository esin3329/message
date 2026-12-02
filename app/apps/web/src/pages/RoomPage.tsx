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
  useInfiniteQuery,
  useQuery,
  useQueryClient,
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
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useFocusOnMount } from "../hooks/useFocusOnMount";
import { planLiveMerge } from "../messageOrder";
import { RoomSeqSync, type SyncBoundary } from "../messageSync";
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
    }
  | { key: string; kind: "boundary" }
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
  // B2: set when a reconnect gap was too big to pull forward at once; the marker it renders
  // loads the rest of the gap on demand.
  const [boundary, setBoundary] = useState<SyncBoundary | null>(null);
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
  // B1/B2: seq bookkeeping for this room. A live message that skips ahead, a sync:heads answer
  // that is ahead of us, or a reconnect all end in an afterSeq read whose rows are handed to the
  // same merge path as live messages, so the list shows each message exactly once.
  const fetchSlice = async (query: {
    afterSeq?: string;
    beforeSeq?: string;
    limit?: string;
  }): Promise<MessageSlice> => {
    const response = await api.api.rooms[":id"].messages.$get({
      param: { id: roomId },
      query,
    });
    if (!response.ok) throw new Error("메시지를 불러오지 못했습니다");
    const slice = await response.json();
    if (!("hasMore" in slice))
      throw new Error("메시지 응답 형식이 올바르지 않습니다");
    return slice;
  };
  const [seqSync] = useState(
    () =>
      new RoomSeqSync({
        fetchAfter: async (afterSeq): Promise<MessageSlice> =>
          fetchSlice({ afterSeq: String(afterSeq), limit: "100" }),
        // B2: the large-gap path — newest rows first, then backwards below them.
        fetchNewest: async (limit): Promise<MessageSlice> =>
          fetchSlice({ limit: String(limit) }),
        fetchBefore: async (beforeSeq, limit): Promise<MessageSlice> =>
          fetchSlice({ beforeSeq: String(beforeSeq), limit: String(limit) }),
        onBoundary: setBoundary,
      }),
  );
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
      if (!response.ok) throw new Error("대화방을 불러오지 못했습니다");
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
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }): Promise<MessagePage> => {
      const response = await api.api.rooms[":id"].messages.$get({
        param: { id: roomId },
        query: pageParam ? { cursor: pageParam } : {},
      });
      if (!response.ok)
        throw new Error(
          response.status === 403
            ? "대화방 참여자만 메시지를 볼 수 있습니다"
            : "메시지를 불러오지 못했습니다",
        );
      const page = await response.json();
      if (!("nextCursor" in page))
        throw new Error("메시지 응답 형식이 올바르지 않습니다");
      // The newest row of the first page is the baseline for gap detection (B1).
      if (pageParam === undefined) seqSync.init(page.messages[0]?.seq ?? 0);
      return page;
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
  // Deduplicate by id so a live message that arrives during initial history loading is not rendered twice
  // once the refetched page containing it resolves.
  const messages = useMemo(() => {
    const merged =
      messagesQuery.data?.pages
        .slice()
        .reverse()
        .flatMap((page) => page.messages.slice().reverse()) ?? [];
    const seen = new Set<string>();
    return merged.filter((message) => {
      if (seen.has(message.id)) return false;
      seen.add(message.id);
      return true;
    });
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
    if (boundary) {
      const index = marked.findIndex(
        (row) => row.kind === "message" && row.message.seq >= boundary.belowSeq,
      );
      if (index >= 0)
        marked.splice(index, 0, {
          key: `boundary:${boundary.belowSeq}`,
          kind: "boundary",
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
    return marked;
  }, [
    messages,
    queue.items,
    roomId,
    userId,
    username,
    boundary,
    readSeq,
    entryReadSeq,
  ]);
  const hasMore = Boolean(messagesQuery.hasNextPage);
  const fetchOlderPage = messagesQuery.fetchNextPage;

  // 초기 이력 응답 전이나 refetch/fetchNextPage 진행 중에 수신된 실시간 메시지는 응답이 캐시를 덮어쓸 때 유실되므로 보관한다 (N04).
  const pendingLive = useRef<ChatMessage[]>([]);
  // 재연결 refetch 직전에만 동기 설정되는 보관 플래그. 일반 진행 상태는 이벤트 시점의
  // queryClient.isFetching 동기 조회로 판정해, invalidate 호출과 live 수신이 같은 tick에
  // 일어나도(렌더 미러가 아직 이전 값인 창) 유실되지 않게 한다 (N04).
  const bufferingHistory = useRef(false);
  const updateMessages = useCallback(
    (message: ChatMessage) => {
      if (message.roomId !== roomId) return;
      const key = ["messages", roomId] as const;
      const current = queryClient.getQueryData<{
        pages: MessagePage[];
        pageParams: (string | undefined)[];
      }>(key);
      // 캐시에 이미 있는 id는 목록·알림 모두 다시 적용하지 않는다.
      const known =
        current?.pages.some((page) =>
          page.messages.some((item) => item.id === message.id),
        ) ?? false;
      if (known) return;
      // fetchStatus 기준으로 판정한다. isFetching은 fetchStatus==='fetching'만 세므로
      // retry 일시정지(paused)를 진행 중으로 보지 못하고, 그 사이 캐시에 직접 추가한 live가
      // 재개된 이력 응답 snapshot에 덮어써져 유실된다 (N04).
      const historyFetching =
        bufferingHistory.current ||
        queryClient.getQueryState(key)?.fetchStatus !== "idle";
      if (!current || historyFetching) {
        if (!pendingLive.current.some((item) => item.id === message.id)) {
          pendingLive.current.push(message);
          setLiveMessage({
            id: message.id,
            label: `${message.sender.username}: ${message.text}`,
          });
        }
        return;
      }
      // 서버 페이지는 createdAt DESC, id DESC다. 최신 30건 밖에 남은 오래된 buffered
      // live를 항상 pages[0] 맨 앞에 붙이면 최신 자리로 올라가고, 이미 알린 최신
      // 메시지를 그 오래된 메시지로 다시 덮는다 (N11). 총순서 자리에 넣고, 캐시에
      // 이미 있는 최신 메시지보다 오래된 경우에는 재공지하지 않는다.
      const merged = planLiveMerge(current.pages, message);
      if (merged.changed) {
        queryClient.setQueryData<{
          pages: MessagePage[];
          pageParams: (string | undefined)[];
        }>(key, (existing) => {
          if (!existing) return existing;
          const next = planLiveMerge(existing.pages, message);
          if (!next.changed) return existing;
          return { ...existing, pages: next.pages };
        });
      }
      // 같은 문구의 연속 메시지도 알리도록 메시지 id를 함께 추적 (key 재마운트로 live region 갱신).
      // 정산으로 들어온 오래된 메시지는 최신 알림을 유지한다 (N11).
      if (merged.announce) {
        setLiveMessage({
          id: message.id,
          label: `${message.sender.username}: ${message.text}`,
        });
      }
    },
    [queryClient, roomId],
  );
  // 진행 중인 이력 fetch가 없어진 시점에만 버퍼를 해제하고 병합한다. fetch 진행 중에 해제하면
  // 이후 도착하는 live가 캐시에 직접 추가됐다가 응답 snapshot에 덮어써져 유실된다 (N04).
  // data가 있는 종결 상태에서만 정산한다. 최종 오류처럼 data가 없는 상태에서 정산하면
  // updateMessages가 캐시 부재로 같은 메시지를 다시 버퍼에 넣고 알림 state를 갱신해,
  // 그 렌더가 observer options 이벤트를 유발하고 다시 정산을 부르는 루프가 된다 (N10).
  const settleHistoryBuffer = useCallback(() => {
    const key = ["messages", roomId] as const;
    // paused도 아직 종결이 아니다. retry 재개 시 처음 캡처한 oldPages로 응답이 완성되므로,
    // paused 사이에 정산해 캐시에 넣은 live는 그 snapshot에 덮어써져 유실된다 (N04).
    if (queryClient.getQueryState(key)?.fetchStatus !== "idle") return;
    if (!queryClient.getQueryData(key)) return;
    bufferingHistory.current = false;
    const buffered = pendingLive.current.splice(0);
    for (const message of buffered) updateMessages(message);
  }, [queryClient, roomId, updateMessages]);
  // 캐시가 처음 생기는 순간과, 동일 snapshot이라 데이터 identity가 변하지 않은 refetch 완료
  // 시점 모두에서 보관해 둔 실시간 메시지를 병합한다 (중복 검사는 updateMessages가 수행).
  // fetch 플래그를 deps에 포함해야 structural sharing으로 data가 그대로인 완료 전환도 잡힌다 (N04).
  useEffect(() => {
    if (bufferingHistory.current) return;
    if (!messagesQuery.data || pendingLive.current.length === 0) return;
    const buffered = pendingLive.current.splice(0);
    for (const message of buffered) updateMessages(message);
  }, [
    messagesQuery.data,
    messagesQuery.isPending,
    messagesQuery.isRefetching,
    messagesQuery.isFetchingNextPage,
    updateMessages,
  ]);

  // 어떤 경로의 refetch라도 완료되면 버퍼를 정산한다. join의 invalidate처럼 settle continuation이
  // 직접 붙지 않는 refetch가 같은-snapshot 응답으로 다음 React commit 전에 끝나면, structural
  // sharing으로 data identity와 fetch 플래그가 모두 그대로라 위 drain effect가 재실행되지 않고
  // 버퍼가 미정산 상태로 남는다 (N04). 캐시 이벤트 구독은 렌더 여부와 무관하게 완료 전환을 잡는다.
  // settleHistoryBuffer는 진행 중인 fetch가 있으면 early-return하므로 중복 호출은 안전하다.
  useEffect(() => {
    const hash = hashKey(["messages", roomId]);
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.query.queryHash === hash) settleHistoryBuffer();
    });
  }, [queryClient, roomId, settleHistoryBuffer]);

  useEffect(() => {
    let cleanup = (): void => {};
    let active = true;
    // Socket code is loaded only after authentication, keeping it out of the public login entry chunk.
    // The persistent socket survives token refresh, so listeners attach to the socket itself rather than a single generation.
    void import("../socket").then(
      ({
        onNewMessage,
        onRoomHeads,
        onSessionReady,
        onRoomUpdated,
        onRoomDeleted,
        onMemberChanged,
      }) => {
        if (!active) return;
        const offMessages = onNewMessage((message) => {
          if (message.roomId === roomId) seqSync.observe(message.seq);
          updateMessages(message);
        });
        const offHeads = onRoomHeads((heads) => {
          const head = heads.find((item) => item.roomId === roomId);
          if (head) seqSync.onHead(head.lastSeq);
        });
        // B2: session:ready replaces the old reconnect refetch. The heads it carries are the
        // anchor of an incremental afterSeq read, so reconnects cost O(gap), not O(pages).
        const offReady = onSessionReady((rooms) => {
          const head = rooms.find((item) => item.roomId === roomId);
          const state = queryClient.getQueryState(["messages", roomId]);
          // A room whose history never loaded fetches its newest page directly; its top seq
          // becomes the baseline, so no incremental read is needed here.
          if (head && state && state.dataUpdatedAt > 0)
            seqSync.onHead(head.lastSeq);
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
        cleanup = () => {
          offMessages();
          offHeads();
          offReady();
          offUpdated();
          offDeleted();
          offMembers();
        };
      },
    );
    return () => {
      active = false;
      cleanup();
    };
  }, [roomId, updateMessages, queryClient, navigate, seqSync]);

  useEffect(() => {
    seqSync.setDeliver(updateMessages);
  }, [seqSync, updateMessages]);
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
        seqSync.observe(message.seq);
        updateMessages(message);
      }),
    [roomId, seqSync, updateMessages],
  );
  useEffect(() => {
    if (!queue.items.some((item) => item.status === "sent")) return;
    dropSentMessages(new Set(messages.map((message) => message.id)));
  }, [messages, queue.items]);

  const join = async (): Promise<void> => {
    const response = await api.api.rooms[":id"].members.me.$post({
      param: { id: roomId },
    });
    if (!response.ok) {
      navigate("/rooms");
      return;
    }
    await queryClient.invalidateQueries({ queryKey: ["rooms"] });
    await queryClient.invalidateQueries({ queryKey: ["room", roomId] });
    await queryClient.invalidateQueries({ queryKey: ["messages", roomId] });
  };

  // C3: self-leave — the server drops this user's sockets from the room and tells the rest.
  const leave = async (): Promise<void> => {
    const response = await api.api.rooms[":id"].members.me.$delete({
      param: { id: roomId },
    });
    if (!response.ok) {
      setActionError("대화방에서 나가지 못했습니다");
      return;
    }
    await queryClient.invalidateQueries({ queryKey: ["rooms"] });
    navigate("/rooms");
  };

  // C3: owner-only rename.
  const rename = async (): Promise<void> => {
    const response = await api.api.rooms[":id"].$patch({
      param: { id: roomId },
      json: { name: roomNameDraft },
    });
    if (!response.ok) {
      setActionError(
        (response.status as number) === 403
          ? "방 소유자만 이름을 바꿀 수 있습니다"
          : "방 이름을 바꾸지 못했습니다",
      );
      return;
    }
    queryClient.setQueryData(["room", roomId], await response.json());
    setRenaming(false);
    setActionError("");
    await queryClient.invalidateQueries({ queryKey: ["rooms"] });
  };

  // C3: owner-only soft delete.
  const remove = async (): Promise<void> => {
    const response = await api.api.rooms[":id"].$delete({
      param: { id: roomId },
    });
    if (!response.ok) {
      // The route itself only answers 204/400; ownership failures come from the app-level
      // error handler, so the status is read as a plain number here.
      setActionError(
        (response.status as number) === 403
          ? "방 소유자만 삭제할 수 있습니다"
          : "방을 삭제하지 못했습니다",
      );
      return;
    }
    await queryClient.invalidateQueries({ queryKey: ["rooms"] });
    navigate("/rooms");
  };

  const loadOlder = useCallback(async () => {
    if (loadingPrevious.current || !hasMore) return;
    loadingPrevious.current = true;
    // Start buffering live messages synchronously, before the first render that mirrors
    // isFetchingNextPage into the query state: a live message arriving in this window must
    // not be appended to the cache directly, or the fetchNextPage snapshot clobbers it (N04).
    bufferingHistory.current = true;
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
      // Release buffering and merge whatever arrived during the page fetch (N04).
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

  const roomError = roomQuery.error?.message ?? "대화방을 찾을 수 없습니다";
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
            onClick={() => {
              void join();
            }}
          >
            대화방 참여하기 <span aria-hidden="true">→</span>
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
                    <BoundaryMarker
                      onLoad={() => void seqSync.loadBoundaryChunk()}
                    />
                  ) : row.kind === "unread" ? (
                    <div className="unread-divider" role="separator">
                      여기부터 안 읽음
                    </div>
                  ) : (
                    <MessageBubble
                      message={row.message}
                      own={row.message.senderId === user.id}
                      delivery={row.delivery}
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
              {messagesQuery.error.message}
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

// B2: renders where the reconnect backfill stopped. Its visibility is the trigger that fills
// the next window of the gap; when the gap closes the marker disappears.
function BoundaryMarker({ onLoad }: { onLoad: () => void }): ReactElement {
  const requested = useRef(false);
  useEffect(() => {
    if (requested.current) return;
    requested.current = true;
    onLoad();
  }, [onLoad]);
  return (
    <div className="sync-boundary">
      이 위에 더 오래된 메시지가 있습니다. 스크롤하면 불러옵니다…
    </div>
  );
}
