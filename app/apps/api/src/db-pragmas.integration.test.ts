import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "./lib/db.js";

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

describe("SQLite operating settings (C7)", () => {
  afterAll(() => prisma.$disconnect());

  it("applies WAL, busy_timeout, synchronous=NORMAL and foreign_keys=ON", async () => {
    expect(await pragma("journal_mode")).toBe("wal");
    expect(await pragma("busy_timeout")).toBe(5000);
    // 1 = NORMAL
    expect(await pragma("synchronous")).toBe(1);
    expect(await pragma("foreign_keys")).toBe(1);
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
