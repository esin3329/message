import { expect, test } from "../support/fixtures.js";
import {
  backToRoomList,
  composerLabel,
  createRoom,
  expectMessage,
  openRoomFromList,
  roomHeading,
  sendMessage,
  signIn,
  waitForRealtime,
  waitForRealtimeLoss,
} from "../support/pages.js";
import {
  expireAccessTokenOnNextRoomsRequest,
  failRefresh,
  observeRefresh,
  type RefreshFault,
} from "../support/faults.js";
import { uniqueName } from "../support/rest.js";

test("오프라인이 되어도 화면과 로그인이 유지되고 입력이 막히지 않으며, 온라인이 되면 소켓이 다시 연결된다", async ({
  openSession,
  accounts,
}) => {
  const roomName = uniqueName("e2e-offline");
  const draft = uniqueName("written-offline");
  const { context, page, socket } = await openSession();
  await signIn(page, accounts.dave);
  await createRoom(page, roomName);
  const roomUrl = page.url();
  await waitForRealtime(page);
  const connections = socket.opened();

  // The browser keeps an established WebSocket when it goes "offline", so drop it explicitly.
  await context.setOffline(true);
  await socket.drop();
  await waitForRealtimeLoss(page);

  const input = page.getByLabel(composerLabel);
  await input.fill(draft);
  await expect(input).toBeEnabled();
  await expect(input).toHaveValue(draft);
  await expect(roomHeading(page, roomName)).toBeVisible();
  await expect(page).toHaveURL(roomUrl);

  await context.setOffline(false);
  await expect
    .poll(() => socket.opened(), { timeout: 20_000 })
    .toBeGreaterThan(connections);
  await waitForRealtime(page);
  await expect(page).toHaveURL(roomUrl);
  await expect(input).toHaveValue(draft);
  await sendMessage(page, draft);
  await expectMessage(page, draft);
});

// A2: a refresh that fails for a passing reason (outage, no network) is retried with a short
// backoff; the session and the screen stay. The first request after the token "expired" (401)
// is what starts the refresh.
const passingFaults: { title: string; fault: RefreshFault }[] = [
  { title: "서버가 503을 돌려주는", fault: "503" },
  { title: "네트워크 오류로 닿지 않는", fault: "network" },
];

for (const { title, fault } of passingFaults)
  test(`토큰 갱신이 ${title} 동안 두 번 실패해도 로그아웃되지 않고 세 번째 재시도로 이어진다`, async ({
    openSession,
    accounts,
  }) => {
    const roomName = uniqueName("e2e-refresh-fault");
    const text = uniqueName("after-recovery");
    const { context, page } = await openSession();
    await signIn(page, accounts.dave);
    await createRoom(page, roomName);
    await backToRoomList(page);
    const refreshes = observeRefresh(context);
    await failRefresh(context, [fault, fault]);
    const rooms = await expireAccessTokenOnNextRoomsRequest(page);

    await openRoomFromList(page, roomName);

    // Backoff: 0.5 s, then 2 s (with jitter), then the request that works.
    await expect
      .poll(() => refreshes, { timeout: 15_000 })
      .toEqual([
        fault === "503" ? 503 : "failed",
        fault === "503" ? 503 : "failed",
        200,
      ]);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page).toHaveURL(/\/rooms\/[^/]+$/);
    await expect(roomHeading(page, roomName)).toBeVisible();
    // The request that got the 401 runs again once the session is healthy.
    await expect
      .poll(() => rooms.map((request) => request.status), { timeout: 15_000 })
      .toContain(200);
    expect(rooms[0]?.status).toBe(401);

    await waitForRealtime(page);
    await sendMessage(page, text);
    await expectMessage(page, text);
  });
