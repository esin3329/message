import { expect, newSession, test, type Session } from "../support/fixtures.js";
import {
  backToRoomList,
  createRoom,
  openRoomFromList,
  roomHeading,
  sendMessage,
  signIn,
} from "../support/pages.js";
import { uniqueName } from "../support/rest.js";

// C3/C4: the room screen manages the room, and the room list shows what was not read. Alice
// and bob log in once for the whole file (D1 allows five logins per minute per account); every
// test uses rooms of its own.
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

test("소유자가 방 이름을 바꾸면 실시간으로 반영되고, 나가기·삭제는 목록에서 방을 치운다", async () => {
  const roomName = uniqueName("e2e-managed");
  const renamed = uniqueName("e2e-renamed");

  await alice.page.goto("/rooms");
  await createRoom(alice.page, roomName);
  await bob.page.goto("/rooms");
  await bob.page
    .locator(".room-row")
    .filter({ hasText: roomName })
    .getByRole("button", { name: "참여하기" })
    .click();
  await expect(roomHeading(bob.page, roomName)).toBeVisible();

  // The owner renames; the other tab sees the new name without reloading.
  await alice.page.getByRole("button", { name: "이름 변경" }).click();
  await alice.page.getByLabel("새 방 이름").fill(renamed);
  await alice.page.getByRole("button", { name: "저장" }).click();
  await expect(roomHeading(alice.page, renamed)).toBeVisible();
  await expect(roomHeading(bob.page, renamed)).toBeVisible();

  // A member leaves; their list offers "참여하기" again, the owner keeps the room.
  await bob.page.getByRole("button", { name: "나가기" }).click();
  await expect(bob.page).toHaveURL(/\/rooms$/);
  await expect(
    bob.page
      .locator(".room-row")
      .filter({ hasText: renamed })
      .getByRole("button", { name: "참여하기" }),
  ).toBeVisible();
  await expect(roomHeading(alice.page, renamed)).toBeVisible();

  // The owner deletes the room; both lists forget it.
  await alice.page.once("dialog", (dialog) => void dialog.accept());
  await alice.page.getByRole("button", { name: "방 삭제" }).click();
  await expect(alice.page).toHaveURL(/\/rooms$/);
  await expect(alice.page.getByText(renamed, { exact: true })).toHaveCount(0);
  await bob.page.reload();
  await expect(bob.page.getByText(renamed, { exact: true })).toHaveCount(0);
});

test("읽지 않은 방은 내 방에 배지로 표시되고, 방에서 바닥까지 읽으면 배지가 사라진다", async () => {
  const roomName = uniqueName("e2e-unread");
  const greeting = uniqueName("unread-hello");
  const text = uniqueName("unread-ping");

  await alice.page.goto("/rooms");
  await createRoom(alice.page, roomName);
  await bob.page.goto("/rooms");
  await bob.page
    .locator(".room-row")
    .filter({ hasText: roomName })
    .getByRole("button", { name: "참여하기" })
    .click();
  await expect(roomHeading(bob.page, roomName)).toBeVisible();

  // Bob reads the room to the bottom; the read position is what the divider anchors on later.
  const readMarked = bob.page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      /\/api\/rooms\/[^/]+\/read$/.test(new URL(response.url()).pathname),
  );
  await sendMessage(bob.page, greeting);
  await readMarked;
  await backToRoomList(bob.page);

  // While bob is away, alice sends a message.
  await sendMessage(alice.page, text);
  await bob.page.reload();
  const badge = bob.page
    .locator(".room-row")
    .filter({ hasText: roomName })
    .locator(".unread-badge");
  await expect(badge).toBeVisible();

  // Entering the room shows the unread divider above the new message.
  await openRoomFromList(bob.page, roomName);
  await expect(bob.page.getByText("여기부터 안 읽음")).toBeVisible();
  await expect(
    bob.page.getByRole("article").filter({ hasText: text }),
  ).toBeVisible();

  // Reading to the bottom (sending a reply scrolls there) advances the position; the
  // divider goes away and so does the badge on the list.
  await sendMessage(bob.page, uniqueName("unread-reply"));
  await expect(bob.page.getByText("여기부터 안 읽음")).toHaveCount(0);
  await backToRoomList(bob.page);
  await expect(
    bob.page
      .locator(".room-row")
      .filter({ hasText: roomName })
      .locator(".unread-badge"),
  ).toHaveCount(0);
});
