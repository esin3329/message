import { expect, newSession, test, type Session } from "../support/fixtures.js";
import {
  createRoom,
  expectMessages,
  joinRoom,
  messageLocator,
  queueMessage,
  roomIdOf,
  sendMessage,
  signIn,
  waitForRealtime,
  waitForRealtimeLoss,
} from "../support/pages.js";
import { uniqueName } from "../support/rest.js";
import { countMessages } from "../support/seed.js";

// B1: sending is queued, ordered, and idempotent. alice and bob log in once for the whole file
// (D1 allows five logins per minute per account); every test uses a room of its own.
test.describe.configure({ mode: "serial" });

let alice: Session;
let bob: Session;

test.beforeAll(async ({ browser, accounts }) => {
  alice = await newSession(browser);
  bob = await newSession(browser);
  await signIn(alice.page, accounts.alice);
  await signIn(bob.page, accounts.bob);
});

test.afterAll(async () => {
  await alice?.context.close();
  await bob?.context.close();
});

// Alice creates a room, bob joins it; both are connected when this returns.
async function openSharedRoom(): Promise<{ roomId: string; roomName: string }> {
  const roomName = uniqueName("e2e-chat");
  await alice.page.goto("/rooms");
  const roomId = (await createRoom(alice.page, roomName), roomIdOf(alice.page));
  await bob.page.goto("/rooms");
  await joinRoom(bob.page, roomName);
  await Promise.all([waitForRealtime(alice.page), waitForRealtime(bob.page)]);
  return { roomId, roomName };
}

test("같은 방에서 연속 3건을 Enter로 보내면 양쪽에 한 번씩 순서대로 보이고, 새로고침 뒤에도 실시간으로 받는다", async () => {
  const [first, second, third, fourth] = [1, 2, 3, 4].map((index) =>
    uniqueName(`msg${index}`),
  );
  await openSharedRoom();

  for (const text of [first, second, third])
    await sendMessage(alice.page, text);
  await expectMessages(alice.page, [first, second, third]);
  await expectMessages(bob.page, [first, second, third]);

  await alice.page.reload();
  await expectMessages(alice.page, [first, second, third]);
  await waitForRealtime(alice.page);

  await sendMessage(bob.page, fourth);
  await expectMessages(alice.page, [first, second, third, fourth]);
  await expectMessages(bob.page, [first, second, third, fourth]);
});

test("오프라인에서 보낸 메시지는 전송 중으로 남았다가 온라인이 되면 자동으로 다시 전송되어 수신자에게 한 번만 도착한다", async () => {
  const text = uniqueName("sent-offline");
  const { roomId } = await openSharedRoom();

  await alice.context.setOffline(true);
  await alice.socket.drop();
  await waitForRealtimeLoss(alice.page);

  await queueMessage(alice.page, text);
  const pending = messageLocator(alice.page, text);
  await expect(pending).toHaveCount(1);
  await expect(pending).toContainText("전송 중");
  await expect(alice.page.getByRole("alert")).toContainText(
    "연결이 끊겼습니다",
  );
  await expect(messageLocator(bob.page, text)).toHaveCount(0);

  await alice.context.setOffline(false);
  // Reconnection backs off for a few seconds, so allow more than the default timeout.
  await expect(pending).not.toContainText("전송 중", { timeout: 20_000 });
  await expectMessages(alice.page, [text]);
  await expectMessages(bob.page, [text]);
  expect(countMessages(roomId)).toBe(1);
});

test("응답이 사라져 실패로 표시된 메시지를 다시 보내도 서버에는 한 번만 저장된다", async () => {
  test.setTimeout(60_000);
  const text = uniqueName("lost-reply");
  const { roomId } = await openSharedRoom();

  // The server stores the message and tells bob, but neither the ack nor the live copy reaches alice.
  alice.socket.holdReplies(true);
  try {
    await sendMessage(alice.page, text);
    await expectMessages(bob.page, [text]);
    const failed = alice.page.getByRole("button", { name: "다시 보내기" });
    await expect(failed).toBeVisible({ timeout: 20_000 });
    alice.socket.holdReplies(false);
    await failed.click();
  } finally {
    alice.socket.holdReplies(false);
  }
  await expect(
    alice.page.getByRole("button", { name: "다시 보내기" }),
  ).toHaveCount(0);
  await expectMessages(alice.page, [text]);
  await expectMessages(bob.page, [text]);
  expect(countMessages(roomId)).toBe(1);
});

test("서버에 닿지 못해 실패한 메시지는 삭제할 수 있고 상대에게는 가지 않는다", async () => {
  test.setTimeout(60_000);
  const text = uniqueName("never-arrived");
  const { roomId } = await openSharedRoom();

  alice.socket.holdSends(true);
  try {
    await sendMessage(alice.page, text);
    // exact: the room header also has a "방 삭제" button, which must not match here.
    await expect(
      alice.page.getByRole("button", { name: "삭제", exact: true }),
    ).toBeVisible({ timeout: 20_000 });
    await expect(
      alice.page
        .getByRole("alert")
        .filter({ hasText: "전송 결과를 확인하지 못했습니다" }),
    ).toBeVisible();
  } finally {
    alice.socket.holdSends(false);
  }
  await alice.page.getByRole("button", { name: "삭제", exact: true }).click();
  await expect(messageLocator(alice.page, text)).toHaveCount(0);
  await expect(messageLocator(bob.page, text)).toHaveCount(0);
  expect(countMessages(roomId)).toBe(0);
});
