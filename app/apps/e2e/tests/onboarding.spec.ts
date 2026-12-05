import { expect, newSession, test, type Session } from "../support/fixtures.js";
import { expectNoAxeViolations, type KnownViolation } from "../support/axe.js";
import {
  createRoom,
  roomHeading,
  sendMessage,
  signIn,
  signUp,
  backToRoomList,
  expectMessage,
} from "../support/pages.js";
import { newAccount, uniqueName } from "../support/rest.js";
import { webUrl } from "../support/env.js";

// F8 (/login and /signup are separate screens), F6 (sign-up validation and the newcomer guide),
// and the browser's real refresh/logout path of D2/D3: the Origin header a browser sends on its
// own is what the API accepts. The sign-ups here come from the budget that globalSetup renews
// (Stack.resetAbuseLimits); every scenario signs up its own account through the form.
test.describe.configure({ mode: "serial" });

// Found by axe, outside this package's scope to fix (web styles): the live field-problem text
// (.field-error, 11.84px in #b95f54 on #fffefa) has a contrast of 4.31:1, below the 4.5:1 that
// WCAG 1.4.3 asks of normal-size text. Reported with the PR; delete these entries once the colour is fixed.
const fieldErrorContrast: KnownViolation[] = [
  "#username-problem",
  "#password-problem",
].map((target) => ({
  rule: "color-contrast",
  target,
  reason: "field-error colour is 4.31:1 on the light card (needs 4.5:1)",
}));

test("/login과 /signup은 각자 주소·제목·자동완성을 가지고 탭으로 오가며, 로그인하지 않은 /rooms는 /login으로 간다", async ({
  page,
}) => {
  const heading = page.getByRole("heading", { level: 1 });
  const username = page.getByLabel("사용자명");
  const password = page.getByLabel("비밀번호", { exact: true });
  const tab = (name: string) => page.getByRole("tab", { name });

  await page.goto("/login");
  await expect(page).toHaveTitle("로그인 — 모아");
  await expect(heading).toHaveText("다시 만나 반가워요");
  await expect(tab("로그인")).toHaveAttribute("aria-selected", "true");
  await expect(tab("회원가입")).toHaveAttribute("aria-selected", "false");
  await expect(username).toHaveAttribute("autocomplete", "username");
  await expect(password).toHaveAttribute("autocomplete", "current-password");
  await expect(
    page.getByRole("button", { name: "로그인", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("최소 12자")).toBeVisible();

  await tab("회원가입").click();
  await expect(page).toHaveURL(/\/signup$/);
  await expect(page).toHaveTitle("회원가입 — 모아");
  await expect(heading).toHaveText("함께 대화해요");
  await expect(tab("회원가입")).toHaveAttribute("aria-selected", "true");
  await expect(password).toHaveAttribute("autocomplete", "new-password");
  await expect(page.getByRole("button", { name: "계정 만들기" })).toBeVisible();
  await expect(
    page.getByText("3~32자 · 영문, 숫자, _, - 사용 가능"),
  ).toBeVisible();

  // The address alone selects the screen: a reload or a pasted link lands on the same one.
  await page.reload();
  await expect(heading).toHaveText("함께 대화해요");

  await tab("로그인").click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(heading).toHaveText("다시 만나 반가워요");

  await page.goto("/rooms");
  await expect(page).toHaveURL(/\/login$/);
  await expect(heading).toHaveText("다시 만나 반가워요");
});

test("가입 폼은 입력하는 동안 규칙을 알리고, 규칙에 어긋난 제출은 요청을 보내지 않는다", async ({
  page,
}) => {
  const registrations: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/auth/register"))
      registrations.push(request.url());
  });
  await page.goto("/signup");
  const username = page.getByLabel("사용자명");
  const password = page.getByLabel("비밀번호", { exact: true });

  // A wrong character is reported while typing; "too short" waits until the field is left.
  await username.fill("a b!");
  await expect(
    page.getByText("영문, 숫자, _, - 만 사용할 수 있어요"),
  ).toBeVisible();
  await expect(username).toHaveAttribute("aria-invalid", "true");
  await expect(username).toHaveAccessibleDescription(
    /3~32자.*영문, 숫자, _, - 만 사용할 수 있어요/,
  );
  await username.fill("ab");
  await expect(page.getByText("3자 이상 입력해 주세요")).toHaveCount(0);
  await password.focus();
  await expect(page.getByText("3자 이상 입력해 주세요")).toBeVisible();

  await password.fill("short");
  await username.focus();
  await expect(
    page.getByText("12자 이상 입력해 주세요 (지금 5자)"),
  ).toBeVisible();
  await expect(password).toHaveAttribute("aria-invalid", "true");
  await expectNoAxeViolations(
    page,
    "/signup with field problems",
    fieldErrorContrast,
  );

  await page.getByRole("button", { name: "계정 만들기" }).click();
  await expect(page).toHaveURL(/\/signup$/);
  // The typed values survive a refused submission.
  await expect(username).toHaveValue("ab");
  await expect(password).toHaveValue("short");
  expect(registrations).toEqual([]);

  await username.fill(uniqueName("fixed"));
  await expect(page.getByText("3자 이상 입력해 주세요")).toHaveCount(0);
  await expect(username).not.toHaveAttribute("aria-invalid", "true");
});

let newcomer: Session;
const owner = newAccount("e2e-onb-owner");
const guest = newAccount("e2e-onb-guest");
const ownerRoom = uniqueName("e2e-onb-room");

test.afterAll(async () => {
  await newcomer?.context.close();
});

test("가입하면 방 목록의 신규 안내가 보이고, 방을 만들면 안내가 사라진다", async ({
  browser,
}) => {
  newcomer = await newSession(browser);
  const { page } = newcomer;
  await signUp(page, owner);
  await expect(page).toHaveTitle("대화방 — 모아");
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();

  const guide = page.getByRole("region", { name: "첫 대화를 시작해 볼까요?" });
  await expect(guide).toBeVisible();
  await expect(
    guide.getByRole("heading", { name: "추천 방 참여" }),
  ).toBeVisible();
  await expect(
    guide.getByRole("heading", { name: "새 방 만들기" }),
  ).toBeVisible();
  await expect(guide.getByText("추천 방을 불러오는 중…")).toHaveCount(0);
  await expect(page.getByText("0개의 대화")).toBeVisible();
  await expectNoAxeViolations(page, "/rooms newcomer guide");

  // "방 이름 정하러 가기" moves the keyboard to the name field.
  await guide.getByRole("button", { name: "방 이름 정하러 가기" }).click();
  await expect(page.getByLabel("새 대화방 이름")).toBeFocused();

  await createRoom(page, ownerRoom);
  await backToRoomList(page);
  await expect(guide).toHaveCount(0);
  await expect(page.getByText("1개의 대화")).toBeVisible();
  await expectNoAxeViolations(page, "/rooms after the first room");
});

test("브라우저가 보내는 갱신·로그아웃 요청은 Origin 검증을 통과하고, 로그아웃하면 새로고침해도 로그인 화면이다", async () => {
  const { page } = newcomer;
  await page.goto("/rooms");
  await expect(page.getByRole("heading", { name: "둘러보기" })).toBeVisible();

  // Reload: the session is restored through POST /api/auth/refresh, sent with the browser's Origin.
  const refresh = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/auth/refresh") &&
      response.request().method() === "POST",
  );
  await page.reload();
  const refreshed = await refresh;
  expect(refreshed.status()).toBe(200);
  expect(await refreshed.request().headerValue("origin")).toBe(webUrl);
  await expect(page.getByRole("heading", { name: "둘러보기" })).toBeVisible();
  await expect(page.locator(".user-chip")).toContainText(owner.username);

  const logout = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/auth/logout") &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "로그아웃" }).click();
  const loggedOut = await logout;
  expect(loggedOut.status()).toBeLessThan(300);
  expect(await loggedOut.request().headerValue("origin")).toBe(webUrl);
  await expect(page).toHaveURL(/\/login$/);

  // The refresh cookie is gone: the next load asks once, is refused as unauthenticated (401, not a
  // rejected origin), and stays on the sign-in screen.
  const restore = page.waitForResponse((response) =>
    response.url().endsWith("/api/auth/refresh"),
  );
  await page.goto("/rooms");
  expect((await restore).status()).toBe(401);
  await expect(page).toHaveURL(/\/login$/);

  // The account is intact: signing in again shows the room made before the logout.
  await signIn(page, owner);
  await expect(
    page.getByRole("region", { name: "첫 대화를 시작해 볼까요?" }),
  ).toHaveCount(0);
  await expect(
    page.getByText(ownerRoom, { exact: true }).first(),
  ).toBeVisible();
});

test("새로 가입한 다른 사용자에게는 방금 만든 방이 추천 방으로 보이고, 추천 방으로 참여해 첫 메시지를 보낼 수 있다", async ({
  browser,
}) => {
  const session = await newSession(browser);
  try {
    const { page } = session;
    await signUp(page, guest);
    const guide = page.getByRole("region", {
      name: "첫 대화를 시작해 볼까요?",
    });
    await expect(guide).toBeVisible();
    // The most recently active public room comes first: the one made a moment ago.
    const suggestion = guide.getByRole("link").first();
    await expect(suggestion).toContainText(ownerRoom);
    await expect(suggestion).toContainText("명 참여");

    await suggestion.click();
    await expect(page).toHaveURL(/\/rooms\/[^/]+$/);
    await expect(roomHeading(page, ownerRoom)).toBeVisible();
    await page.getByRole("button", { name: "대화방 참여하기" }).click();
    const first = uniqueName("first-message");
    await sendMessage(page, first);
    await expectMessage(page, first);

    await backToRoomList(page);
    await expect(guide).toHaveCount(0);
    await expect(page.getByText("1개의 대화")).toBeVisible();
  } finally {
    await session.context.close();
  }
});
