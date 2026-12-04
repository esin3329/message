import { afterAll, describe, expect, it } from "vitest";
import { createSqliteAdapter, isInMemorySqliteUrl, prisma } from "./lib/db.js";

// C7: the pragmas must be live on the connection the Prisma client actually queries with, not
// merely issued once somewhere. Values are read back through that same client.
const pragma = async (name: string): Promise<string | number> => {
  const rows = await prisma.$queryRawUnsafe<Record<string, unknown>[]>(
    `PRAGMA ${name}`,
  );
  const value = Object.values(rows[0] ?? {})[0];
  if (typeof value === "bigint") return Number(value);
  return value as string | number;
};

async function expectOperatingSettings(): Promise<void> {
  expect(await pragma("journal_mode")).toBe("wal");
  expect(await pragma("busy_timeout")).toBe(5000);
  // 1 = NORMAL
  expect(await pragma("synchronous")).toBe(1);
  expect(await pragma("foreign_keys")).toBe(1);
}

describe("SQLite operating settings (C7)", () => {
  afterAll(() => prisma.$disconnect());

  it("applies WAL, busy_timeout, synchronous=NORMAL and foreign_keys=ON", async () => {
    await expectOperatingSettings();
  });

  it("keeps the settings inside an interactive transaction", async () => {
    const inTransaction = await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRawUnsafe<Record<string, unknown>[]>(
        "PRAGMA busy_timeout",
      );
      return Number(Object.values(rows[0] ?? {})[0]);
    });
    expect(inTransaction).toBe(5000);
  });

  it("applies all four settings again on the connection opened after $disconnect()", async () => {
    await prisma.$disconnect();
    await expectOperatingSettings();
    await prisma.$disconnect();
    await expectOperatingSettings();
  });

  it("enforces foreign keys: a session for an unknown user is rejected", async () => {
    await expect(
      prisma.session.create({
        data: {
          id: `fk-${Date.now()}`,
          familyId: "fk",
          userId: "no-such-user",
          refreshHash: `fk-${Date.now()}`,
          expiresAt: new Date(Date.now() + 1000),
        },
      }),
    ).rejects.toThrow();
  });
});

describe("in-memory SQLite URLs (C7)", () => {
  it.each([
    [":memory:", true],
    ["file::memory:", true],
    ["file::memory:?cache=shared", true],
    ["file:./x.db?mode=memory&cache=shared", true],
    ["file:C:/tmp/moa-memory.db", false],
    ["file:./dev.db", false],
  ])("isInMemorySqliteUrl(%s) is %s", (url, expected) => {
    expect(isInMemorySqliteUrl(url)).toBe(expected);
  });

  it.each([":memory:", "file::memory:"])(
    "connects to %s without insisting on WAL, keeping the other settings",
    async (url) => {
      const connection = await createSqliteAdapter(url).connect();
      try {
        const read = async (name: string): Promise<unknown> => {
          const { rows } = await connection.queryRaw({
            sql: `PRAGMA ${name}`,
            args: [],
            argTypes: [],
          });
          const value = rows[0]?.[0];
          return typeof value === "bigint" ? Number(value) : value;
        };
        expect(await read("journal_mode")).toBe("memory");
        expect(await read("busy_timeout")).toBe(5000);
        expect(await read("synchronous")).toBe(1);
        expect(await read("foreign_keys")).toBe(1);
      } finally {
        await connection.dispose();
      }
    },
  );
});
