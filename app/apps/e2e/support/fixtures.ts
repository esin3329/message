import {
  test as base,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
} from "@playwright/test";
import { readAccounts, type Account, type Accounts } from "./env.js";
import { trackRealtime, type SocketControl } from "./socket.js";
import { loginApi, type ApiClient } from "./rest.js";

export type Session = {
  context: BrowserContext;
  page: Page;
  socket: SocketControl;
};

type Fixtures = {
  /** Opens an isolated browser context (own cookies/storage) with one tracked page. */
  openSession: () => Promise<Session>;
  /** Logs an account in over REST (browserless); the session is disposed after the test. */
  openApi: (account: Account) => Promise<ApiClient>;
};
type WorkerFixtures = { accounts: Accounts };

export async function newSession(
  browser: Browser,
  options?: BrowserContextOptions,
): Promise<Session> {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  const socket = await trackRealtime(page);
  return { context, page, socket };
}

export const test = base.extend<Fixtures, WorkerFixtures>({
  accounts: [
    // eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured first argument
    async ({}, provide) => {
      await provide(readAccounts());
    },
    { scope: "worker" },
  ],
  openSession: async ({ browser }, provide) => {
    const sessions: Session[] = [];
    await provide(async () => {
      const session = await newSession(browser);
      sessions.push(session);
      return session;
    });
    await Promise.all(sessions.map((session) => session.context.close()));
  },
  // eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured first argument
  openApi: async ({}, provide) => {
    const clients: ApiClient[] = [];
    await provide(async (account) => {
      const client = await loginApi(account);
      clients.push(client);
      return client;
    });
    await Promise.all(clients.map((client) => client.dispose()));
  },
});

export { expect } from "@playwright/test";
