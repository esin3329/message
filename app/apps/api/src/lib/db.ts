import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "../generated/prisma/client.js";
import { env } from "./env.js";

export const databaseUrl = env.DATABASE_URL;

// C7: operating settings for the SQLite connection. The first three are per-connection and
// must be applied to every connection the adapter opens. foreign_keys is spelled out because
// SQLite's own default is OFF and cascades (User -> Session, Room -> Message) depend on it.
// busy_timeout comes first so the journal-mode switch below already waits for a lock held by
// another process instead of failing at once.
const connectionPragmas = [
  "PRAGMA busy_timeout=5000;",
  "PRAGMA synchronous=NORMAL;",
  "PRAGMA foreign_keys=ON;",
].join("\n");

// An in-memory database has no journal file: SQLite keeps journal_mode=memory and answers a
// request for WAL with "memory". Both URL spellings below reach better-sqlite3 as an in-memory
// database (the adapter strips the "file:" prefix before opening).
export function isInMemorySqliteUrl(url: string): boolean {
  const path = url.replace(/^file:/, "");
  return path.startsWith(":memory:") || /[?&]mode=memory(&|$)/.test(path);
}

// PrismaBetterSqlite3 opens its better-sqlite3 connection inside connect() and offers no hook
// for connection setup, so the pragmas run right after each connect() and before the client
// issues its first query. journal_mode=WAL is stored in the database file, but it is switched
// on here for every connection and read back: SQLite answers with the mode actually in effect
// and does not fail when WAL is unavailable (for example on a network file system), so a
// file database that did not end up in WAL is an error rather than a silent downgrade.
class ConfiguredBetterSqlite3 extends PrismaBetterSqlite3 {
  readonly #inMemory: boolean;

  constructor(config: ConstructorParameters<typeof PrismaBetterSqlite3>[0]) {
    super(config);
    this.#inMemory = isInMemorySqliteUrl(config.url);
  }

  override async connect() {
    const connection = await super.connect();
    try {
      await connection.executeScript(connectionPragmas);
      if (!this.#inMemory) {
        const { rows } = await connection.queryRaw({
          sql: "PRAGMA journal_mode=WAL;",
          args: [],
          argTypes: [],
        });
        const mode = String(rows[0]?.[0]);
        if (mode.toLowerCase() !== "wal")
          throw new Error(`SQLite refused journal_mode=WAL: mode is "${mode}"`);
      }
    } catch (error) {
      await connection.dispose();
      throw error;
    }
    return connection;
  }
}

// Typed as the adapter it extends so the module's public surface names no driver internals.
export function createSqliteAdapter(url: string): PrismaBetterSqlite3 {
  return new ConfiguredBetterSqlite3({ url });
}

const adapter = createSqliteAdapter(databaseUrl);
export const prisma = new PrismaClient({
  adapter,
  log:
    process.env.NODE_ENV === "test" ? [{ emit: "event", level: "query" }] : [],
});
