import { afterEach, describe, expect, it, vi } from "vitest";
import app from "./app.js";
import {
  argonGate,
  dummyPasswordHash,
  verifyPassword,
} from "./lib/password.js";

// D2: a login for an unknown username must do the same password work as one for a known user,
// so response time cannot tell the two apart. Work is counted at the shared argon2 gate instead
// of timed, which keeps the test deterministic.
const runId = `d2-${Date.now()}`;
const password = "Integration-test-2026!";
const headers = { "Content-Type": "application/json" };

const post = (path: string, body: unknown): Promise<Response> =>
  Promise.resolve(
    app.request(path, { method: "POST", headers, body: JSON.stringify(body) }),
  );

afterEach(() => vi.restoreAllMocks());

describe("D2 login cost for unknown usernames", () => {
  it("runs exactly one derivation for unknown, wrong-password and correct logins", async () => {
    const username = `${runId}-known`;
    expect(
      (await post("/api/auth/register", { username, password })).status,
    ).toBe(201);
    const gate = vi.spyOn(argonGate, "run");

    const unknown = await post("/api/auth/login", {
      username: `${runId}-nobody`,
      password,
    });
    expect(unknown.status).toBe(401);
    expect(gate).toHaveBeenCalledTimes(1);

    const wrong = await post("/api/auth/login", {
      username,
      password: "Wrong-password-2026!",
    });
    expect(wrong.status).toBe(401);
    expect(gate).toHaveBeenCalledTimes(2);

    // The two failures are indistinguishable by body as well.
    expect(await unknown.json()).toEqual(await wrong.json());

    const correct = await post("/api/auth/login", { username, password });
    expect(correct.status).toBe(200);
    expect(gate).toHaveBeenCalledTimes(3);
  });

  it("uses a well-formed fixed hash, so verification really derives and never matches", async () => {
    const gate = vi.spyOn(argonGate, "run");
    expect(await verifyPassword(password, dummyPasswordHash)).toBe(false);
    expect(await verifyPassword("", dummyPasswordHash)).toBe(false);
    expect(gate).toHaveBeenCalledTimes(2);
  });
});
