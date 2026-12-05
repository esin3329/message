import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { databaseFile } from "./env.js";

// The app cannot create a long history quickly (message:send is rate limited), so scenarios that
// page through old messages write the rows straight into the run's temporary SQLite file. Only
// rows that the app itself writes (Message, with the per-room seq that B1 assigns) are created.
//
// Defaults: every row is written by `senderUsername`, one second apart, ending about now. A scenario
// that looks at authors and dates passes `senderOf` (per index) and `createdAtOf` (epoch ms).
export function seedMessages(options: {
  roomId: string;
  senderUsername: string;
  count: number;
  textOf: (index: number) => string;
  senderOf?: (index: number) => string;
  createdAtOf?: (index: number) => number;
}): void {
  const database = new DatabaseSync(databaseFile());
  try {
    const findUser = database.prepare("SELECT id FROM User WHERE username = ?");
    const userId = (username: string): string => {
      const user = findUser.get(username.toLowerCase());
      if (!user || typeof user.id !== "string")
        throw new Error(`unknown user ${username}`);
      return user.id;
    };
    const insert = database.prepare(
      "INSERT INTO Message (id, roomId, senderId, text, seq, createdAt) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const start = Date.now() - options.count * 1000;
    database.exec("BEGIN");
    for (let index = 1; index <= options.count; index += 1)
      insert.run(
        randomUUID(),
        options.roomId,
        userId(options.senderOf?.(index) ?? options.senderUsername),
        options.textOf(index),
        index,
        // Same text format Prisma's SQLite adapter writes (ISO 8601 with a +00:00 offset).
        new Date(options.createdAtOf?.(index) ?? start + index * 1000)
          .toISOString()
          .replace("Z", "+00:00"),
      );
    database
      .prepare("UPDATE Room SET lastSeq = ? WHERE id = ?")
      .run(options.count, options.roomId);
    database.exec("COMMIT");
  } finally {
    database.close();
  }
}

export function countMessages(roomId: string): number {
  const database = new DatabaseSync(databaseFile());
  try {
    const row = database
      .prepare("SELECT COUNT(*) AS total FROM Message WHERE roomId = ?")
      .get(roomId);
    if (!row || typeof row.total !== "number")
      throw new Error("COUNT(*) returned no number");
    return row.total;
  } finally {
    database.close();
  }
}
