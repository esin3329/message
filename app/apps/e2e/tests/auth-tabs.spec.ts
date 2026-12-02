import { expect, test } from "../support/fixtures.js";
import {
  createRoom,
  roomHeading,
  roomIdOf,
  sendMessage,
  signIn,
  trackRealtime,
  waitForRealtime,
} from "../support/pages.js";
import { uniqueName } from "../support/rest.js";

// A1: two tabs of one browser share the refresh cookie. Reloading them at the same moment must
// not make the server see a reused token (which would revoke the whole session family).
const reloadRounds = 4;

test("같은 브라우저의 탭 두 개를 동시에 새로고침해도 로그인이 유지되고, 한 탭에서 로그아웃하면 다른 탭도 로그인 화면이 된다", async ({
  openSession,
  accounts,
}) => {
  const roomName = uniqueName("e2e-tabs");
  const { context, page: first } = await openSession();
  const refreshStatuses: number[] = [];
  context.on("response", (response) => {
    if (
      new URL(response.url()).pathname === "/api/auth/refresh" &&
      response.request().method() === "POST"
    )
      refreshStatuses.push(response.status());
  });

  await signIn(first, accounts.carol);
  await createRoom(first, roomName);
  await sendMessage(first, uniqueName("tabs-hello"));
  // The first load of /login restored without a cookie (401) before the sign-in; not part of this check.
  refreshStatuses.length = 0;

  const second = await context.newPage();
  await trackRealtime(second);
  await second.goto(first.url());
  await expect(roomHeading(second, roomName)).toBeVisible();
  await waitForRealtime(second);

  const tabs = [first, second];
  for (let round = 1; round <= reloadRounds; round += 1) {
    await Promise.all(tabs.map((tab) => tab.reload()));
    for (const tab of tabs) {
      await expect(roomHeading(tab, roomName)).toBeVisible();
      await expect(tab).toHaveURL(new RegExp(`/rooms/${roomIdOf(first)}$`));
      await waitForRealtime(tab);
    }
  }
  // Every restore went to the server (a freshly loaded page has no token yet); none was refused.
  expect(refreshStatuses.length).toBeGreaterThanOrEqual(reloadRounds);
  expect(refreshStatuses.filter((status) => status !== 200)).toEqual([]);

  // The restored session is a working one: history is readable in both tabs.
  for (const tab of tabs) await expect(tab.getByRole("article")).toHaveCount(1);

  // Logging out in one tab ends the other one through the BroadcastChannel.
  await first.getByRole("button", { name: "로그아웃" }).click();
  await expect(first).toHaveURL(/\/login$/);
  await expect(second).toHaveURL(/\/login$/);
  await expect(
    second.getByRole("button", { name: "로그인", exact: true }),
  ).toBeVisible();
});
