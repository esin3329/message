import { expect, test } from "../support/fixtures.js";
import {
  createRoom,
  expectMessage,
  joinRoom,
  roomHeading,
  sendMessage,
  signIn,
  waitForRealtime,
} from "../support/pages.js";
import { uniqueName } from "../support/rest.js";

// README "두 브라우저로 확인" 1~5단계. Two browser contexts keep cookies apart, so alice and
// bob are really two users (two tabs of one context would share the refresh cookie).
test("A가 만든 방에 B가 참여해 보낸 메시지가 A에 실시간으로 도착하고, 새로고침 뒤에도 이력에 남는다", async ({
  openSession,
  accounts,
}) => {
  const roomName = uniqueName("e2e-room");
  const first = uniqueName("hello-from-bob");
  const second = uniqueName("after-reload");
  const alice = await openSession();
  const bob = await openSession();

  // 1. A 로그인 후 공개 방 생성
  await signIn(alice.page, accounts.alice);
  await createRoom(alice.page, roomName);
  await waitForRealtime(alice.page);

  // 2. B 로그인 후 그 방에 참여
  await signIn(bob.page, accounts.bob);
  await joinRoom(bob.page, roomName);

  // 3. B가 보낸 메시지가 B의 목록에 보이고 A에도 바로 도착한다
  await sendMessage(bob.page, first);
  await expectMessage(bob.page, first);
  await expectMessage(alice.page, first);

  // 4. A를 새로고침해도 로그인과 방이 유지되고, 이력에 B의 메시지가 남아 있으며 실시간도 다시 연결된다
  await alice.page.reload();
  await expect(roomHeading(alice.page, roomName)).toBeVisible();
  await expectMessage(alice.page, first);
  await waitForRealtime(alice.page);
  await sendMessage(bob.page, second);
  await expectMessage(alice.page, second);
  await expectMessage(alice.page, first);
});

// README 5단계: 가입하지 않은 계정은 이력을 읽을 수 없다.
test("방에 참여하지 않은 계정은 이력 요청이 403 ROOM_FORBIDDEN이고 화면에도 이력이 보이지 않는다", async ({
  openApi,
  openSession,
  accounts,
}) => {
  const roomName = uniqueName("e2e-private-ish");
  const aliceApi = await openApi(accounts.alice);
  const roomId = await aliceApi.createRoom(roomName);

  const bobApi = await openApi(accounts.bob);
  const response = await bobApi.roomMessages(roomId);
  expect(response.status()).toBe(403);
  expect(await response.json()).toMatchObject({
    error: { code: "ROOM_FORBIDDEN" },
  });

  const bob = await openSession();
  await signIn(bob.page, accounts.bob);
  await bob.page.goto(`/rooms/${roomId}`);
  await expect(roomHeading(bob.page, roomName)).toBeVisible();
  await expect(
    bob.page.getByRole("heading", { name: "이 대화에 참여해 보세요" }),
  ).toBeVisible();
  await expect(bob.page.getByLabel("메시지 입력")).toHaveCount(0);
});
