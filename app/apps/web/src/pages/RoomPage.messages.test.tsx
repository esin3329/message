import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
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

const hub = vi.hoisted(() => ({
  live: new Set<(message: unknown) => void>(),
  heads: new Set<(rooms: { roomId: string; lastSeq: number }[]) => void>(),
  roomsGet: vi.fn(),
  roomGet: vi.fn(),
  roomPatch: vi.fn(),
  roomDelete: vi.fn(),
  joinPost: vi.fn(),
  leaveDelete: vi.fn(),
  readPut: vi.fn(),
  messagesGet: vi.fn(),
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
  onSessionReady: () => () => {},
  onRoomUpdated: () => () => {},
  onRoomDeleted: () => () => {},
  onMemberChanged: () => () => {},
}));
// Virtuoso renders nothing in jsdom (no layout); a plain list keeps the rows observable.
vi.mock("react-virtuoso", () => ({
  Virtuoso: ({
    data,
    itemContent,
  }: {
    data: unknown[];
    itemContent: (index: number, item: unknown) => React.ReactNode;
  }) => (
    <div>
      {data.map((item, index) => (
        <div key={index}>{itemContent(index, item)}</div>
      ))}
    </div>
  ),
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

describe("RoomPage message flow (B1)", () => {
  let server: ChatMessage[];
  let connected: boolean;
  let sends: Array<{
    payload: { roomId: string; text: string; clientId: string };
    done: (outcome: SendOutcome) => void;
  }>;
  const afterSeqReads: number[] = [];

  function renderRoom(): void {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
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
      async ({ query }: { query: { afterSeq?: string } }) => {
        if (query.afterSeq === undefined)
          return {
            ok: true,
            json: async () => ({
              messages: [...server].reverse(),
              nextCursor: null,
            }),
          };
        const after = Number(query.afterSeq);
        afterSeqReads.push(after);
        return {
          ok: true,
          json: async () => ({
            messages: server.filter((message) => message.seq > after),
            hasMore: false,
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
    renderRoom();
    await screen.findByText("메시지 3");
    // 4 is saved but its broadcast is lost; 5 arrives live.
    server.push(row(4), row(5));
    liveArrives(row(5));
    expect(await screen.findByText("메시지 4")).toBeTruthy();
    expect(textCount("메시지 5")).toBe(1);
    expect(textCount("메시지 4")).toBe(1);
    expect(afterSeqReads).toEqual([3]);
  });

  it("finds a lost last message from the periodic sync:heads answer, exactly once", async () => {
    renderRoom();
    await screen.findByText("메시지 3");
    server.push(row(4));
    headsArrive(3);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(afterSeqReads).toEqual([]);
    headsArrive(4);
    expect(await screen.findByText("메시지 4")).toBeTruthy();
    headsArrive(4);
    liveArrives(row(4));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(textCount("메시지 4")).toBe(1);
    expect(afterSeqReads).toEqual([3]);
  });
});
