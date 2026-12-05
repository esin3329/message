import { expect, type Locator, type Page } from "@playwright/test";
import type { Account } from "./env.js";

// Every helper here encodes one user-visible step. Scenarios compose these, so a UI change (for
// example Enter-to-send instead of the send button) is fixed in one place.

export {
  trackRealtime,
  waitForRealtime,
  waitForRealtimeLoss,
} from "./socket.js";
import { waitForRealtime } from "./socket.js";

export async function signIn(page: Page, account: Account): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("사용자명").fill(account.username);
  await page.getByLabel("비밀번호", { exact: true }).fill(account.password);
  await page.getByRole("button", { name: "로그인", exact: true }).click();
  await expect(page).toHaveURL(/\/rooms$/);
  await expect(page.getByRole("heading", { name: "둘러보기" })).toBeVisible();
}

/** Signs a new account up through the /signup form (it is signed in afterwards) and waits for /rooms. */
export async function signUp(page: Page, account: Account): Promise<void> {
  await page.goto("/signup");
  await page.getByLabel("사용자명").fill(account.username);
  await page.getByLabel("비밀번호", { exact: true }).fill(account.password);
  await page.getByRole("button", { name: "계정 만들기" }).click();
  await expect(page).toHaveURL(/\/rooms$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "어떤 이야기를 나눌까요?",
  );
}

export function roomHeading(page: Page, roomName: string): Locator {
  return page.getByRole("heading", { level: 1, name: roomName });
}

/** Creates a room from the room list and returns its id once the chat view is open. */
export async function createRoom(page: Page, name: string): Promise<string> {
  await page.getByLabel("새 대화방 이름").fill(name);
  await page.getByRole("button", { name: /^새 방 만들기/ }).click();
  await expect(page).toHaveURL(/\/rooms\/[^/]+$/);
  await expect(roomHeading(page, name)).toBeVisible();
  return roomIdOf(page);
}

export function roomIdOf(page: Page): string {
  const id = new URL(page.url()).pathname.split("/").pop();
  if (!id) throw new Error(`not on a room page: ${page.url()}`);
  return id;
}

/**
 * Joins a room listed on /rooms: the list row is the only way in (F3), it leads to the room
 * screen's join panel, whose button joins. Waits for the chat view.
 */
export async function joinRoom(page: Page, name: string): Promise<void> {
  await clickOpenRoom(page, name);
  await expect(page).toHaveURL(/\/rooms\/[^/]+$/);
  await expect(roomHeading(page, name)).toBeVisible();
  await page.getByRole("button", { name: "대화방 참여하기" }).click();
  await expect(page.getByLabel(composerLabel)).toBeVisible();
}

export const composerLabel = "메시지 입력";

/**
 * Sends a message with Enter (the desktop default, F1) and waits for the server acknowledgement
 * (the composer clears only after the ack). The single place that knows how a message is
 * submitted; `sendMessageWithButton` keeps the click path covered.
 */
export async function sendMessage(page: Page, text: string): Promise<void> {
  await waitForRealtime(page);
  const input = page.getByLabel(composerLabel);
  await input.fill(text);
  await input.press("Enter");
  await expect(input).toHaveValue("");
}

export async function sendMessageWithButton(
  page: Page,
  text: string,
): Promise<void> {
  await waitForRealtime(page);
  const input = page.getByLabel(composerLabel);
  await input.fill(text);
  await page.getByRole("button", { name: "메시지 보내기" }).click();
  await expect(input).toHaveValue("");
}

export function messageLocator(page: Page, text: string): Locator {
  return page.getByRole("article").filter({ hasText: text });
}

export async function expectMessage(page: Page, text: string): Promise<void> {
  await expect(messageLocator(page, text)).toHaveCount(1);
}

/** The message list of the open room, in display order, exactly once each. */
export async function expectMessages(
  page: Page,
  texts: readonly string[],
): Promise<void> {
  await expect(page.getByRole("article").locator("p")).toHaveText([...texts]);
}

/**
 * Types a message and presses Enter without waiting for a connection: the send queue accepts
 * it at once and delivers it later (B1).
 */
export async function queueMessage(page: Page, text: string): Promise<void> {
  const input = page.getByLabel(composerLabel);
  await input.fill(text);
  await input.press("Enter");
  await expect(input).toHaveValue("");
}

/** Leaves the open room through the back link and waits for the room list. */
export async function backToRoomList(page: Page): Promise<void> {
  await page.getByRole("link", { name: "대화방 목록으로" }).click();
  await expect(page).toHaveURL(/\/rooms$/);
  await expect(page.getByRole("heading", { name: "둘러보기" })).toBeVisible();
}

/** Opens a joined room from its list entry. */
export async function clickOpenRoom(page: Page, name: string): Promise<void> {
  await page
    .locator(".room-row")
    .filter({ has: page.getByText(name, { exact: true }) })
    .getByRole("link")
    .click();
}

export async function openRoomFromList(
  page: Page,
  name: string,
): Promise<void> {
  await clickOpenRoom(page, name);
  await expect(page).toHaveURL(/\/rooms\/[^/]+$/);
  await expect(roomHeading(page, name)).toBeVisible();
}

/** Presses the theme button once and waits for the document to switch to `expected`. */
export async function toggleTheme(
  page: Page,
  expected: "system" | "light" | "dark",
): Promise<void> {
  await page.getByRole("button", { name: /^테마:/ }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", expected);
}

/**
 * Scrolls the message list to the top until older pages have been loaded and `text` is
 * rendered (the list prepends history when it reaches the top).
 */
export async function loadHistoryUntilVisible(
  page: Page,
  text: string,
): Promise<void> {
  const scroller = page.locator('[data-testid="virtuoso-scroller"]');
  await expect
    .poll(
      async () => {
        await scroller.evaluate((element) => {
          element.scrollTop = 0;
        });
        return messageLocator(page, text).count();
      },
      { message: `history never reached "${text}"` },
    )
    .toBe(1);
}
