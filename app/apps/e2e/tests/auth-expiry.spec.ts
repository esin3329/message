import { expect, test } from "../support/fixtures.js";
import {
  backToRoomList,
  clickOpenRoom,
  createRoom,
  openRoomFromList,
  signIn,
} from "../support/pages.js";
import {
  expireAccessTokenOnNextRoomsRequest,
  failRefresh,
  observeRefresh,
} from "../support/faults.js";
import { uniqueName } from "../support/rest.js";

// A2: an API call that gets 401 refreshes the token once and repeats itself with the new one.
// The 401 is injected in the browser (the server's access token is still valid), and the
// refresh request is the real one unless the scenario says otherwise.
test("액세스 토큰이 만료되어 401을 받으면 한 번 갱신한 뒤 새 토큰으로 같은 요청을 다시 보낸다", async ({
  openSession,
  accounts,
}) => {
  const roomName = uniqueName("e2e-token-expiry");
  const { context, page } = await openSession();
  await signIn(page, accounts.carol);
  await createRoom(page, roomName);
  await backToRoomList(page);
  const refreshes = observeRefresh(context);
  const rooms = await expireAccessTokenOnNextRoomsRequest(page);

  await openRoomFromList(page, roomName);

  await expect
    .poll(() => rooms.map((request) => request.status))
    .toEqual([401, 200]);
  expect(refreshes).toEqual([200]);
  const [rejected, retried] = rooms;
  expect(rejected?.authorization).toMatch(/^Bearer /);
  expect(retried?.authorization).toMatch(/^Bearer /);
  expect(retried?.authorization).not.toBe(rejected?.authorization);
  await expect(page).toHaveURL(/\/rooms\/[^/]+$/);
});

test("서버가 세션을 거부하면(401) 한 번만 시도하고 /login?reason=expired로 이동한다", async ({
  openSession,
  accounts,
}) => {
  const roomName = uniqueName("e2e-session-refused");
  const { context, page } = await openSession();
  await signIn(page, accounts.carol);
  await createRoom(page, roomName);
  await backToRoomList(page);
  const refreshes = observeRefresh(context);
  await failRefresh(context, ["401"]);
  await expireAccessTokenOnNextRoomsRequest(page);

  await clickOpenRoom(page, roomName);

  await expect(page).toHaveURL(/\/login\?reason=expired$/);
  await expect(page.getByText("로그인 세션이 만료되었습니다")).toBeVisible();
  expect(refreshes).toEqual([401]);
});
