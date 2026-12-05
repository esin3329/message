import { setTimeout as delay } from "node:timers/promises";
import type { Locator, Page } from "@playwright/test";
import { expect, newSession, test, type Session } from "../support/fixtures.js";
import { expectNoAxeViolations } from "../support/axe.js";
import {
  composerLabel,
  createRoom,
  roomIdOf,
  signIn,
  toggleTheme,
} from "../support/pages.js";
import { registerAccount, uniqueName } from "../support/rest.js";
import type { Account } from "../support/env.js";
import { seedMessages } from "../support/seed.js";

// F4 (who wrote a message, which day, which messages continue a run) and B2 (older history joins
// the list without losing messages, focus or the reader's place), in the real Chromium.
//
// The reader is a newly registered account of its own (one sign-up from the budget that
// globalSetup renews); the authors are seeded straight into the temporary database, so the
// scenarios see other people's messages without more logins (D1: five per minute per account).
test.describe.configure({ mode: "serial" });

const timezoneId = "Asia/Seoul";
let reader: Session;
let account: Account;

test.beforeAll(async ({ browser }) => {
  account = await registerAccount("e2e-reader");
  // A fixed zone and locale: the date dividers follow the reader's local calendar day.
  reader = await newSession(browser, {
    locale: "ko-KR",
    timezoneId,
    viewport: { width: 1280, height: 800 },
  });
  await signIn(reader.page, account);
});

test.afterAll(async () => {
  await reader?.context.close();
});

async function openNewRoom(prefix: string): Promise<string> {
  const { page } = reader;
  await page.goto("/rooms");
  await createRoom(page, uniqueName(prefix));
  return roomIdOf(page);
}

// ---------------------------------------------------------------------------------------------
// F4: one message
// ---------------------------------------------------------------------------------------------

type Entry =
  | { kind: "divider"; label: string; datetime: string }
  | {
      kind: "message";
      text: string;
      own: boolean;
      continued: boolean;
      author: string | null; // the name drawn above the bubble
      spokenAuthor: string | null; // the name a screen reader gets
      avatar: string | null; // the letter in the avatar, null when none is drawn
      time: string;
      datetime: string;
      title: string | null;
    };

// The list in display order, read from the DOM: dividers and messages exactly as drawn.
function readEntries(page: Page): Promise<Entry[]> {
  return page.evaluate(() => {
    const text = (node: Element | null): string =>
      node?.textContent?.trim() ?? "";
    return Array.from(document.querySelectorAll("article, p.date-divider")).map(
      (node): Entry => {
        if (node.tagName === "P") {
          const time = node.querySelector("time");
          return {
            kind: "divider",
            label: text(time),
            datetime: time?.getAttribute("datetime") ?? "",
          };
        }
        const author = node.querySelector(".message-author");
        const hidden = node.querySelector(".message-body > .sr-only");
        const time = node.querySelector("time");
        return {
          kind: "message",
          text: text(node.querySelector("p")),
          own: node.classList.contains("message-own"),
          continued: node.classList.contains("message-continued"),
          author: author ? text(author) : null,
          spokenAuthor: author ? text(author) : hidden ? text(hidden) : null,
          avatar: node.querySelector(".message-avatar")
            ? text(node.querySelector(".message-avatar"))
            : null,
          time: text(time),
          datetime: time?.getAttribute("datetime") ?? "",
          title: time?.getAttribute("title") ?? null,
        };
      },
    );
  });
}

// A wall-clock time in the reader's zone (Asia/Seoul, UTC+9, no daylight saving).
const seoul = (day: number, hour: number, minute: number): number =>
  Date.UTC(2026, 10, day, hour - 9, minute);

test("개별 메시지는 작성자와 날짜를 보여 주고, 같은 사람이 5분 안에 이어 쓴 메시지는 이름·아바타 없이 묶인다", async ({
  accounts,
}) => {
  const { page } = reader;
  const alice = accounts.alice.username;
  const bob = accounts.bob.username;
  const plan = [
    { by: alice, at: seoul(24, 23, 58) },
    { by: alice, at: seoul(24, 23, 59) }, // continues (1 minute)
    { by: alice, at: seoul(25, 0, 1) }, // the next local day: not a continuation
    { by: bob, at: seoul(25, 0, 2) }, // another sender
    { by: bob, at: seoul(25, 0, 3) }, // continues
    { by: bob, at: seoul(25, 0, 9) }, // six minutes later: names itself again
    { by: account.username, at: seoul(25, 0, 10) }, // the reader's own: no name, no avatar
    { by: account.username, at: seoul(25, 0, 11) },
  ];
  await openNewRoom("e2e-msgs");
  seedMessages({
    roomId: roomIdOf(page),
    senderUsername: account.username,
    count: plan.length,
    textOf: (index) => `m${index}`,
    senderOf: (index) => plan[index - 1]!.by,
    createdAtOf: (index) => plan[index - 1]!.at,
  });
  await page.reload();
  await expect(page.getByRole("article")).toHaveCount(plan.length);

  const message = (
    index: number,
    fields: Partial<Extract<Entry, { kind: "message" }>>,
  ): Entry => {
    const { by, at } = plan[index - 1]!;
    const own = by === account.username;
    return {
      kind: "message",
      text: `m${index}`,
      own,
      continued: false,
      author: own ? null : by,
      spokenAuthor: own ? null : by,
      avatar: own ? null : by.slice(0, 1).toUpperCase(),
      time: expect.stringMatching(/^(오전|오후) \d{2}:\d{2}$/) as never,
      datetime: new Date(at).toISOString(),
      title: expect.stringContaining("2026년 11월") as never,
      ...fields,
    };
  };
  // The date divider is drawn below the last message of the earlier day (the seam row keeps its
  // height when older pages arrive), and the first message of the history has its own on top.
  const entries = await readEntries(page);
  expect(
    entries.map((entry) =>
      entry.kind === "divider"
        ? entry.label
        : `${entry.text}${entry.continued ? " (continued)" : ""}`,
    ),
  ).toEqual([
    "2026년 11월 24일 (화)",
    "m1",
    "m2 (continued)",
    "2026년 11월 25일 (수)",
    "m3",
    "m4",
    "m5 (continued)",
    "m6",
    "m7",
    "m8 (continued)",
  ]);
  const messages = entries.filter((entry) => entry.kind === "message");
  expect(messages).toEqual([
    message(1, {}),
    // A continued bubble draws no name or avatar, but a screen reader still hears who wrote it.
    message(2, { continued: true, author: null, avatar: null }),
    message(3, {}),
    message(4, {}),
    message(5, { continued: true, author: null, avatar: null }),
    message(6, {}),
    message(7, {}),
    message(8, { continued: true }),
  ]);
  // The clock time carries the full date and time as a tooltip and as machine-readable value.
  expect(messages[2]).toMatchObject({
    time: "오전 12:01",
    title: "2026년 11월 25일 수요일 오전 12:01:00",
  });
  expect(messages[0]).toMatchObject({
    time: "오후 11:58",
    title: "2026년 11월 24일 화요일 오후 11:58:00",
  });
  expect(entries.filter((entry) => entry.kind === "divider")).toEqual([
    {
      kind: "divider",
      label: "2026년 11월 24일 (화)",
      datetime: messages[0]!.datetime,
    },
    {
      kind: "divider",
      label: "2026년 11월 25일 (수)",
      datetime: messages[2]!.datetime,
    },
  ]);

  // The reader of the page: article by article, a continued message still names its author.
  await expect(page.getByRole("article").nth(1)).toContainText(alice);

  await expectNoAxeViolations(
    page,
    "room with dividers and runs (system theme)",
  );
  await toggleTheme(page, "light");
  await expectNoAxeViolations(
    page,
    "room with dividers and runs (light theme)",
  );
  await toggleTheme(page, "dark");
  await expectNoAxeViolations(page, "room with dividers and runs (dark theme)");
});

// ---------------------------------------------------------------------------------------------
// B2: loading older history
// ---------------------------------------------------------------------------------------------

const total = 100;
const seedText = (index: number): string =>
  `seed-${String(index).padStart(3, "0")}`;

type Seam = {
  /** Oldest loaded message when the older page was requested. */
  anchor: string;
  /** Top of that message in the list viewport, before and after the page arrived (px). */
  before: number;
  after: number;
  shift: number;
  /** Largest distance from `before` at any frame while the page arrived. */
  maxDeviation: number;
  /** Frames in which the anchor message was not rendered. */
  missingFrames: number;
};

function scroller(page: Page): Locator {
  return page.locator('[data-testid="virtuoso-scroller"]');
}

// Scrolls to the top with the mouse wheel (what a reader does), then watches the oldest loaded
// message, frame by frame, until the next older page has joined the list. Older pages are held
// back for a moment so that the position before the page arrives is measured at rest.
async function loadOlderPageAndMeasure(
  page: Page,
  oldest: number,
): Promise<Seam> {
  const anchor = seedText(oldest);
  const box = await scroller(page).boundingBox();
  if (!box) throw new Error("the message list has no box");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await expect
    .poll(
      async () => {
        await page.mouse.wheel(0, -4000);
        return scroller(page).evaluate((element) => element.scrollTop);
      },
      { message: "the list never reached its top" },
    )
    .toBe(0);
  await expect(
    page.getByRole("article").filter({ hasText: anchor }),
  ).toHaveCount(1);

  await page.evaluate((text) => {
    const list = document.querySelector('[data-testid="virtuoso-scroller"]');
    if (!list) throw new Error("no scroller");
    const frames: (number | null)[] = [];
    const state = { running: true, frames };
    const tick = (): void => {
      const row = Array.from(document.querySelectorAll("article")).find(
        (node) => node.textContent?.includes(text),
      );
      frames.push(
        row
          ? row.getBoundingClientRect().top - list.getBoundingClientRect().top
          : null,
      );
      if (state.running) requestAnimationFrame(tick);
    };
    Object.assign(window, { __anchorTrace: state });
    tick();
  }, anchor);

  const next = seedText(oldest - 1);
  await expect(page.getByRole("article").filter({ hasText: next })).toHaveCount(
    1,
  );
  // Let the layout settle: 30 frames (about half a second) after the page was drawn.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        let remaining = 30;
        const wait = (): void => {
          remaining -= 1;
          if (remaining > 0) requestAnimationFrame(wait);
          else resolve();
        };
        requestAnimationFrame(wait);
      }),
  );
  const frames = await page.evaluate(() => {
    const state = Reflect.get(window, "__anchorTrace") as {
      running: boolean;
      frames: (number | null)[];
    };
    state.running = false;
    return state.frames;
  });
  const placed = frames.filter((top): top is number => top !== null);
  const before = placed[0]!;
  const after = placed.at(-1)!;
  return {
    anchor,
    before,
    after,
    shift: after - before,
    maxDeviation: Math.max(...placed.map((top) => Math.abs(top - before))),
    missingFrames: frames.length - placed.length,
  };
}

// Reads the whole list from the top down: every message the reader could scroll past, per step.
async function readWholeList(page: Page): Promise<string[][]> {
  return scroller(page).evaluate(async (element) => {
    const steps: string[][] = [];
    const frame = (): Promise<void> =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    element.scrollTop = 0;
    await frame();
    for (let guard = 0; guard < 400; guard += 1) {
      steps.push(
        Array.from(document.querySelectorAll("article p")).map(
          (node) => node.textContent ?? "",
        ),
      );
      if (element.scrollTop + element.clientHeight >= element.scrollHeight - 1)
        break;
      element.scrollTop += element.clientHeight * 0.6;
      await frame();
    }
    return steps;
  });
}

type Scenario = { name: string; senderOf: (index: number) => string };

async function loadAllHistory(
  scenario: Scenario,
  prefix: string,
  accounts: { alice: Account; bob: Account },
): Promise<Seam[]> {
  const { page } = reader;
  await openNewRoom(prefix);
  seedMessages({
    roomId: roomIdOf(page),
    senderUsername: accounts.alice.username,
    count: total,
    textOf: seedText,
    senderOf: scenario.senderOf,
  });
  // Older pages (cursor requests) are answered late so that the position before they arrive can
  // be measured at rest. The newest page (no cursor) is not delayed.
  await page.route(
    /\/api\/rooms\/[^/]+\/messages\?.*cursor=/,
    async (route) => {
      await delay(700);
      await route.continue();
    },
  );
  await page.reload();
  await expect(page.getByRole("article").last()).toContainText(seedText(total));
  // The keyboard stays in the message box while history loads and the draft is not touched.
  const composer = page.getByLabel(composerLabel);
  await composer.fill("보내지 않은 초안");
  await composer.focus();

  const seams: Seam[] = [];
  let oldest = total - 29;
  while (oldest > 1) {
    seams.push(await loadOlderPageAndMeasure(page, oldest));
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue("보내지 않은 초안");
    // A page holds 30 messages; the next round scrolls to the top and finds the new oldest one.
    oldest = Math.max(1, oldest - 30);
  }
  await page.unroute(/\/api\/rooms\/[^/]+\/messages\?.*cursor=/);
  return seams;
}

// A jump of more than this is a regression: a message row is about 60-70 px tall, so this is
// less than one row. The single shift of about 23 px that is known to occur where a run of one
// author crosses a page boundary (the name line of the seam row appears) stays below it; it is
// reported, not pinned to 0.
const bigJumpPx = 48;

function report(name: string, seams: Seam[]): void {
  const lines = seams.map(
    (seam) =>
      `${seam.anchor}: before ${seam.before.toFixed(1)}px, after ${seam.after.toFixed(1)}px, ` +
      `shift ${seam.shift.toFixed(1)}px, max deviation ${seam.maxDeviation.toFixed(1)}px, ` +
      `frames without the row ${seam.missingFrames}`,
  );
  test.info().annotations.push({
    type: `scroll-anchor ${name}`,
    description: lines.join(" | "),
  });
  console.log(`[scroll-anchor] ${name}\n  ${lines.join("\n  ")}`);
}

function expectHistoryIntact(seams: Seam[], lists: string[][]): void {
  const everything = Array.from({ length: total }, (_, index) =>
    seedText(index + 1),
  );
  // No message lost, none drawn twice, order kept: every step lists ascending, distinct messages,
  // and together the steps cover the whole history.
  const seen = new Set<string>();
  for (const step of lists) {
    expect(new Set(step).size, "a message is drawn twice").toBe(step.length);
    expect(step, "messages out of order").toEqual([...step].sort());
    for (const text of step) seen.add(text);
  }
  expect([...seen].sort()).toEqual(everything);
  for (const seam of seams) {
    expect(
      seam.missingFrames,
      `${seam.anchor} left the list while the older page arrived`,
    ).toBe(0);
    expect(
      Math.abs(seam.shift),
      `${seam.anchor} jumped by ${seam.shift}px`,
    ).toBeLessThanOrEqual(bigJumpPx);
    expect(
      seam.maxDeviation,
      `${seam.anchor} moved by up to ${seam.maxDeviation}px while the older page arrived`,
    ).toBeLessThanOrEqual(bigJumpPx);
  }
}

test("한 사람의 연속 메시지가 페이지 경계를 가로질러도 과거 이력이 빠짐없이 붙고, 포커스와 입력 중인 글이 유지되며 읽던 위치가 크게 튀지 않는다", async ({
  accounts,
}) => {
  test.setTimeout(90_000);
  const seams = await loadAllHistory(
    {
      name: "one run across the seams",
      senderOf: () => accounts.alice.username,
    },
    "e2e-run",
    accounts,
  );
  report("one author across the page boundaries", seams);
  const lists = await readWholeList(reader.page);
  expectHistoryIntact(seams, lists);
  await expect(reader.page.getByLabel(composerLabel)).toHaveValue(
    "보내지 않은 초안",
  );
});

test("작성자가 바뀌는 지점이 페이지 경계와 겹치면 위치가 그대로이고, 이력은 빠짐없이 붙는다", async ({
  accounts,
}) => {
  test.setTimeout(90_000);
  // Ten messages each: the page boundaries (after 70, 40 and 10 of 100) fall between two authors.
  const seams = await loadAllHistory(
    {
      name: "authors change at the seams",
      senderOf: (index) =>
        Math.floor((index - 1) / 10) % 2 === 0
          ? accounts.alice.username
          : accounts.bob.username,
    },
    "e2e-alt",
    accounts,
  );
  report("authors change at the page boundaries", seams);
  const lists = await readWholeList(reader.page);
  expectHistoryIntact(seams, lists);
});

test("키보드로 목록을 맨 위까지 올려 과거 이력을 불러와도 포커스는 목록에 남고, 이력은 끝까지 이어진다", async ({
  accounts,
}) => {
  test.setTimeout(90_000);
  const { page } = reader;
  await openNewRoom("e2e-keys");
  seedMessages({
    roomId: roomIdOf(page),
    senderUsername: accounts.bob.username,
    count: total,
    textOf: seedText,
  });
  await page.reload();
  await expect(page.getByRole("article").last()).toContainText(seedText(total));

  // The list is a keyboard stop of its own: Tab reaches it, and Home/PageUp scroll it.
  const list = scroller(page);
  await expect(list).toHaveAttribute("tabindex", "0");
  await list.focus();
  await expect(list).toBeFocused();
  await expect
    .poll(
      async () => {
        await page.keyboard.press("Home");
        return page
          .getByRole("article")
          .filter({ hasText: seedText(1) })
          .count();
      },
      {
        message: "keyboard scrolling never reached the oldest message",
        // Home scrolls smoothly and each older page is fetched in between.
        intervals: [300],
        timeout: 45_000,
      },
    )
    .toBe(1);
  await expect(list).toBeFocused();
  // The oldest message is the first one drawn and nothing before it is missing.
  await expect(page.getByRole("article").first()).toContainText(seedText(1));
  await expect(page.getByRole("article").first()).toContainText(
    accounts.bob.username,
  );
  const lists = await readWholeList(page);
  const seen = new Set(lists.flat());
  expect(seen.size).toBe(total);
});
