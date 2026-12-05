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

    describe("빈 목록이 확정되지 않은 동안에는 보이지 않는다", () => {
      const guide = { name: "첫 대화를 시작해 볼까요?" } as const;
      const mineCalls = (): number =>
        hub.roomsGet.mock.calls.filter(([arg]) => arg.query.scope === "mine")
          .length;
      const selfJoined = {
        roomId: "mine-1",
        userId: "user-1",
        memberCount: 3,
      };

      it("본인 가입 알림이 오면 디바운스로 재조회하기 전부터 숨기고, 재조회 결과가 가입이면 그대로 둔다", async () => {
        mine = [];
        renderList();
        await screen.findByRole("region", guide);
        const before = mineCalls();

        act(() => hub.emit("member:*", selfJoined));
        // Immediately, before the 300 ms quiet period has even started a refetch.
        expect(screen.queryByRole("region", guide)).toBeNull();
        expect(mineCalls()).toBe(before);

        mine = [entry("mine-1", { isMember: true, role: "member" })];
        expect(
          await screen.findByRole("link", { name: /방 mine-1/ }),
        ).toBeTruthy();
        expect(screen.queryByRole("region", guide)).toBeNull();
      });

      it("본인 알림 뒤 재조회해도 여전히 비어 있으면 온보딩이 돌아온다", async () => {
        mine = [];
        renderList();
        await screen.findByRole("region", guide);
        act(() => hub.emit("member:*", selfJoined));
        expect(screen.queryByRole("region", guide)).toBeNull();
        expect(await screen.findByRole("region", guide)).toBeTruthy();
        expect(mineCalls()).toBeGreaterThan(1);
      });

      it("내가 만든 방 알림도 같다", async () => {
        mine = [];
        renderList();
        await screen.findByRole("region", guide);
        act(() =>
          hub.emit("room:created", {
            roomId: "new-1",
            name: "방 new-1",
            createdAt: "2026-01-03T00:00:00.000Z",
            createdById: "user-1",
          }),
        );
        expect(screen.queryByRole("region", guide)).toBeNull();
        expect(await screen.findByRole("region", guide)).toBeTruthy();
      });

      it("내 방 목록에 없는 방의 멤버용 활동 알림은 가입 가능성을 뜻하므로 숨긴다", async () => {
        mine = [];
        renderList();
        await screen.findByRole("region", guide);
        act(() =>
          hub.emit("room:activity", {
            roomId: "elsewhere",
            lastMessageAt: "2026-01-04T00:00:00.000Z",
            lastMessage: {
              text: "안녕",
              sender: { id: "u2", username: "bob" },
              createdAt: "2026-01-04T00:00:00.000Z",
            },
          }),
        );
        expect(screen.queryByRole("region", guide)).toBeNull();
        expect(await screen.findByRole("region", guide)).toBeTruthy();
      });

      it("다른 사람의 가입·방 생성 알림은 숨기지 않고 내 방 목록도 다시 읽지 않는다", async () => {
        mine = [];
        renderList();
        await screen.findByRole("region", guide);
        const before = mineCalls();

        act(() => {
          hub.emit("member:*", { ...selfJoined, userId: "u2" });
          hub.emit("room:created", {
            roomId: "open-9",
            name: "방 open-9",
            createdAt: "2026-01-03T00:00:00.000Z",
            createdById: "u2",
          });
        });
        discover = [entry("open-9"), entry("open-1")];
        expect(screen.getByRole("region", guide)).toBeTruthy();
        // Past the quiet period the browse list is refreshed; the guide never left.
        await waitFor(() =>
          expect(
            screen.getAllByRole("link", { name: /방 open-9/ }).length,
          ).toBeGreaterThan(0),
        );
        expect(screen.getByRole("region", guide)).toBeTruthy();
        expect(mineCalls()).toBe(before);
      });

      it("목록을 다시 확인하는 동안에는 숨기고, 확인 결과가 가입이면 보이지 않는다", async () => {
        mine = [];
        const queryClient = renderList();
        await screen.findByRole("region", guide);
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        hub.roomsGet.mockImplementation(async ({ query }) => {
          if (query.scope === "mine") await held;
          return {
            ok: true,
            json: async () => ({
              rooms: query.scope === "mine" ? mine : discover,
              nextCursor: null,
            }),
          };
        });

        void queryClient.invalidateQueries({ queryKey: ["rooms", "mine"] });
        await waitFor(() =>
          expect(screen.queryByRole("region", guide)).toBeNull(),
        );
        mine = [entry("mine-1", { isMember: true, role: "member" })];
        release();
        expect(
          await screen.findByRole("link", { name: /방 mine-1/ }),
        ).toBeTruthy();
        expect(screen.queryByRole("region", guide)).toBeNull();
      });

      it("다시 확인하다 실패한 상태에서는 오래된 빈 목록을 확정으로 쓰지 않는다", async () => {
        mine = [];
        const queryClient = renderList();
        await screen.findByRole("region", guide);
        hub.roomsGet.mockImplementation(async ({ query }) =>
          query.scope === "mine"
            ? { ok: false, status: 503, json: async () => ({}) }
            : {
                ok: true,
                json: async () => ({ rooms: discover, nextCursor: null }),
              },
        );

        void queryClient.invalidateQueries({ queryKey: ["rooms", "mine"] });
        await waitFor(() =>
          expect(queryClient.getQueryState(["rooms", "mine"])?.status).toBe(
            "error",
          ),
        );
        expect(screen.queryByRole("region", guide)).toBeNull();
      });
    });
  });
});
