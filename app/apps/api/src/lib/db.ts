import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "../generated/prisma/client.js";
import { env } from "./env.js";

export const databaseUrl = env.DATABASE_URL;

// C7: operating settings for the SQLite connection. journal_mode=WAL lets readers run while a
// writer commits and is stored in the database file; the other three are per-connection and
// must be applied to every connection the adapter opens. foreign_keys is spelled out because
// SQLite's own default is OFF and cascades (User -> Session, Room -> Message) depend on it.
export const sqlitePragmas = [
  "PRAGMA journal_mode=WAL;",
  "PRAGMA busy_timeout=5000;",
  "PRAGMA synchronous=NORMAL;",
  "PRAGMA foreign_keys=ON;",
].join("\n");

// PrismaBetterSqlite3 opens its better-sqlite3 connection inside connect() and offers no hook
// for connection setup, so the pragmas run right after each connect() and before the client
// issues its first query.
class ConfiguredBetterSqlite3 extends PrismaBetterSqlite3 {
  override async connect() {
    const connection = await super.connect();
    await connection.executeScript(sqlitePragmas);
    return connection;
  }
}

const adapter = new ConfiguredBetterSqlite3({ url: databaseUrl });
export const prisma = new PrismaClient({
  adapter,
  log:
    process.env.NODE_ENV === "test" ? [{ emit: "event", level: "query" }] : [],
});
