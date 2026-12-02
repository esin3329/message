import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

it("backfills a populated P0 database and adds the creator foreign key", () => {
  const directory = mkdtempSync(join(tmpdir(), "moa-rooms-migration-"));
  const db = new DatabaseSync(join(directory, "legacy.db"));
  const apply = (migration: string) => {
    db.exec(
      readFileSync(
        new URL(
          `../prisma/migrations/${migration}/migration.sql`,
          import.meta.url,
        ),
        "utf8",
      ),
    );
  };
  try {
    apply("20261010212657_init");
    apply("20261202040446_p0_stability");
    db.exec(`
      INSERT INTO "User" ("id", "username", "passwordHash") VALUES
        ('first', 'first', 'unused'), ('other', 'other', 'unused');
      INSERT INTO "Room" ("id", "name", "createdAt", "lastSeq") VALUES
        ('active', 'Active', '2026-01-01 08:00:00', 2),
        ('silent', 'Silent', '2026-01-01 10:00:00', 0);
      INSERT INTO "RoomMember" ("roomId", "userId", "joinedAt") VALUES
        ('active', 'other', '2026-01-01 08:01:00'), ('active', 'first', '2026-01-01 08:01:00');
      INSERT INTO "Message" ("id", "roomId", "senderId", "text", "seq", "createdAt") VALUES
        ('m1', 'active', 'other', 'earlier', 1, '2026-01-01T09:00:00.000Z'),
        ('m2', 'active', 'other', 'later', 2, '2026-01-01 11:00:00');
      INSERT INTO "MessageSendKey" ("senderId", "clientId", "messageId") VALUES ('other', 'send', 'm2');
    `);
    apply("20261202081040_p1_rooms_owner_activity_read");
    apply("20261203084000_room_creator_fk");

    expect(
      db
        .prepare(
          'SELECT "id", "createdAt", "createdById", "memberCount", "lastMessageAt", "lastSeq" FROM "Room" ORDER BY "id"',
        )
        .all(),
    ).toEqual([
      {
        id: "active",
        createdAt: "2026-01-01T08:00:00.000+00:00",
        createdById: "first",
        memberCount: 2,
        lastMessageAt: "2026-01-01T11:00:00.000+00:00",
        lastSeq: 2,
      },
      {
        id: "silent",
        createdAt: "2026-01-01T10:00:00.000+00:00",
        createdById: null,
        memberCount: 0,
        lastMessageAt: "2026-01-01T10:00:00.000+00:00",
        lastSeq: 0,
      },
    ]);
    expect(
      db
        .prepare(
          'SELECT "userId", "role", "lastReadSeq" FROM "RoomMember" ORDER BY "userId"',
        )
        .all(),
    ).toEqual([
      { userId: "first", role: "owner", lastReadSeq: null },
      { userId: "other", role: "member", lastReadSeq: null },
    ]);
    expect(
      db.prepare('SELECT "id" FROM "Message" ORDER BY "seq"').all(),
    ).toEqual([{ id: "m1" }, { id: "m2" }]);
    expect(
      db.prepare('SELECT "messageId" FROM "MessageSendKey"').all(),
    ).toEqual([{ messageId: "m2" }]);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    db.exec(`DELETE FROM "User" WHERE "id" = 'first'`);
    expect(
      db
        .prepare(`SELECT "createdById" FROM "Room" WHERE "id" = 'active'`)
        .get(),
    ).toEqual({ createdById: null });
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
