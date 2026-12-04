import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "../generated/prisma/client.js";
import { env } from "./env.js";

export const databaseUrl = env.DATABASE_URL;
const adapter = new PrismaBetterSqlite3({ url: databaseUrl });
export const prisma = new PrismaClient({
  adapter,
  log:
    process.env.NODE_ENV === "test" ? [{ emit: "event", level: "query" }] : [],
});
