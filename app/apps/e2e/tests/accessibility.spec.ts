import { expect, test } from "../support/fixtures.js";
import { backToRoomList, createRoom, signIn } from "../support/pages.js";
import { uniqueName } from "../support/rest.js";

// F7 (document title, focus, reduced motion only; automated axe checks are a later step).
test("화면이 바뀔 때마다 문서 제목이 바뀌고, 처음 화면을 뺀 전환에서는 주 제목(h1)으로 포커스가 이동한다", async ({
  openSession,
  accounts,
}) => {
  const roomName = uniqueName("e2e-a11y");
  const { page } = await openSession();
  const heading = page.getByRole("heading", { level: 1 });

  // The screen the app opens with must not steal focus.
  await page.goto("/login");
  await expect(page).toHaveTitle("로그인 — 모아");
  await expect(heading).toBeVisible();
  await expect(heading).not.toBeFocused();

  await signIn(page, accounts.erin);
  await expect(page).toHaveTitle("대화방 — 모아");
  await expect(heading).toBeFocused();

  await createRoom(page, roomName);
  await expect(page).toHaveTitle(`${roomName} — 모아`);
  await expect(heading).toHaveText(roomName);
  await expect(heading).toBeFocused();

  await backToRoomList(page);
  await expect(page).toHaveTitle("대화방 — 모아");
  await expect(heading).toBeFocused();

  await page.getByRole("button", { name: "로그아웃" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page).toHaveTitle("로그인 — 모아");
  await expect(heading).toBeFocused();

  // A room that does not exist gets its own title.
  await signIn(page, accounts.erin);
  await page.goto("/rooms/does-not-exist");
  await expect(page).toHaveTitle("대화방을 찾을 수 없습니다 — 모아");
  await expect(heading).toHaveText("대화방을 찾을 수 없습니다.");
});

test("동작 줄이기 설정에서는 전환·애니메이션·부드러운 스크롤이 꺼진다", async ({
  page,
}) => {
  await page.goto("/login");
  const button = page.getByRole("button", { name: "로그인", exact: true });
  const motion = (): Promise<{
    transition: string;
    animation: string;
    scroll: string;
  }> =>
    button.evaluate((element) => ({
      transition: getComputedStyle(element).transitionProperty,
      animation: getComputedStyle(element).animationName,
      scroll: getComputedStyle(document.documentElement).scrollBehavior,
    }));

  await page.emulateMedia({ reducedMotion: "no-preference" });
  expect((await motion()).transition).toContain("transform");

  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await motion()).toEqual({
    transition: "none",
    animation: "none",
    scroll: "auto",
  });
});
