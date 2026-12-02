import "dotenv/config";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { defineConfig, env } from "prisma/config";

// Same rule as src/lib/env.ts: DATABASE_URL is required and must be a file: URL, so the CLI can
// target a temporary test database. Only a development run pointing elsewhere gets a warning.
const apiDirectory = dirname(fileURLToPath(import.meta.url));
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL must be configured");
if (!databaseUrl.startsWith("file:"))
  throw new Error("DATABASE_URL must use the file: scheme");
const defaultUrl = `file:${resolve(apiDirectory, "dev.db").replaceAll("\\", "/")}`;
if (
  process.env.NODE_ENV !== "production" &&
  process.env.NODE_ENV !== "test" &&
  databaseUrl !== defaultUrl
)
  console.warn(`DATABASE_URL differs from the default ${defaultUrl}`);

export default defineConfig({
  schema: resolve(apiDirectory, "prisma/schema.prisma"),
  migrations: {
    path: resolve(apiDirectory, "prisma/migrations"),
    seed: "tsx prisma/seed.ts",
  },
  datasource: { url: env("DATABASE_URL") },
});
