// Ports differ from the development defaults (3000/5173) so a developer's own servers and
// dev.db are never touched or mistaken for the E2E stack.
export const apiPort = Number(process.env.E2E_API_PORT ?? 3100);
export const webPort = Number(process.env.E2E_WEB_PORT ?? 5273);
export const apiUrl = `http://localhost:${apiPort}`;
export const webUrl = `http://localhost:${webPort}`;

export type Account = { username: string; password: string };
export type Accounts = { alice: Account; bob: Account };

// globalSetup registers the accounts once per run and hands them to the workers through the
// environment, so a worker restart after a failed test never registers (and counts) again.
const accountsVariable = "E2E_ACCOUNTS";

export function publishAccounts(accounts: Accounts): void {
  process.env[accountsVariable] = JSON.stringify(accounts);
}

function isAccount(value: unknown): value is Account {
  return (
    typeof value === "object" &&
    value !== null &&
    "username" in value &&
    typeof value.username === "string" &&
    "password" in value &&
    typeof value.password === "string"
  );
}

export function readAccounts(): Accounts {
  const raw = process.env[accountsVariable];
  if (!raw)
    throw new Error(`${accountsVariable} is missing: globalSetup did not run`);
  const parsed: unknown = JSON.parse(raw);
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "alice" in parsed &&
    isAccount(parsed.alice) &&
    "bob" in parsed &&
    isAccount(parsed.bob)
  )
    return { alice: parsed.alice, bob: parsed.bob };
  throw new Error(`${accountsVariable} is malformed`);
}
