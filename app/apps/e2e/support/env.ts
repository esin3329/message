// Ports differ from the development defaults (3000/5173) so a developer's own servers and
// dev.db are never touched or mistaken for the E2E stack.
export const apiPort = Number(process.env.E2E_API_PORT ?? 3100);
export const webPort = Number(process.env.E2E_WEB_PORT ?? 5273);
export const apiUrl = `http://localhost:${apiPort}`;
export const webUrl = `http://localhost:${webPort}`;

export type Account = { username: string; password: string };

// Sign-ups are limited per IP (D1: 5 per hour) and a username may log in 5 times per minute, so
// the run registers a fixed set once and every spec file owns accounts of its own. The five
// registrations use the whole sign-up budget; globalSetup then restarts the API
// (Stack.resetAbuseLimits), and scenarios that sign up themselves (onboarding.spec.ts through the
// form, conversation.spec.ts through REST) draw on the renewed budget with accounts of their own.
//   alice, bob  messaging.spec.ts (one login each for the file), two-browsers.spec.ts
//   carol       auth-tabs.spec.ts, auth-expiry.spec.ts, realtime-list.spec.ts
//   dave        auth-recovery.spec.ts
//   erin        accessibility.spec.ts, composer.spec.ts, security.spec.ts, realtime-list.spec.ts
// Count the logins an account makes in a run (UI or REST) and keep them at four or fewer, since
// D1 allows five per minute and the whole run can fit into one minute.
export const accountNames = ["alice", "bob", "carol", "dave", "erin"] as const;
export type AccountName = (typeof accountNames)[number];
export type Accounts = Record<AccountName, Account>;

// globalSetup registers the accounts once per run and hands them to the workers through the
// environment, so a worker restart after a failed test never registers (and counts) again.
const accountsVariable = "E2E_ACCOUNTS";
const databaseVariable = "E2E_DATABASE_FILE";

export function publishRun(accounts: Accounts, databaseFile: string): void {
  process.env[accountsVariable] = JSON.stringify(accounts);
  process.env[databaseVariable] = databaseFile;
}

export function databaseFile(): string {
  const file = process.env[databaseVariable];
  if (!file) throw new Error(`${databaseVariable} is missing`);
  return file;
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
  const accounts: Partial<Accounts> = {};
  for (const name of accountNames) {
    const value: unknown =
      typeof parsed === "object" && parsed !== null
        ? Reflect.get(parsed, name)
        : undefined;
    if (!isAccount(value))
      throw new Error(`${accountsVariable} has no account "${name}"`);
    accounts[name] = value;
  }
  return accounts as Accounts;
}
