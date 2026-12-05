import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "../hooks/ThemeContext";
import { resetInitialScreenForTests } from "../hooks/useFocusOnMount";
import {
  bindSendTransport,
  clearSendQueue,
  getSendQueueState,
  resolveQueuedFromLive,
  sendTransportStateChanged,
  type SendOutcome,
} from "../sendQueue";
import type { ChatMessage } from "../types";
import RoomPage from "./RoomPage";
import { HeadsPoller, headsIntervalMs, type RoomHead } from "../messageSync";

const hub = vi.hoisted(() => ({
  live: new Set<(message: unknown) => void>(),
  heads: new Set<(rooms: { roomId: string; lastSeq: number }[]) => void>(),
  ready: new Set<(rooms: RoomHead[] | null) => void>(),
  currentReady: null as RoomHead[] | null,
  roomsGet: vi.fn(),
  roomGet: vi.fn(),
  roomPatch: vi.fn(),
  roomDelete: vi.fn(),
  joinPost: vi.fn(),
  leaveDelete: vi.fn(),
  readPut: vi.fn(),
  messagesGet: vi.fn(),
  // The list's "scrolled to the top" callback; tests call it to load an older page.
  startReached: null as null | (() => void),
}));

vi.mock("../hooks/AuthContext", () => ({
  useAuth: () => ({
    user: { id: "user-1", username: "alice" },
    logout: vi.fn(),
  }),
}));
vi.mock("../api", () => ({
  api: {
    api: {
      rooms: Object.assign(
        { $get: hub.roomsGet },
        {
          ":id": {
            $get: hub.roomGet,
            $patch: hub.roomPatch,
            $delete: hub.roomDelete,
            read: { $put: hub.readPut },
            messages: { $get: hub.messagesGet },
            members: { me: { $post: hub.joinPost, $delete: hub.leaveDelete } },
          },
        },
      ),
    },
  },
}));
// The real socket.ts forwards message:new to the send queue and to every listener; the same
// two steps are repeated by liveArrives() below.
vi.mock("../socket", () => ({
  getSocket: () => null,
  onNewMessage: (listener: (message: unknown) => void) => {
    hub.live.add(listener);
    return () => hub.live.delete(listener);
  },
  onSocketConnect: () => () => {},
  onRoomHeads: (
    listener: (rooms: { roomId: string; lastSeq: number }[]) => void,
  ) => {
    hub.heads.add(listener);
    return () => hub.heads.delete(listener);
  },
  onSessionReady: (listener: (rooms: RoomHead[] | null) => void) => {
    hub.ready.add(listener);
    if (hub.currentReady) listener(hub.currentReady);
    return () => hub.ready.delete(listener);
  },
  onRoomUpdated: () => () => {},
  onRoomDeleted: () => () => {},
  onMemberChanged: () => () => {},
  onRoomCreated: () => () => {},
  onRoomActivity: () => () => {},
  subscribeConnectionState: () => () => {},
  getConnectionState: () => "connected",
  useConnectionState: () => "connected",
}));
// Virtuoso renders nothing in jsdom (no layout); a plain list keeps the rows observable.
vi.mock("react-virtuoso", () => ({
  Virtuoso: ({
    data,
    itemContent,
    computeItemKey,
    startReached,
  }: {
    data: unknown[];
    itemContent: (index: number, item: unknown) => React.ReactNode;
    computeItemKey?: (index: number, item: unknown) => React.Key;
    startReached?: () => void;
  }) => {
    hub.startReached = startReached ?? null;
    return (
      <div>
        {data.map((item, index) => (
          // Keyed like the real Virtuoso (computeItemKey). Keying by index remounted every row
          // behind a row that appeared or disappeared (the unread divider goes away when the
          // read mark lands), detaching a button between the test's lookup and its click.
          <div key={computeItemKey ? computeItemKey(index, item) : index}>
            {itemContent(index, item)}
          </div>
        ))}
      </div>
    );
  },
}));

// C1: the room screen now reads one room (GET /api/rooms/:id), not the whole list.
const room = {
  id: "room-1",
  name: "잡담방",
  createdAt: "2026-01-01T00:00:00.000Z",
  memberCount: 2,
  isMember: true,
  role: "member",
  createdBy: null,
  lastMessageAt: null,
  unreadCount: 0,
  lastReadMessageId: null,
  lastReadSeq: null,
};

function row(seq: number, extra: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: `m${seq}`,
    roomId: "room-1",
    senderId: "user-2",
    seq,
    text: `메시지 ${seq}`,
    createdAt: new Date(1_800_000_000_000 + seq * 1000).toISOString(),
    sender: { id: "user-2", username: "bob" },
    ...extra,
  };
}

function deferredResponse() {
  let resolve!: (response: unknown) => void;
  const promise = new Promise<unknown>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("RoomPage message flow (B1)", () => {
  let server: ChatMessage[];
  let connected: boolean;
  let sends: Array<{
    payload: { roomId: string; text: string; clientId: string };
    done: (outcome: SendOutcome) => void;
  }>;
  const afterSeqReads: number[] = [];

  function renderRoom(
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    }),
  ): void {
    render(
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <MemoryRouter initialEntries={["/rooms/room-1"]}>
            <Routes>
              <Route path="/rooms/:roomId" element={<RoomPage />} />
            </Routes>
          </MemoryRouter>
        </ThemeProvider>
      </QueryClientProvider>,
    );
  }
  function liveArrives(message: ChatMessage): void {
    act(() => {
      resolveQueuedFromLive(message);
      for (const listener of hub.live) listener(message);
    });
  }
  function headsArrive(lastSeq: number): void {
    act(() => {
      for (const listener of hub.heads)
        listener([{ roomId: "room-1", lastSeq }]);
    });
  }
  function sessionReady(lastSeq: number | null): void {
    hub.currentReady = lastSeq === null ? null : [{ roomId: room.id, lastSeq }];
    act(() => {
      for (const listener of hub.ready) listener(hub.currentReady);
    });
  }
  async function openReadyRoom(): Promise<void> {
    renderRoom();
    await screen.findByText("메시지 3");
    await waitFor(() => expect(afterSeqReads).toEqual([3]));
    afterSeqReads.length = 0;
  }
  async function typeAndSend(text: string): Promise<void> {
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("메시지 입력"), text);
    await user.click(screen.getByRole("button", { name: "메시지 보내기" }));
  }
  const textCount = (text: string): number =>
    screen.queryAllByText(text).length;

  beforeEach(() => {
    resetInitialScreenForTests();
    hub.live.clear();
    hub.heads.clear();
    hub.ready.clear();
    hub.currentReady = [{ roomId: room.id, lastSeq: 3 }];
    afterSeqReads.length = 0;
    connected = true;
    sends = [];
    server = [row(1), row(2), row(3)];
    hub.roomsGet.mockResolvedValue({ ok: true, json: async () => [room] });
    hub.roomGet.mockResolvedValue({ ok: true, json: async () => room });
    hub.readPut.mockResolvedValue({
      ok: true,
      json: async () => ({ lastReadMessageId: null, lastReadSeq: null }),
    });
    hub.joinPost.mockResolvedValue({ ok: true, json: async () => ({}) });
    hub.leaveDelete.mockResolvedValue({ ok: true });
    hub.roomPatch.mockResolvedValue({ ok: true, json: async () => room });
    hub.roomDelete.mockResolvedValue({ ok: true });
    hub.messagesGet.mockImplementation(
      async ({
        query,
      }: {
        query: { afterSeq?: string; beforeSeq?: string; limit?: string };
      }) => {
        if (query.limit === undefined)
          return {
            ok: true,
            json: async () => ({
              messages: [...server].reverse(),
              nextCursor: null,
            }),
          };
        const limit = Number(query.limit);
        const after = Number(query.afterSeq);
        if (query.afterSeq !== undefined) afterSeqReads.push(after);
        const candidates =
          query.afterSeq !== undefined
            ? server.filter((message) => message.seq > after)
            : server.filter(
                (message) =>
                  !query.beforeSeq || message.seq < Number(query.beforeSeq),
              );
        return {
          ok: true,
          json: async () => ({
            messages:
              query.afterSeq !== undefined
                ? candidates.slice(0, limit)
                : candidates.slice(-limit),
            hasMore: candidates.length > limit,
          }),
        };
      },
    );
    bindSendTransport({
      userId: "user-1",
      isConnected: () => connected,
      send: (payload, done) => sends.push({ payload, done }),
    });
  });
  afterEach(() => {
    cleanup();
    clearSendQueue();
    bindSendTransport(null);
  });

  it("shows the message as sending at once, then exactly once as stored after the ack", async () => {
    renderRoom();
    await screen.findByText("메시지 3");
    await typeAndSend("안녕");
    expect(textCount("안녕")).toBe(1);
    expect(screen.getByText("전송 중…")).toBeTruthy();
    expect(
      (screen.getByLabelText("메시지 입력") as HTMLTextAreaElement).value,
    ).toBe("");

    const stored = row(4, {
      senderId: "user-1",
      text: "안녕",
      sender: { id: "user-1", username: "alice" },
      clientId: sends[0]!.payload.clientId,
    });
    server.push(stored);
    act(() => sends[0]!.done({ kind: "ok", message: stored }));
    await waitFor(() => expect(screen.queryByText("전송 중…")).toBeNull());
    expect(textCount("안녕")).toBe(1);
    // The queue entry is dropped once the list shows the stored row.
    await waitFor(() => expect(getSendQueueState().items).toHaveLength(0));
    // The live copy that follows the ack changes nothing.
    liveArrives(stored);
    expect(textCount("안녕")).toBe(1);
  });

  it("merges a live copy that arrives before the ack into the optimistic entry", async () => {
    renderRoom();
    await screen.findByText("메시지 3");
    await typeAndSend("먼저 도착");
    const stored = row(4, {
      senderId: "user-1",
      text: "먼저 도착",
      sender: { id: "user-1", username: "alice" },
      clientId: sends[0]!.payload.clientId,
    });
    server.push(stored);
    liveArrives(stored);
    await waitFor(() => expect(screen.queryByText("전송 중…")).toBeNull());
    expect(textCount("먼저 도착")).toBe(1);
    act(() => sends[0]!.done({ kind: "ok", message: stored }));
    expect(textCount("먼저 도착")).toBe(1);
    await waitFor(() => expect(getSendQueueState().items).toHaveLength(0));
  });

  it("keeps text typed while offline and sends it after the connection returns", async () => {
    connected = false;
    sendTransportStateChanged();
    renderRoom();
    await screen.findByText("메시지 3");
    await typeAndSend("오프라인");
    expect(textCount("오프라인")).toBe(1);
    expect(sends).toHaveLength(0);
    expect(screen.getByRole("alert").textContent).toContain("연결되면");
    connected = true;
    act(() => sendTransportStateChanged());
    expect(sends).toHaveLength(1);
    expect(sends[0]!.payload.text).toBe("오프라인");
  });

  it("offers retry and delete for a failed send, and a retry reuses the clientId", async () => {
    const user = userEvent.setup();
    renderRoom();
    await screen.findByText("메시지 3");
    await typeAndSend("실패할 메시지");
    const clientId = sends[0]!.payload.clientId;
    act(() =>
      sends[0]!.done({
        kind: "error",
        code: "INTERNAL_ERROR",
        message: "메시지를 전송하지 못했습니다",
      }),
    );
    expect(
      await screen.findByText("메시지를 전송하지 못했습니다"),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "다시 보내기" }));
    expect(sends).toHaveLength(2);
    expect(sends[1]!.payload.clientId).toBe(clientId);
    act(() => sends[1]!.done({ kind: "timeout" }));
    await user.click(await screen.findByRole("button", { name: "삭제" }));
    expect(textCount("실패할 메시지")).toBe(0);
  });

  it("holds a rate-limited message as sending with a notice and resends it by itself", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderRoom();
      await screen.findByText("메시지 3");
      await typeAndSend("너무 빠름");
      act(() =>
        sends[0]!.done({
          kind: "error",
          code: "RATE_LIMITED",
          message: "너무 빠릅니다",
          retryAfterMs: 1500,
        }),
      );
      // Shown in the bubble and announced through the composer's status region.
      expect(
        (await screen.findAllByText(/2초 뒤 자동으로 다시 보냅니다/)).length,
      ).toBe(2);
      expect(sends).toHaveLength(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(sends).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fills a seq gap from afterSeq and shows every message once", async () => {
    await openReadyRoom();
    // 4 is saved but its broadcast is lost; 5 arrives live.
    server.push(row(4), row(5));
    liveArrives(row(5));
    expect(await screen.findByText("메시지 4")).toBeTruthy();
    expect(textCount("메시지 5")).toBe(1);
    expect(textCount("메시지 4")).toBe(1);
    expect(afterSeqReads).toEqual([3]);
  });

  it("finds a lost last message from the periodic sync:heads answer, exactly once", async () => {
    await openReadyRoom();
    server.push(row(4));
    headsArrive(3);

    expect(afterSeqReads).toEqual([]);
    headsArrive(4);
    expect(await screen.findByText("메시지 4")).toBeTruthy();
    headsArrive(4);
    liveArrives(row(4));

    expect(textCount("메시지 4")).toBe(1);
    expect(afterSeqReads).toEqual([3]);
  });
  it("waits for readiness and merges messages saved before and after it while initial history is pending", async () => {
    hub.currentReady = null;
    const initial = deferredResponse();
    hub.messagesGet.mockReturnValueOnce(initial.promise);
    renderRoom();
    await waitFor(() => expect(hub.messagesGet).toHaveBeenCalledOnce());
    await waitFor(() => expect(hub.ready.size).toBe(1));

    // (a) The subscription isn't ready and the broadcast is unavailable.
    server.push(row(4));
    headsArrive(4);
    expect(afterSeqReads).toEqual([]);
    sessionReady(4);
    // (b) The ready listener is attached, but the history snapshot has not reached the UI.
    server.push(row(5));
    liveArrives(row(5));
    expect(afterSeqReads).toEqual([]);
    expect(textCount("메시지 5")).toBe(0);
    await act(async () => {
      initial.resolve({
        ok: true,
        json: async () => ({
          messages: server.slice(0, 3).reverse(),
          nextCursor: null,
        }),
      });
    });
    expect(await screen.findByText("메시지 4")).toBeTruthy();
    expect(textCount("메시지 4")).toBe(1);
    expect(textCount("메시지 5")).toBe(1);
    expect(afterSeqReads).toEqual([3]);
  });

  it("starts a late visit from the highest cached seq across the legacy history pages", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(["messages", room.id], {
      pages: [
        { messages: [row(4)], nextCursor: "m4" },
        { messages: [row(5), row(3)], nextCursor: null },
      ],
      pageParams: [undefined, "m4"],
    });
    server.push(row(4), row(5), row(6));
    hub.currentReady = [{ roomId: room.id, lastSeq: 6 }];
    renderRoom(queryClient);
    expect(await screen.findByText("메시지 6")).toBeTruthy();
    expect(afterSeqReads).toEqual([5]);
    expect(hub.messagesGet).toHaveBeenCalledExactlyOnceWith({
      param: { id: room.id },
      query: { afterSeq: "5", limit: "100" },
    });
    for (const seq of [3, 4, 5, 6]) expect(textCount(`메시지 ${seq}`)).toBe(1);
  });

  it("merges a live row during the reconnect read and recovers a lost tail on the next 30-second poll", async () => {
    await openReadyRoom();
    sessionReady(null);
    server.push(row(4));
    const snapshot = deferredResponse();
    hub.messagesGet.mockReturnValueOnce(snapshot.promise);
    sessionReady(4);
    // (c) The response is pending and already includes a copy of the live row.
    server.push(row(5));
    liveArrives(row(5));
    expect(textCount("메시지 5")).toBe(0);
    const readRows = server.slice(3);
    // (d) This row is committed after the snapshot and its broadcast fails.
    server.push(row(6));
    await act(async () => {
      snapshot.resolve({
        ok: true,
        json: async () => ({ messages: readRows, hasMore: false }),
      });
    });
    expect(await screen.findByText("메시지 4")).toBeTruthy();
    expect(textCount("메시지 5")).toBe(1);
    expect(textCount("메시지 6")).toBe(0);

    const poller = new HeadsPoller({
      isConnected: () => true,
      isVisible: () => true,
      request: vi
        .fn()
        .mockResolvedValueOnce({
          kind: "ok",
          rooms: [{ roomId: room.id, lastSeq: 5 }],
        })
        .mockResolvedValue({
          kind: "ok",
          rooms: [{ roomId: room.id, lastSeq: 6 }],
        }),
    });
    poller.subscribe((rooms) => {
      for (const listener of hub.heads) listener(rooms);
    });
    vi.useFakeTimers();
    try {
      poller.update();
      await act(async () => vi.advanceTimersByTimeAsync(headsIntervalMs - 1));
      expect(textCount("메시지 6")).toBe(0);
      await act(async () => vi.advanceTimersByTimeAsync(1));
    } finally {
      poller.stop();
      vi.useRealTimers();
    }
    expect(await screen.findByText("메시지 6")).toBeTruthy();
    expect(textCount("메시지 6")).toBe(1);
  });

  it("retains old pages and exposes a marker that fills the large reconnect gap", async () => {
    await openReadyRoom();
    sessionReady(null);
    server.push(...Array.from({ length: 600 }, (_, n) => row(n + 4)));
    sessionReady(603);
    const marker = await screen.findByText("여기 사이에 메시지가 더 있습니다");
    expect(marker).toBeTruthy();
    expect(textCount("메시지 3")).toBe(1);
    expect(textCount("메시지 104")).toBe(1);
    expect(textCount("메시지 103")).toBe(0);
    expect(textCount("메시지 603")).toBe(1);
    await userEvent.click(
      screen.getByRole("button", { name: "이전 메시지 불러오기" }),
    );
    await waitFor(() =>
      expect(screen.queryByText("여기 사이에 메시지가 더 있습니다")).toBeNull(),
    );
    for (const seq of [3, 4, 103, 104, 603])
      expect(textCount(`메시지 ${seq}`)).toBe(1);
  });

  // F4: dividers and grouping are part of the message rows, so loading an older page redraws the
  // previously oldest message (its divider and sender label move up) without changing row counts.
  it("draws date dividers and groups a sender's run, and redraws the seam when older history loads", async () => {
    const day = (date: number, hour: number, minute: number): string =>
      new Date(2026, 10, date, hour, minute).toISOString();
    const stored = (
      seq: number,
      sender: "bob" | "carol",
      createdAt: string,
    ): ChatMessage =>
      row(seq, {
        createdAt,
        senderId: sender === "bob" ? "user-2" : "user-3",
        sender: {
          id: sender === "bob" ? "user-2" : "user-3",
          username: sender,
        },
      });
    const newest = [
      stored(12, "bob", day(25, 10, 2)),
      stored(13, "bob", day(25, 10, 3)),
      stored(14, "carol", day(25, 10, 4)),
    ];
    const older = [
      stored(9, "bob", day(24, 23, 59)),
      stored(10, "bob", day(25, 10, 0)),
      stored(11, "bob", day(25, 10, 1)),
    ];
    hub.currentReady = [{ roomId: room.id, lastSeq: 14 }];
    hub.messagesGet.mockImplementation(
      async ({ query }: { query: { cursor?: string; limit?: string } }) => ({
        ok: true,
        json: async () =>
          query.limit !== undefined
            ? { messages: [], hasMore: false }
            : query.cursor
              ? { messages: [...older].reverse(), nextCursor: null }
              : { messages: [...newest].reverse(), nextCursor: "older" },
      }),
    );
    const dividers = (): string[] =>
      [...document.querySelectorAll(".date-divider")].map(
        (node) => node.textContent ?? "",
      );
    const authors = (): string[] =>
      [...document.querySelectorAll(".message-author")].map(
        (node) => node.textContent ?? "",
      );

    renderRoom();
    await screen.findByText("메시지 14");
    // Older history exists and nothing says the day differs: no divider, and in particular none
    // above the oldest row (it would vanish when the older page arrives and shift the list).
    expect(dividers()).toEqual([]);
    expect(authors()).toEqual(["bob", "carol"]);
    const rowOf = (text: string): HTMLElement =>
      screen.getByText(text).closest("article")!.parentElement!;
    expect(rowOf("메시지 12").querySelector(".date-divider")).toBeNull();
    expect(screen.getAllByRole("article")).toHaveLength(3);

    await waitFor(() => expect(hub.startReached).not.toBeNull());
    act(() => hub.startReached!());
    await screen.findByText("메시지 9");
    expect(screen.getAllByRole("article")).toHaveLength(6);
    // The start of the history opens with its own date; the change to the 25th is drawn below
    // the last message of the 24th. The row that used to be oldest still has no divider.
    expect(dividers()).toEqual([
      "2026년 11월 24일 (화)",
      "2026년 11월 25일 (수)",
    ]);
    expect(rowOf("메시지 12").querySelector(".date-divider")).toBeNull();
    expect(rowOf("메시지 9").querySelector(".date-divider")).not.toBeNull();
    // bob opens each day; his run on the 25th is one label, and carol is a new sender.
    expect(authors()).toEqual(["bob", "bob", "carol"]);
    // Every article names its sender for assistive technology, shown or not: the row that shows
    // the name can be virtualised away.
    const senders = ["bob", "bob", "bob", "bob", "bob", "carol"];
    screen.getAllByRole("article").forEach((article, index) => {
      expect(within(article).getByText(senders[index]!)).toBeTruthy();
    });
  });
});
