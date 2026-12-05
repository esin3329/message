import { setTimeout as delay } from "node:timers/promises";
import {
  spawn,
  spawnSync,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { apiPort, apiUrl, webPort, webUrl } from "./env.js";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const apiDirectory = join(workspace, "api");
const webDirectory = join(workspace, "web");

type ManagedProcess = { name: string; child: ChildProcess; log: string[] };

function launch(
  name: string,
  args: string[],
  options: SpawnOptions & { cwd: string },
): ManagedProcess {
  // detached gives POSIX a process group to kill; on Windows the tree is killed with taskkill.
  const child = spawn(process.execPath, args, {
    ...options,
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log: string[] = [];
  const keep = (chunk: Buffer): void => {
    log.push(chunk.toString());
    if (log.length > 200) log.shift();
    // E2E_SERVER_LOG=1 streams the servers' output while debugging a failing scenario.
    if (process.env.E2E_SERVER_LOG) process.stderr.write(`[${name}] ${chunk}`);
  };
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  return { name, child, log };
}

async function stop(processInfo: ManagedProcess): Promise<void> {
  const { child } = processInfo;
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (child.pid === undefined) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  child.once("exit", () => resolve());
  if (process.platform === "win32")
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      windowsHide: true,
    });
  else
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  await promise;
}

function portInUse(port: number): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const socket = createConnection({ port, host: "localhost" });
  socket.once("connect", () => {
    socket.destroy();
    resolve(true);
  });
  socket.once("error", () => resolve(false));
  return promise;
}

async function waitUntilReady(
  processInfo: ManagedProcess,
  url: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { child, name, log } = processInfo;
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error(
        `${name} exited with code ${child.exitCode} before it was ready:\n${log.join("")}`,
      );
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline)
      throw new Error(
        `${name} was not ready at ${url} within ${timeoutMs}ms:\n${log.join("")}`,
      );
    await delay(200);
  }
}

function run(
  name: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const { child, log } = launch(name, args, { cwd, env });
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  child.once("error", reject);
  child.once("exit", (code) =>
    code === 0
      ? resolve()
      : reject(new Error(`${name} failed (${code}):\n${log.join("")}`)),
  );
  return promise;
}

export type Stack = {
  databaseFile: string;
  /**
   * Restarts the API process on the same database. D1's abuse limits (five sign-ups per hour per
   * address, ...) live in the API's memory, so this gives the run a fresh budget: globalSetup
   * spends five sign-ups on the shared accounts, and the sign-up scenarios need their own.
   * Only call it while no session exists (the revocation registry is in memory too).
   */
  resetAbuseLimits: () => Promise<void>;
  stop: () => Promise<void>;
};

// Starts an isolated stack: a temporary SQLite file migrated with the real migrations, the API
// from source, and the production web build behind `vite preview` (same-origin proxy to the API).
export async function startStack(): Promise<Stack> {
  for (const port of [apiPort, webPort])
    if (await portInUse(port))
      throw new Error(
        `Port ${port} is already in use. Stop the process or set E2E_API_PORT / E2E_WEB_PORT; the E2E run never reuses a foreign server.`,
      );

  const directory = join(tmpdir(), `moa-e2e-${randomUUID()}`);
  mkdirSync(directory, { recursive: true });
  const databaseFile = join(directory, "e2e.db");
  const running: ManagedProcess[] = [];
  const stack: Stack = {
    databaseFile,
    resetAbuseLimits: () =>
      Promise.reject(new Error("the API has not been started yet")),
    stop: async () => {
      for (const processInfo of running.reverse()) await stop(processInfo);
      rmSync(directory, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 200,
      });
    },
  };
  try {
    const apiEnvironment = {
      ...process.env,
      NODE_ENV: "test",
      DATABASE_URL: `file:${databaseFile.replaceAll("\\", "/")}`,
      JWT_SECRET: "e2e-jwt-secret-with-at-least-32-bytes!!!!",
      JWT_ISSUER: "message-api",
      JWT_AUDIENCE: "message-web",
      REFRESH_DERIVE_KEY: "e2e-refresh-derive-key-at-least-32-bytes!",
      PORT: String(apiPort),
      CORS_ORIGINS: webUrl,
      COOKIE_SECURE: "true",
      // Enforce, not report-only: a violation is only visible in the E2E run when it is blocked.
      CSP_MODE: "enforce",
    };
    const prismaCli = createRequire(join(apiDirectory, "package.json")).resolve(
      "prisma/build/index.js",
    );
    await run(
      "prisma migrate deploy",
      [prismaCli, "migrate", "deploy"],
      apiDirectory,
      apiEnvironment,
    );

    const viteCli = join(
      dirname(
        createRequire(join(webDirectory, "package.json")).resolve(
          "vite/package.json",
        ),
      ),
      "bin",
      "vite.js",
    );
    const distDirectory = join(directory, "web-dist");
    await run(
      "vite build",
      [viteCli, "build", "--outDir", distDirectory, "--emptyOutDir"],
      webDirectory,
      { ...process.env, CSP_MODE: "enforce" },
    );

    const startApi = async (): Promise<ManagedProcess> => {
      const api = launch("API", ["--import", "tsx/esm", "src/index.ts"], {
        cwd: apiDirectory,
        env: apiEnvironment,
      });
      running[0] = api;
      await waitUntilReady(api, `${apiUrl}/api/health`, 30_000);
      return api;
    };
    await startApi();
    stack.resetAbuseLimits = async () => {
      const current = running[0];
      if (current) await stop(current);
      await startApi();
    };

    const web = launch(
      "web preview",
      [
        viteCli,
        "preview",
        "--host",
        "localhost",
        "--port",
        String(webPort),
        "--strictPort",
        "--outDir",
        distDirectory,
      ],
      {
        cwd: webDirectory,
        env: { ...process.env, API_PROXY_TARGET: apiUrl },
      },
    );
    running.push(web);
    await waitUntilReady(web, webUrl, 30_000);
    return stack;
  } catch (error) {
    await stack.stop();
    throw error;
  }
}
