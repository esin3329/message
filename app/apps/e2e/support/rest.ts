import { randomBytes } from "node:crypto";
import {
  request,
  type APIRequestContext,
  type APIResponse,
} from "@playwright/test";
import { webUrl, type Account } from "./env.js";

// REST goes through the web origin like the browser does (the preview proxy forwards /api).
// The Origin header is sent because a browser always sends it on state-changing requests.
const headers = { Origin: webUrl };

export function uniqueName(prefix: string): string {
  return `${prefix}-${randomBytes(4).toString("hex")}`;
}

async function stringField(
  response: APIResponse,
  field: string,
): Promise<string> {
  const body: unknown = await response.json();
  if (typeof body === "object" && body !== null && field in body) {
    const value: unknown = Reflect.get(body, field);
    if (typeof value === "string") return value;
  }
  throw new Error(`response has no string "${field}" field`);
}

/** A username/password that satisfies the sign-up rules and has never been registered. */
export function newAccount(prefix: string): Account {
  return {
    username: uniqueName(prefix),
    password: `E2e-${randomBytes(12).toString("hex")}`,
  };
}

// Sign-ups are budgeted (D1 limits them per IP): globalSetup registers the shared accounts, then
// the API restarts with a fresh budget (Stack.resetAbuseLimits) for the few scenarios that sign
// up themselves, through this function or through the sign-up form.
export async function registerAccount(prefix: string): Promise<Account> {
  const account = newAccount(prefix);
  const context = await request.newContext({
    baseURL: webUrl,
    extraHTTPHeaders: headers,
  });
  try {
    const response = await context.post("/api/auth/register", {
      data: account,
    });
    if (response.status() !== 201)
      throw new Error(
        `register ${account.username} failed: ${response.status()} ${await response.text()}`,
      );
  } finally {
    await context.dispose();
  }
  return account;
}

export type ApiClient = {
  /** Creates a public room and returns its id. */
  createRoom: (name: string) => Promise<string>;
  roomMessages: (roomId: string) => Promise<APIResponse>;
  dispose: () => Promise<void>;
};

// A browserless API session with its own cookie jar (one login = one refresh-token family).
export async function loginApi(account: Account): Promise<ApiClient> {
  const anonymous = await request.newContext({
    baseURL: webUrl,
    extraHTTPHeaders: headers,
  });
  let accessToken: string;
  try {
    const response = await anonymous.post("/api/auth/login", { data: account });
    if (!response.ok())
      throw new Error(
        `login ${account.username} failed: ${response.status()} ${await response.text()}`,
      );
    accessToken = await stringField(response, "accessToken");
  } finally {
    await anonymous.dispose();
  }
  const context: APIRequestContext = await request.newContext({
    baseURL: webUrl,
    extraHTTPHeaders: { ...headers, Authorization: `Bearer ${accessToken}` },
  });
  return {
    async createRoom(name) {
      const response = await context.post("/api/rooms", { data: { name } });
      if (response.status() !== 201)
        throw new Error(
          `create room failed: ${response.status()} ${await response.text()}`,
        );
      return stringField(response, "id");
    },
    roomMessages: (roomId) => context.get(`/api/rooms/${roomId}/messages`),
    dispose: () => context.dispose(),
  };
}
