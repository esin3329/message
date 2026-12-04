import { expect, newSession, test, type Session } from "../support/fixtures.js";
import {
  backToRoomList,
  createRoom,
  expectMessage,
  joinRoom,
  openRoomFromList,
  queueMessage,
  sendMessage,
  signIn,
  waitForRealtime,
  waitForRealtimeLoss,
} from "../support/pages.js";
import { uniqueName } from "../support/rest.js";

// F2/F3: the room list follows other users without a reload, and the room screen tells about a
// lost connection. Carol creates and talks, erin watches. Each logs in once for the file (D1
// allows five logins per minute per account).
test.describe.configure({ mode: "serial" });

let carol: Session;
let erin: Session;
const roomName = uniqueName("e2e-live-list");

test.beforeAll(async ({ browser, accounts }) => {
  carol = await newSession(browser);
  erin = await newSession(browser);
  await signIn(carol.page, accounts.carol);
  await signIn(erin.page, accounts.erin);
});

test.afterAll(async () => {
  await carol?.context.close();
  await erin?.context.close();
});

test("다른 사용자가 만든 방이 새로고침 없이 둘러보기에 나타나고, 참여한 방의 새 메시지가 미리보기와 배지로 반영된다", async () => {
  const text = uniqueName("live-list-ping");
  await erin.page.goto("/rooms");
  await waitForRealtime(erin.page);
  await carol.page.goto("/rooms");
  await createRoom(carol.page, roomName);

  // The new room appears in erin's browse section by itself, as a single row to click.
  const row = erin.page.locator(".room-row").filter({ hasText: roomName });
  await expect(row).toBeVisible();
  await expect(row.getByRole("button")).toHaveCount(0);

  // The row leads to the room's join panel; joining there is the only way in.
  await joinRoom(erin.page, roomName);
  await backToRoomList(erin.page);
  await expect(row.locator(".unread-badge")).toHaveCount(0);

  // Carol's message reaches erin's list: preview and unread badge, no reload.
  await sendMessage(carol.page, text);
  await expect(row.locator(".room-preview")).toContainText(text);
  await expect(row.locator(".unread-badge")).toHaveText("1");
});

test("연결이 끊기면 방 화면이 알리고, 입력은 막지 않으며, 다시 연결되면 '연결됨'을 잠깐 보인 뒤 큐의 메시지를 보낸다", async () => {
  const queued = uniqueName("sent-while-offline");
  await openRoomFromList(erin.page, roomName);
  await waitForRealtime(erin.page);
  const banner = erin.page.getByRole("status", { name: "연결 상태" });
  // The live region exists from the start (so changes are announced) but shows nothing.
  await expect(banner).toBeAttached();
  await expect(banner).toHaveText("");

  // Record every text the banner shows; "연결됨" lasts only a second.
  await erin.page.evaluate(() => {
    const log: string[] = [];
    Object.assign(window, { bannerLog: log });
    const region = document.querySelector('[aria-label="연결 상태"]')!;
    new MutationObserver(() => log.push(region.textContent ?? "")).observe(
      region,
      { childList: true, characterData: true, subtree: true },
    );
  });
  const bannerLog = (): Promise<string[]> =>
    erin.page.evaluate(
      () => (window as unknown as { bannerLog: string[] }).bannerLog,
    );

  await erin.context.setOffline(true);
  await erin.socket.drop();
  await waitForRealtimeLoss(erin.page);
  await expect(banner).toHaveText(
    "오프라인 상태입니다. 연결되면 자동으로 전송됩니다.",
  );

  // Typing and sending stay possible; the text waits in the queue.
  await queueMessage(erin.page, queued);

  await erin.context.setOffline(false);
  await expectMessage(carol.page, queued);
  await expect(banner).toHaveText("");
  const log = await bannerLog();
  const offlineAt = log.indexOf(
    "오프라인 상태입니다. 연결되면 자동으로 전송됩니다.",
  );
  const connectedAt = log.indexOf("연결됨");
  expect(offlineAt).toBeGreaterThanOrEqual(0);
  expect(connectedAt).toBeGreaterThan(offlineAt);
  expect(log.at(-1)).toBe("");
});
