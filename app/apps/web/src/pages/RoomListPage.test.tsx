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
import RoomListPage from "./RoomListPage";

const hub = vi.hoisted(() => {
  const listeners: Record<string, Set<(payload: never) => void>> = {};
  return {
    listeners,
    on(event: string) {
      return (listener: (payload: never) => void) => {
        (listeners[event] ??= new Set()).add(listener);
        return () => listeners[event]!.delete(listener);
      };
    },
    emit(event: string, payload: unknown) {
      for (const listener of listeners[event] ?? [])
        (listener as (payload: unknown) => void)(payload);
    },
    roomsGet: vi.fn(),
    roomsPost: vi.fn(),
  };
});

vi.mock("../hooks/AuthContext", () => ({
  useAuth: () => ({
    user: { id: "user-1", username: "alice" },
    logout: vi.fn(),
  }),
}));
vi.mock("../api", () => ({
  api: { api: { rooms: { $get: hub.roomsGet, $post: hub.roomsPost } } },
}));
vi.mock("../socket", () => ({
  onRoomCreated: hub.on("room:created"),
  onRoomActivity: hub.on("room:activity"),
  onRoomUpdated: hub.on("room:updated"),
  onRoomDeleted: hub.on("room:deleted"),
  onMemberChanged: hub.on("member:*"),
  onSessionReady: hub.on("session:ready"),
  getConnectionState: () => "connected",
  subscribeConnectionState: () => () => {},
}));

const entry = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `방 ${id}`,
  createdAt: "2026-01-01T00:00:00.000Z",
  memberCount: 2,
  isMember: false,
  role: null,
  createdBy: { id: "u2", username: "bob" },
  lastMessageAt: "2026-01-02T00:00:00.000Z",
  unreadCount: 0,
  lastReadMessageId: null,
  lastReadSeq: null,
  lastMessage: null,
  ...extra,
});

function renderList(): QueryClient {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <MemoryRouter initialEntries={["/rooms"]}>
          <Routes>
            <Route path="/rooms" element={<RoomListPage />} />
            <Route path="/rooms/:roomId" element={<p>방 화면</p>} />
          </Routes>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
  return queryClient;
}

describe("방 목록 (F3, F5)", () => {
  let mine: unknown[];
  let discover: unknown[];
  beforeEach(() => {
    resetInitialScreenForTests();
    for (const set of Object.values(hub.listeners)) set.clear();
    mine = [entry("mine-1", { isMember: true, role: "member" })];
    discover = [entry("open-1")];
    hub.roomsGet.mockImplementation(async ({ query }) => ({
      ok: true,
      json: async () => ({
        rooms: query.scope === "mine" ? mine : discover,
        nextCursor: null,
      }),
    }));
  });
  afterEach(cleanup);

  it("미가입 방도 카드 하나가 진입점이고 별도의 참여 버튼은 없다", async () => {
    renderList();
    const link = await screen.findByRole("link", { name: /방 open-1/ });
    expect(screen.queryByRole("button", { name: "참여하기" })).toBeNull();
    await userEvent.setup().click(link);
    expect(await screen.findByText("방 화면")).toBeTruthy();
  });

  it("방 만들기 중에는 제출 버튼이 잠겨 중복 생성되지 않는다", async () => {
    let finish!: (response: unknown) => void;
    hub.roomsPost.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    renderList();
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("새 대화방 이름"), "새 방");
    await user.click(screen.getByRole("button", { name: /^새 방 만들기/ }));
    const busy = screen.getByRole("button", { name: /^만드는 중/ });
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    await user.click(busy);
    expect(hub.roomsPost).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish({ ok: true, json: async () => ({ id: "new-1" }) });
    });
    expect(await screen.findByText("방 화면")).toBeTruthy();
  });

  it("방 만들기에 실패하면 오류 코드에 맞는 안내를 alert로 보이고 버튼을 되돌린다", async () => {
    hub.roomsPost.mockResolvedValue({
      ok: false,
      status: 400,
      headers: new Headers(),
      json: async () => ({ error: { code: "INVALID_INPUT", message: "x" } }),
    });
    renderList();
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("새 대화방 이름"), "새 방");
    await user.click(screen.getByRole("button", { name: /^새 방 만들기/ }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "입력한 내용을 확인해 주세요",
    );
    expect(screen.getByRole("button", { name: /^새 방 만들기/ })).toBeTruthy();
  });

  it("다른 사람이 방을 만들면 목록을 다시 불러와 보여 준다", async () => {
    renderList();
    await screen.findByRole("link", { name: /방 open-1/ });
    discover = [entry("open-2"), entry("open-1")];
    act(() =>
      hub.emit("room:created", {
        roomId: "open-2",
        name: "방 open-2",
        createdAt: "2026-01-03T00:00:00.000Z",
        createdById: "u2",
      }),
    );
    expect(await screen.findByRole("link", { name: /방 open-2/ })).toBeTruthy();
  });

  it("방에 새 메시지가 오면 미리보기와 안 읽음 수를 바로 갱신해 맨 위로 올린다", async () => {
    mine = [
      entry("mine-1", { isMember: true, role: "member" }),
      entry("mine-2", { isMember: true, role: "member" }),
    ];
    renderList();
    await screen.findByRole("link", { name: /방 mine-2/ });
    const callsBefore = hub.roomsGet.mock.calls.length;
    act(() =>
      hub.emit("room:activity", {
        roomId: "mine-2",
        lastMessageAt: "2026-01-04T00:00:00.000Z",
        lastMessage: {
          text: "새 소식",
          sender: { id: "u2", username: "bob" },
          createdAt: "2026-01-04T00:00:00.000Z",
        },
      }),
    );
    const firstRoom = (): HTMLElement =>
      screen.getAllByRole("link", { name: /^방 mine-/ })[0]!;
    await waitFor(() => expect(firstRoom().textContent).toContain("방 mine-2"));
    expect(firstRoom().textContent).toContain("bob: 새 소식");
    expect(screen.getByLabelText("안 읽은 메시지 1건")).toBeTruthy();
    expect(hub.roomsGet.mock.calls.length).toBe(callsBefore);
  });

  // F6
  describe("가입 직후 온보딩", () => {
    it("가입한 방이 없으면 활동 순 상위 3개 추천 방과 새 방 만들기 안내를 보인다", async () => {
      mine = [];
      discover = ["a", "b", "c", "d"].map((id) => entry(id));
      renderList();
      const panel = await screen.findByRole("region", {
        name: "첫 대화를 시작해 볼까요?",
      });
      const links = within(panel).getAllByRole("link");
      expect(links.map((link) => link.textContent)).toEqual([
        "방 a2명 참여",
        "방 b2명 참여",
        "방 c2명 참여",
      ]);
      expect(
        within(panel).getByRole("heading", { name: "새 방 만들기" }),
      ).toBeTruthy();
      // The browse list below keeps its own rows (e2e finds rooms through .room-row).
      expect(document.querySelectorAll(".room-row")).toHaveLength(4);
      expect(panel.querySelector(".room-row")).toBeNull();
    });

    it("방 이름 입력 안내 버튼이 방 이름 입력란으로 포커스를 옮긴다", async () => {
      mine = [];
      renderList();
      await userEvent
        .setup()
        .click(
          await screen.findByRole("button", { name: "방 이름 정하러 가기" }),
        );
      expect(document.activeElement).toBe(
        screen.getByLabelText("새 대화방 이름"),
      );
    });

    it("추천할 방이 없어도 새 방 만들기 안내는 남는다", async () => {
      mine = [];
      discover = [];
      renderList();
      expect(await screen.findByText(/아직 둘러볼 방이 없어요/)).toBeTruthy();
      expect(
        screen.getByRole("button", { name: "방 이름 정하러 가기" }),
      ).toBeTruthy();
    });

    it("이미 방에 가입했으면 보이지 않는다", async () => {
      renderList();
      await screen.findByRole("link", { name: /방 mine-1/ });
      expect(
        screen.queryByRole("region", { name: "첫 대화를 시작해 볼까요?" }),
      ).toBeNull();
    });

    it("내 방 목록을 불러오지 못했을 때는 신규 사용자로 오인해 보이지 않는다", async () => {
      hub.roomsGet.mockImplementation(async ({ query }) =>
        query.scope === "mine"
          ? { ok: false, status: 503, json: async () => ({}) }
          : {
              ok: true,
              json: async () => ({ rooms: discover, nextCursor: null }),
            },
      );
      renderList();
      await screen.findByRole("button", { name: "다시 시도" });
      expect(
        screen.queryByRole("region", { name: "첫 대화를 시작해 볼까요?" }),
      ).toBeNull();
    });
  });
});
