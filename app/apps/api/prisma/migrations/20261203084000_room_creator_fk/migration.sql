-- Retain the deployed P1 migration. Add the creator relation and normalize legacy sort keys.
PRAGMA foreign_keys=OFF;

CREATE TABLE "new_Room" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeq" INTEGER NOT NULL DEFAULT 0,
    "createdById" TEXT,
    "lastMessageAt" DATETIME,
    "memberCount" INTEGER NOT NULL DEFAULT 0,
    "deletedAt" DATETIME,
    CONSTRAINT "Room_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- SQLite's legacy CURRENT_TIMESTAMP and Prisma's ISO values must compare in the same format.
INSERT INTO "new_Room" ("id", "name", "createdAt", "lastSeq", "createdById", "lastMessageAt", "memberCount", "deletedAt")
SELECT r."id", r."name",
       strftime('%Y-%m-%dT%H:%M:%f+00:00', r."createdAt"),
       r."lastSeq", u."id",
       COALESCE(
           (SELECT MAX(strftime('%Y-%m-%dT%H:%M:%f+00:00', m."createdAt"))
            FROM "Message" m WHERE m."roomId" = r."id"),
           strftime('%Y-%m-%dT%H:%M:%f+00:00', r."createdAt")
       ),
       (SELECT COUNT(*) FROM "RoomMember" rm WHERE rm."roomId" = r."id"), r."deletedAt"
FROM "Room" r
LEFT JOIN "User" u ON u."id" = r."createdById";

DROP TABLE "Room";
ALTER TABLE "new_Room" RENAME TO "Room";
CREATE INDEX "Room_lastMessageAt_id_idx" ON "Room"("lastMessageAt", "id");
CREATE INDEX "Room_createdAt_id_idx" ON "Room"("createdAt", "id");
CREATE INDEX "Room_createdById_idx" ON "Room"("createdById");

PRAGMA foreign_keys=ON;
