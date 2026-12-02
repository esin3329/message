import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// G1: tests never touch dev.db. Each run gets its own SQLite file under the OS temp directory,
// migrated with the real migrations, and removed afterwards. A run that is killed leaves only
// its own moa-test-* directory behind; the next run uses a fresh uuid and never reuses it.
const apiDirectory = dirname(fileURLToPath(import.meta.url));
let testDirectory: string | undefined;

export function setup(): void {
  testDirectory = join(tmpdir(), `moa-test-${randomUUID()}`);
  mkdirSync(testDirectory, { recursive: true });
  const databaseUrl = `file:${join(testDirectory, "test.db").replaceAll("\\", "/")}`;
  // Must be in place before any test file imports the Prisma client; workers inherit it.
  Object.assign(process.env, {
    NODE_ENV: "test",
    DATABASE_URL: databaseUrl,
    JWT_SECRET: "test-jwt-secret-with-at-least-32-bytes!!",
    JWT_ISSUER: "message-api",
    JWT_AUDIENCE: "message-web",
    REFRESH_DERIVE_KEY: "test-refresh-derive-key-at-least-32-bytes!",
    CORS_ORIGINS: "http://localhost:5173",
    COOKIE_SECURE: "true",
    CSP_MODE: "report-only",
  });
  const prismaCli = createRequire(import.meta.url).resolve(
    "prisma/build/index.js",
  );
  const migrated = spawnSync(
    process.execPath,
    [prismaCli, "migrate", "deploy"],
    {
      cwd: apiDirectory,
      env: process.env,
      encoding: "utf8",
    },
  );
  if (migrated.status !== 0)
    throw new Error(
      `prisma migrate deploy failed for the temporary test database:\n${migrated.stdout}\n${migrated.stderr}`,
    );
}

export function teardown(): void {
  if (testDirectory)
    rmSync(testDirectory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  testDirectory = undefined;
}
