import {
  expect,
  type Locator,
  type Page,
  type WebSocket,
} from "@playwright/test";
import type { Account } from "./env.js";

// Every helper here encodes one user-visible step. Scenarios compose these, so a UI change (for
// example Enter-to-send instead of the send button) is fixed in one place.

const liveSockets = new WeakMap<Page, Set<WebSocket>>();

/** Must run before the first navigation so the page's WebSocket opens are observed. */
export function trackRealtime(page: Page): void {
  const open = new Set<WebSocket>();
  liveSockets.set(page, open);
  page.on("websocket", (socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
  });
}

/**
 * Waits until the page holds an open Socket.IO WebSocket. The app shows no connection
 * indicator, and a message sent (or expected) before the handshake would be lost or rejected.
 * Resolves again after a reload because closed sockets are dropped from the set.
 */
export async function waitForRealtime(page: Page): Promise<void> {
  const open = liveSockets.get(page);
  if (!open)
    throw new Error("trackRealtime(page) must be called before navigation");
  await expect
    .poll(() => open.size, { message: "Socket.IO WebSocket never opened" })
    .toBeGreaterThan(0);
}

export async function signIn(page: Page, account: Account): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("사용자명").fill(account.username);
  await page.getByLabel("비밀번호", { exact: true }).fill(account.password);
  await page.getByRole("button", { name: "로그인", exact: true }).click();
  await expect(page).toHaveURL(/\/rooms$/);
  await expect(
    page.getByRole("heading", { name: "공개 대화방" }),
  ).toBeVisible();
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

/** Joins a room listed on /rooms ("참여하기") and waits for the chat view. */
export async function joinRoom(page: Page, name: string): Promise<void> {
  await page
    .locator(".room-row")
    .filter({ hasText: name })
    .getByRole("button", { name: "참여하기" })
    .click();
  await expect(page).toHaveURL(/\/rooms\/[^/]+$/);
  await expect(roomHeading(page, name)).toBeVisible();
  await expect(page.getByLabel("메시지 입력")).toBeVisible();
}

/**
 * Sends a message and waits for the server acknowledgement (the composer clears only after the
 * ack). The single place that knows how a message is submitted.
 */
export async function sendMessage(page: Page, text: string): Promise<void> {
  await waitForRealtime(page);
  const input = page.getByLabel("메시지 입력");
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
