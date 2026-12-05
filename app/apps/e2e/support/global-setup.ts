import { accountNames, publishRun, type Accounts } from "./env.js";
import { registerAccount } from "./rest.js";
import { startStack } from "./stack.js";

// Playwright runs the function returned here as the global teardown, also after failed tests
// and on Ctrl-C, so the temporary database and the child process trees are always removed.
export default async function globalSetup(): Promise<() => Promise<void>> {
  const stack = await startStack();
  try {
    // Sequential on purpose: five sign-ups is exactly the D1 limit per IP and hour.
    const accounts: Partial<Accounts> = {};
    for (const name of accountNames)
      accounts[name] = await registerAccount(`e2e-${name}`);
    // The five shared accounts used the whole sign-up budget (D1); the sign-up scenarios get a
    // fresh one. No session exists yet, so nothing is lost with the API's in-memory state.
    await stack.resetAbuseLimits();
    publishRun(accounts as Accounts, stack.databaseFile);
  } catch (error) {
    await stack.stop();
    throw error;
  }
  return stack.stop;
}
