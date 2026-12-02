-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Room" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeq" INTEGER NOT NULL DEFAULT 0,
    "createdById" TEXT,
    "lastMessageAt" DATETIME,
    "memberCount" INTEGER NOT NULL DEFAULT 0,
    "deletedAt" DATETIME
);
INSERT INTO "new_Room" ("createdAt", "id", "lastSeq", "name") SELECT "createdAt", "id", "lastSeq", "name" FROM "Room";
DROP TABLE "Room";
ALTER TABLE "new_Room" RENAME TO "Room";
CREATE INDEX "Room_lastMessageAt_id_idx" ON "Room"("lastMessageAt", "id");
CREATE TABLE "new_RoomMember" (
    "roomId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "joinedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "role" TEXT NOT NULL DEFAULT 'member',
    "lastReadMessageId" TEXT,
    "lastReadAt" DATETIME,
    "lastReadSeq" INTEGER,

    PRIMARY KEY ("roomId", "userId"),
    CONSTRAINT "RoomMember_roomId_fkey" FOREIGN KEY ("roomId") REFERENCES "Room" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "RoomMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_RoomMember" ("joinedAt", "roomId", "userId") SELECT "joinedAt", "roomId", "userId" FROM "RoomMember";
DROP TABLE "RoomMember";
ALTER TABLE "new_RoomMember" RENAME TO "RoomMember";
CREATE INDEX "RoomMember_userId_idx" ON "RoomMember"("userId");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- C2/C3 backfill: the oldest member of each room becomes its owner, member counts and the last
-- message time (activity) are aggregated, and ownership is mirrored into the member roles.
UPDATE "Room" SET "memberCount" = (SELECT COUNT(*) FROM "RoomMember" WHERE "RoomMember"."roomId" = "Room"."id");
UPDATE "Room" SET "createdById" = (SELECT "userId" FROM "RoomMember" WHERE "RoomMember"."roomId" = "Room"."id" ORDER BY "joinedAt", "userId" LIMIT 1);
UPDATE "RoomMember" SET "role" = 'owner' WHERE EXISTS (SELECT 1 FROM "Room" WHERE "Room"."id" = "RoomMember"."roomId" AND "Room"."createdById" = "RoomMember"."userId");
UPDATE "Room" SET "lastMessageAt" = COALESCE((SELECT MAX("createdAt") FROM "Message" WHERE "Message"."roomId" = "Room"."id"), "createdAt");
