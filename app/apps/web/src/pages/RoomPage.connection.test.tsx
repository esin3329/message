import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setSocketPhase } from "../connectionState";
import { ThemeProvider } from "../hooks/ThemeContext";
import { resetInitialScreenForTests } from "../hooks/useFocusOnMount";
import { clearSendQueue } from "../sendQueue";
import RoomPage from "./RoomPage";

const mocks = vi.hoisted(() => ({
  roomGet: vi.fn(),
  joinPost: vi.fn(),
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
        { $get: vi.fn() },
        {
          ":id": {
            $get: mocks.roomGet,
            read: { $put: vi.fn().mockResolvedValue({ ok: false }) },
            messages: { $get: mocks.messagesGet },
            members: { me: { $post: mocks.joinPost, $delete: vi.fn() } },
          },
        },
      ),
    },
  },
}));
// The connection state is the real store (driven with setSocketPhase); everything else the
// socket module offers is inert.
vi.mock("../socket", async () => ({
  ...(await import("../connectionState")),
  getSocket: () => null,
  onNewMessage: () => () => {},
  onRoomHeads: () => () => {},
  onSessionReady: () => () => {},
  onRoomUpdated: () => () => {},
  onRoomDeleted: () => () => {},
  onMemberChanged: () => () => {},
}));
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
const emptyHistory = {
  ok: true,
  json: async () => ({ messages: [], nextCursor: null }),
};
const failure = (status: number, code: string) => ({
  ok: false,
  status,
  json: async () => ({ error: { code, message: "서버 문구" } }),
});

function renderRoom(): void {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ThemeProvider>
        <MemoryRouter initialEntries={["/rooms/room-1"]}>
          <Routes>
            <Route path="/rooms" element={<p>목록 화면</p>} />
            <Route path="/rooms/:roomId" element={<RoomPage />} />
          </Routes>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}
const banner = (): HTMLElement =>
  screen.getByRole("status", { name: "연결 상태" });

describe("연결 상태 배너 (F2)", () => {
  beforeEach(() => {
    resetInitialScreenForTests();
    clearSendQueue();
    mocks.roomGet.mockResolvedValue({ ok: true, json: async () => room });
    mocks.messagesGet.mockResolvedValue(emptyHistory);
    setSocketPhase("connecting");
  });
  afterEach(() => {
    cleanup();
    setSocketPhase("none");
  });

  it("처음 연결될 때는 배너가 나타나지 않는다", async () => {
    renderRoom();
    await screen.findByRole("heading", { name: "잡담방" });
    expect(banner().textContent).toBe("");
    act(() => setSocketPhase("connected"));
    expect(banner().textContent).toBe("");
  });

  it("끊기면 안내하고, 다시 연결되면 1초 동안 '연결됨'을 보인 뒤 사라진다", async () => {
    setSocketPhase("connected");
    renderRoom();
    await screen.findByRole("heading", { name: "잡담방" });

    act(() => setSocketPhase("reconnecting"));
    expect(banner().textContent).toBe("다시 연결하는 중…");

    act(() => setSocketPhase("connected"));
    expect(banner().textContent).toBe("연결됨");
    await waitFor(() => expect(banner().textContent).toBe(""), {
      timeout: 2500,
    });
  });

  it("오프라인이어도 입력과 전송은 막지 않는다", async () => {
    setSocketPhase("connected");
    renderRoom();
    await screen.findByRole("heading", { name: "잡담방" });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    act(() => {
      setSocketPhase("reconnecting");
      window.dispatchEvent(new Event("offline"));
    });
    expect(banner().textContent).toBe(
      "오프라인 상태입니다. 연결되면 자동으로 전송됩니다.",
    );
    const input = screen.getByLabelText("메시지 입력");
    expect((input as HTMLTextAreaElement).disabled).toBe(false);
    await userEvent.setup().type(input, "나중에 보낼 말");
    expect(
      (
        screen.getByRole("button", {
          name: "메시지 보내기",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
    vi.restoreAllMocks();
    act(() => window.dispatchEvent(new Event("online")));
  });
});

describe("오류 피드백 (F5)", () => {
  beforeEach(() => {
    resetInitialScreenForTests();
    clearSendQueue();
    setSocketPhase("connected");
  });
  afterEach(() => {
    cleanup();
    setSocketPhase("none");
  });

  it("참여에 실패하면 목록으로 보내지 않고 이 화면에서 알린다", async () => {
    mocks.roomGet.mockResolvedValue({
      ok: true,
      json: async () => ({ ...room, isMember: false, role: null }),
    });
    mocks.joinPost.mockResolvedValue(failure(404, "ROOM_NOT_FOUND"));
    renderRoom();
    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: "대화방 참여하기" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      "대화방을 찾을 수 없습니다. 삭제되었을 수 있어요",
    );
    expect(screen.queryByText("목록 화면")).toBeNull();
    expect(screen.getByRole("heading", { name: "잡담방" })).toBeTruthy();
    // The button works again for another try.
    expect(
      (
        screen.getByRole("button", {
          name: "대화방 참여하기",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
  });

  it("이력을 불러오지 못하면 '다시 시도'로 다시 요청한다", async () => {
    mocks.roomGet.mockResolvedValue({ ok: true, json: async () => room });
    mocks.messagesGet
      .mockResolvedValueOnce(failure(500, "INTERNAL_ERROR"))
      .mockResolvedValue({
        ok: true,
        json: async () => ({
          messages: [
            {
              id: "m1",
              roomId: "room-1",
              senderId: "user-2",
              seq: 1,
              text: "복구된 메시지",
              createdAt: "2026-01-01T00:00:00.000Z",
              sender: { id: "user-2", username: "bob" },
            },
          ],
          nextCursor: null,
        }),
      });
    renderRoom();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "서버에 문제가 생겼습니다. 잠시 뒤에 다시 시도해 주세요",
    );
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "다시 시도" }));
    expect(await screen.findByText("복구된 메시지")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
