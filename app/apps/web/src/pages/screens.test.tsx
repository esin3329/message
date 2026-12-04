import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "../hooks/ThemeContext";
import { resetInitialScreenForTests } from "../hooks/useFocusOnMount";
import LoginPage from "./LoginPage";
import RoomListPage from "./RoomListPage";
import RoomPage from "./RoomPage";

const { login, roomsGet, roomGet, messagesGet } = vi.hoisted(() => ({
  login: vi.fn(),
  roomsGet: vi.fn(),
  roomGet: vi.fn(),
  messagesGet: vi.fn(),
}));

vi.mock("../hooks/AuthContext", () => ({
  useAuth: () => ({
    user: { id: "user-1", username: "alice" },
    login,
    register: vi.fn(),
    logout: vi.fn(),
  }),
}));
vi.mock("../api", () => ({
  api: {
    api: {
      rooms: Object.assign(
        { $get: roomsGet },
        {
          ":id": {
            $get: roomGet,
            read: { $put: vi.fn().mockResolvedValue({ ok: true }) },
            messages: { $get: messagesGet },
            members: { me: { $delete: vi.fn() } },
          },
        },
      ),
    },
  },
}));
vi.mock("../socket", () => ({
  getSocket: () => null,
  onNewMessage: () => () => {},
  onSocketConnect: () => () => {},
  onRoomHeads: () => () => {},
  onSessionReady: () => () => {},
  onRoomUpdated: () => () => {},
  onRoomDeleted: () => () => {},
  onMemberChanged: () => () => {},
  onRoomCreated: () => () => {},
  onRoomActivity: () => () => {},
  subscribeConnectionState: () => () => {},
  getConnectionState: () => "connected",
  useConnectionState: () => "connected",
}));

const roomDetail = {
  id: "room-1",
  name: "잡담방",
  createdAt: "2026-01-01T00:00:00.000Z",
  memberCount: 3,
  isMember: true,
  role: "member",
  createdBy: null,
  lastMessageAt: null,
  unreadCount: 0,
  lastReadMessageId: null,
  lastReadSeq: null,
};
const rooms = {
  rooms: [{ ...roomDetail, lastMessage: null }],
  nextCursor: null,
};

function renderApp(path: string): void {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/rooms" element={<RoomListPage />} />
            <Route path="/rooms/:roomId" element={<RoomPage />} />
          </Routes>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

describe("화면별 제목과 포커스", () => {
  beforeEach(() => {
    resetInitialScreenForTests();
    document.title = "모아 — 메시징";
    login.mockResolvedValue(undefined);
    roomsGet.mockImplementation(async ({ query }) => ({
      ok: true,
      json: async () =>
        query.scope === "mine" ? rooms : { rooms: [], nextCursor: null },
    }));
    roomGet.mockResolvedValue({ ok: true, json: async () => roomDetail });
    messagesGet.mockResolvedValue({
      ok: true,
      json: async () => ({ messages: [], nextCursor: null }),
    });
  });
  afterEach(cleanup);

  it("앱이 처음 그린 화면은 제목만 바꾸고 포커스를 가로채지 않는다", () => {
    renderApp("/login");
    expect(document.title).toBe("로그인 — 모아");
    expect(document.activeElement).toBe(document.body);
  });

  it("로그인 → 방 목록 → 방으로 전환할 때마다 제목이 바뀌고 h1으로 포커스가 이동한다", async () => {
    const user = userEvent.setup();
    renderApp("/login");
    await user.type(screen.getByLabelText("사용자명"), "alice");
    await user.type(screen.getByLabelText("비밀번호"), "correct-horse-battery");
    await user.click(screen.getByRole("button", { name: /로그인/ }));

    const listHeading = await screen.findByRole("heading", {
      level: 1,
      name: "어떤 이야기를 나눌까요?",
    });
    expect(document.title).toBe("대화방 — 모아");
    expect(document.activeElement).toBe(listHeading);

    await user.click(await screen.findByRole("link", { name: /^잡담방/ }));
    const roomHeading = await screen.findByRole("heading", {
      level: 1,
      name: "잡담방",
    });
    expect(document.title).toBe("잡담방 — 모아");
    expect(roomHeading.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(roomHeading);
  });

  it("방을 찾지 못하면 그 사실을 제목과 h1로 알린다", async () => {
    renderApp("/rooms");
    await screen.findByRole("heading", { level: 1 });
    cleanup();

    roomGet.mockResolvedValue({ ok: false, status: 404 });
    renderApp("/rooms/missing");
    const heading = await screen.findByRole("heading", {
      level: 1,
      name: "대화방을 찾을 수 없습니다.",
    });
    expect(document.title).toBe("대화방을 찾을 수 없습니다 — 모아");
    await waitFor(() => expect(document.activeElement).toBe(heading));
  });

  it("미가입자는 방 상세에서 참여 안내를 본다", async () => {
    roomGet.mockResolvedValue({
      ok: true,
      json: async () => ({ ...roomDetail, isMember: false, role: null }),
    });
    renderApp("/rooms/room-1");
    expect(
      await screen.findByRole("heading", { name: roomDetail.name }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "대화방 참여하기" }),
    ).toBeTruthy();
  });

  it("조회 장애는 방이 없는 상태와 구별한다", async () => {
    roomGet.mockResolvedValue({ ok: false, status: 503 });
    renderApp("/rooms/room-1");
    expect(
      await screen.findByRole("heading", {
        name: "서버에 문제가 생겼습니다. 잠시 뒤에 다시 시도해 주세요.",
      }),
    ).toBeTruthy();
  });

  it("조회가 네트워크로 실패하면 중앙 매핑의 네트워크 안내와 다시 시도를 보인다", async () => {
    roomGet.mockRejectedValue(new TypeError("Failed to fetch"));
    renderApp("/rooms/room-1");
    expect(
      await screen.findByRole("heading", {
        name: "네트워크에 연결할 수 없습니다. 연결을 확인하고 다시 시도해 주세요.",
      }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "다시 시도" })).toBeTruthy();
  });

  it("방 정보를 불러오는 동안에는 '불러오는 중' 제목이다", () => {
    roomGet.mockReturnValue(new Promise(() => {}));
    renderApp("/rooms/room-1");
    expect(document.title).toBe("불러오는 중 — 모아");
  });
});
