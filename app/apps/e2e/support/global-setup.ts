import { publishAccounts } from "./env.js";
import { registerAccount } from "./rest.js";
import { startStack } from "./stack.js";

// Playwright runs the function returned here as the global teardown, also after failed tests
// and on Ctrl-C, so the temporary database and the child process trees are always removed.
export default async function globalSetup(): Promise<() => Promise<void>> {
  const stack = await startStack();
  try {
    publishAccounts({
      alice: await registerAccount("e2e-alice"),
      bob: await registerAccount("e2e-bob"),
    });
  } catch (error) {
    await stack.stop();
    throw error;
  }
  return stack.stop;
}
