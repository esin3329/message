import { expect, newSession, test, type Session } from "../support/fixtures.js";
import {
  composerLabel,
  createRoom,
  expectMessage,
  messageLocator,
  sendMessage,
  sendMessageWithButton,
  signIn,
  waitForRealtime,
} from "../support/pages.js";
import { uniqueName } from "../support/rest.js";

// F1: Enter sends, Shift+Enter breaks the line, Enter that confirms an IME composition does not
// send, and the send button keeps working. One login and one room serve the whole file.
test.describe.configure({ mode: "serial" });

let session: Session;

test.beforeAll(async ({ browser, accounts }) => {
  session = await newSession(browser);
  await signIn(session.page, accounts.erin);
  await createRoom(session.page, uniqueName("e2e-composer"));
  await waitForRealtime(session.page);
});

test.afterAll(async () => {
  await session?.context.close();
});

test("Enter로 전송한다", async () => {
  const text = uniqueName("enter");
  await sendMessage(session.page, text);
  await expectMessage(session.page, text);
});

test("전송 버튼을 눌러도 전송된다", async () => {
  const text = uniqueName("button");
  await sendMessageWithButton(session.page, text);
  await expectMessage(session.page, text);
});

test("Shift+Enter는 줄바꿈이고, 개행이 들어간 메시지가 한 건으로 저장된다", async () => {
  const { page } = session;
  const first = uniqueName("line1");
  const second = uniqueName("line2");
  const input = page.getByLabel(composerLabel);

  await input.click();
  await page.keyboard.type(first);
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type(second);
  // Nothing was sent by the Shift+Enter.
  await expect(input).toHaveValue(`${first}\n${second}`);
  await expect(messageLocator(page, first)).toHaveCount(0);

  await page.keyboard.press("Enter");
  await expect(input).toHaveValue("");
  const bubble = messageLocator(page, first);
  await expect(bubble).toHaveCount(1);
  await expect(bubble.locator("p")).toHaveText(`${first}\n${second}`, {
    useInnerText: true,
  });

  // The stored message keeps the line break after the list is loaded again.
  await page.reload();
  const stored = messageLocator(page, first);
  await expect(stored).toHaveCount(1);
  expect(await stored.locator("p").evaluate((node) => node.textContent)).toBe(
    `${first}\n${second}`,
  );
  await waitForRealtime(page);
});

test("한글 조합 중의 Enter는 전송하지 않고, 조합이 끝난 뒤의 Enter만 전송한다", async () => {
  const { page } = session;
  const text = uniqueName("조합");
  const input = page.getByLabel(composerLabel);
  await input.fill(text);

  // Enter that confirms a composition: keydown carries isComposing while composing...
  await input.dispatchEvent("compositionstart");
  await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await expect(input).toHaveValue(text);
  // ...and Safari sends the confirming keydown after compositionend, with keyCode 229.
  await input.dispatchEvent("compositionend");
  await input.dispatchEvent("keydown", { key: "Enter", keyCode: 229 });
  await expect(input).toHaveValue(text);
  await expect(messageLocator(page, text)).toHaveCount(0);

  // A real Enter after the composition ended sends exactly once.
  await input.press("Enter");
  await expect(input).toHaveValue("");
  await expect(messageLocator(page, text)).toHaveCount(1);
});
