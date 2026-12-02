import { expect, test } from "../support/fixtures.js";
import {
  expireAccessTokenOnNextRoomDetail,
  observeRefresh,
} from "../support/faults.js";
import {
  backToRoomList,
  createRoom,
  expectMessages,
  joinRoom,
  openRoomFromList,
  sendMessage,
  signIn,
  waitForRealtimeLoss,
} from "../support/pages.js";
import { uniqueName } from "../support/rest.js";
import { countMessages } from "../support/seed.js";

test("재연결할 때 빠진 순번만 채우고 토큰 갱신 뒤 같은 소켓으로 계속 받는다", async ({
  openSession,
  accounts,
}) => {
  const receiver = await openSession();
  const sender = await openSession();
  const roomName = uniqueName("e2e-realtime");
  await signIn(receiver.page, accounts.carol);
  const roomId = await createRoom(receiver.page, roomName);
  await signIn(sender.page, accounts.dave);
  await joinRoom(sender.page, roomName);
  await sendMessage(sender.page, "연결된 상태에서 받은 메시지");
  await expectMessages(receiver.page, ["연결된 상태에서 받은 메시지"]);

  await receiver.context.setOffline(true);
  await receiver.socket.drop();
  await waitForRealtimeLoss(receiver.page);
  await sendMessage(sender.page, "연결이 끊긴 동안 저장된 메시지");
  await expect.poll(() => countMessages(roomId)).toBe(2);
  await expectMessages(receiver.page, ["연결된 상태에서 받은 메시지"]);

  const path = `/api/rooms/${roomId}/messages`;
  const historyRequests: string[] = [];
  const recordHistory = (request: { url: () => string }): void => {
    const url = new URL(request.url());
    if (url.pathname === path) historyRequests.push(url.search);
  };
  receiver.page.on("request", recordHistory);
  const incremental = receiver.page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      response.ok() &&
      url.pathname === path &&
      url.searchParams.get("afterSeq") === "1"
    );
  });
  await receiver.context.setOffline(false);
  await incremental;
  await expectMessages(receiver.page, [
    "연결된 상태에서 받은 메시지",
    "연결이 끊긴 동안 저장된 메시지",
  ]);
  expect(historyRequests).toEqual(["?afterSeq=1&limit=100"]);
  receiver.page.off("request", recordHistory);
  await expect.poll(() => receiver.socket.live()).toBe(1);

  await backToRoomList(receiver.page);
  const opened = receiver.socket.opened();
  const refreshes = observeRefresh(receiver.context);
  const roomRequests = await expireAccessTokenOnNextRoomDetail(receiver.page);
  await openRoomFromList(receiver.page, roomName);
  await expect
    .poll(() => roomRequests.map(({ status }) => status))
    .toEqual([401, 200]);
  expect(refreshes).toEqual([200]);
  await expect.poll(() => receiver.socket.refreshAcks()).toBe(1);
  await sendMessage(sender.page, "같은 소켓이 갱신 뒤 받은 메시지");
  await expectMessages(receiver.page, [
    "연결된 상태에서 받은 메시지",
    "연결이 끊긴 동안 저장된 메시지",
    "같은 소켓이 갱신 뒤 받은 메시지",
  ]);
  expect(receiver.socket.opened()).toBe(opened);
});
