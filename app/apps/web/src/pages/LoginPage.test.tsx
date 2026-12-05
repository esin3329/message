import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "../hooks/ThemeContext";
import { resetInitialScreenForTests } from "../hooks/useFocusOnMount";
import LoginPage from "./LoginPage";

const { login, register } = vi.hoisted(() => ({
  login: vi.fn(),
  register: vi.fn(),
}));
vi.mock("../hooks/AuthContext", () => ({
  useAuth: () => ({ login, register }),
}));

// F8: one component serves /login and /signup; the layout route keeps it mounted across both.
function renderAt(path: string): void {
  render(
    <ThemeProvider>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route element={<LoginPage />}>
            <Route path="/login" />
            <Route path="/signup" />
          </Route>
          <Route path="/rooms" element={<p>방 목록</p>} />
        </Routes>
      </MemoryRouter>
    </ThemeProvider>,
  );
}
const username = (): HTMLInputElement =>
  screen.getByLabelText("사용자명") as HTMLInputElement;
const password = (): HTMLInputElement =>
  screen.getByLabelText("비밀번호", { selector: "input" }) as HTMLInputElement;
const describedBy = (element: HTMLElement): string[] =>
  (element.getAttribute("aria-describedby") ?? "").split(" ").filter(Boolean);

describe("로그인·가입 폼 (F6, F8)", () => {
  beforeEach(() => {
    resetInitialScreenForTests();
    login.mockResolvedValue(undefined);
    register.mockResolvedValue(undefined);
  });
  afterEach(cleanup);

  it("로그인은 current-password, 가입은 new-password 자동완성 토큰을 쓴다", async () => {
    renderAt("/login");
    expect(username().autocomplete).toBe("username");
    expect(password().autocomplete).toBe("current-password");

    await userEvent
      .setup()
      .click(screen.getByRole("tab", { name: "회원가입" }));
    expect(username().autocomplete).toBe("username");
    expect(password().autocomplete).toBe("new-password");
  });

  it("가입 탭은 /signup 주소로 이동하고, 탭을 바꿔도 입력 중인 사용자명이 남는다", async () => {
    const user = userEvent.setup();
    renderAt("/login");
    expect(document.title).toBe("로그인 — 모아");
    await user.type(username(), "alice");
    await user.click(screen.getByRole("tab", { name: "회원가입" }));
    expect(document.title).toBe("회원가입 — 모아");
    expect(screen.getByRole("button", { name: "계정 만들기" })).toBeTruthy();
    expect(username().value).toBe("alice");
    expect(
      screen
        .getByRole("tab", { name: "회원가입" })
        .getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("/signup으로 바로 들어오면 가입 모드로 시작한다", () => {
    renderAt("/signup");
    expect(password().autocomplete).toBe("new-password");
    expect(screen.getByRole("button", { name: "계정 만들기" })).toBeTruthy();
  });

  it("비밀번호 규칙 힌트는 항상 입력란 설명에 연결된다", async () => {
    renderAt("/login");
    expect(describedBy(password())).toEqual(["password-hint"]);
    expect(document.getElementById("password-hint")?.textContent).toContain(
      "최소 12자",
    );

    await userEvent
      .setup()
      .click(screen.getByRole("tab", { name: "회원가입" }));
    expect(describedBy(password())).toEqual(["password-hint"]);
    expect(describedBy(username())).toEqual(["username-hint"]);
  });

  it("가입 중 사용자명의 허용되지 않는 문자는 입력하는 즉시, 길이는 입력란을 벗어난 뒤에 알린다", async () => {
    const user = userEvent.setup();
    renderAt("/signup");
    await user.type(username(), "al");
    expect(document.getElementById("username-problem")).toBeNull();

    await user.type(username(), " ice!");
    const problem = document.getElementById("username-problem");
    expect(problem?.textContent).toBe("영문, 숫자, _, - 만 사용할 수 있어요");
    expect(describedBy(username())).toEqual([
      "username-hint",
      "username-problem",
    ]);
    expect(username().getAttribute("aria-invalid")).toBe("true");

    await user.clear(username());
    await user.type(username(), "al");
    await user.tab();
    expect(document.getElementById("username-problem")?.textContent).toBe(
      "3자 이상 입력해 주세요",
    );
    await user.type(username(), "ice");
    expect(document.getElementById("username-problem")).toBeNull();
    expect(username().getAttribute("aria-invalid")).toBeNull();
  });

  it("가입 중 비밀번호가 12자보다 짧으면 입력란을 벗어난 뒤 현재 글자 수와 함께 알리고, 채우면 사라진다", async () => {
    const user = userEvent.setup();
    renderAt("/signup");
    await user.type(password(), "short-pass");
    expect(document.getElementById("password-problem")).toBeNull();
    await user.tab();
    await user.tab();
    expect(document.getElementById("password-problem")?.textContent).toBe(
      "12자 이상 입력해 주세요 (지금 10자)",
    );
    expect(describedBy(password())).toEqual([
      "password-hint",
      "password-problem",
    ]);

    await user.type(password(), "-and-longer");
    expect(document.getElementById("password-problem")).toBeNull();
  });

  it("로그인 모드에서는 가입 규칙으로 검증하지 않는다", async () => {
    const user = userEvent.setup();
    renderAt("/login");
    await user.type(username(), "a b!");
    await user.tab();
    expect(document.getElementById("username-problem")).toBeNull();
  });

  it("가입 규칙에 어긋난 사용자명은 서버로 보내지 않고 입력한 내용을 지우지 않는다", async () => {
    const user = userEvent.setup();
    renderAt("/signup");
    await user.type(username(), "bad name");
    await user.type(password(), "correct-horse-battery");
    await user.click(screen.getByRole("button", { name: "계정 만들기" }));
    expect(register).not.toHaveBeenCalled();
    expect(username().value).toBe("bad name");
    expect(password().value).toBe("correct-horse-battery");
    expect(document.getElementById("username-problem")?.textContent).toBe(
      "영문, 숫자, _, - 만 사용할 수 있어요",
    );
  });

  it("유효한 가입 입력은 register로 보내고 방 목록으로 이동한다", async () => {
    const user = userEvent.setup();
    renderAt("/signup");
    await user.type(username(), "alice_01");
    await user.type(password(), "correct-horse-battery");
    await user.click(screen.getByRole("button", { name: "계정 만들기" }));
    expect(register).toHaveBeenCalledWith({
      username: "alice_01",
      password: "correct-horse-battery",
    });
    expect(await screen.findByText("방 목록")).toBeTruthy();
  });
});
