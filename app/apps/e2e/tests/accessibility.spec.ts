import { expect, test } from "../support/fixtures.js";
import { expectNoAxeViolations } from "../support/axe.js";
import {
  backToRoomList,
  createRoom,
  signIn,
  toggleTheme,
} from "../support/pages.js";
import { uniqueName } from "../support/rest.js";

// F7: document title, focus after a screen change, reduced motion, and the automated axe checks.
//
// What these scenarios check on top of axe (which only judges one DOM snapshot): that the focus
// goes where the screen change leads it, that the keyboard reaches every control of the sign-in
// form in reading order and draws a focus ring on each, and that motion is switched off on request.
// What stays unchecked here and needs a person with NVDA/VoiceOver: whether the live regions
// (new message, connection state) are announced once and make sense, whether the dividers and
// "continued" messages read well article by article, 200 % zoom and reflow, forced colours, and
// touch-target size on a real phone. The axe checks of the room and room-list screens sit with
// their scenarios (conversation.spec.ts, onboarding.spec.ts), where those screens have content.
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

test("로그인·가입 화면은 시스템·라이트·다크 테마 모두에서 axe 자동 점검을 통과한다", async ({
  page,
}) => {
  for (const path of ["/login", "/signup"]) {
    await page.goto(path);
    // axe judges what is on screen: wait until the screen replaced the loading placeholder.
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expectNoAxeViolations(page, `${path} (system theme)`);
    // The theme button cycles system -> light -> dark -> system.
    await toggleTheme(page, "light");
    await expectNoAxeViolations(page, `${path} (light theme)`);
    await toggleTheme(page, "dark");
    await expectNoAxeViolations(page, `${path} (dark theme)`);
    await toggleTheme(page, "system");
  }
});

test("키보드만으로 로그인 폼의 모든 조작 요소에 읽는 순서대로 닿고, 포커스한 요소마다 포커스 표시가 그려진다", async ({
  page,
}) => {
  await page.goto("/login");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

  const stops: { name: string; ring: boolean }[] = [];
  for (let step = 0; step < 12; step += 1) {
    await page.keyboard.press("Tab");
    const stop = await page.evaluate(() => {
      const element = document.activeElement;
      if (!element || element === document.body) return null;
      const style = getComputedStyle(element);
      return {
        name:
          element.getAttribute("aria-label") ??
          (element as HTMLElement).innerText.trim() ??
          element.id,
        id: element.id,
        submit: element.matches('button[type="submit"]'),
        // :focus-visible styling of the app: an outline or a box-shadow ring.
        ring:
          (style.outlineStyle !== "none" &&
            parseFloat(style.outlineWidth) > 0) ||
          style.boxShadow !== "none",
      };
    });
    if (!stop) break;
    stops.push({ name: stop.id || stop.name, ring: stop.ring });
    if (stop.submit) break;
  }
  const names = stops.map((stop) => stop.name);
  expect(names.indexOf("username")).toBeGreaterThanOrEqual(0);
  expect(names.indexOf("password")).toBeGreaterThan(names.indexOf("username"));
  // The last stop is the submit button.
  expect(names.at(-1)).toMatch(/^로그인/);
  expect(stops.filter((stop) => !stop.ring).map((stop) => stop.name)).toEqual(
    [],
  );
  test.info().annotations.push({
    type: "tab order /login",
    description: names.join(" > "),
  });
});
