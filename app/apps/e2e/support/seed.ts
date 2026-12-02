import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { databaseFile } from "./env.js";

// The app cannot create a long history quickly (message:send is rate limited), so scenarios that
// page through old messages write the rows straight into the run's temporary SQLite file. Only
// rows that the app itself writes (Message, with the per-room seq that B1 assigns) are created.
export function seedMessages(options: {
  roomId: string;
  senderUsername: string;
  count: number;
  textOf: (index: number) => string;
}): void {
  const database = new DatabaseSync(databaseFile());
  try {
    const sender = database
      .prepare("SELECT id FROM User WHERE username = ?")
      .get(options.senderUsername.toLowerCase());
    if (!sender || typeof sender.id !== "string")
      throw new Error(`unknown user ${options.senderUsername}`);
    const insert = database.prepare(
      "INSERT INTO Message (id, roomId, senderId, text, seq, createdAt) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const start = Date.now() - options.count * 1000;
    database.exec("BEGIN");
    for (let index = 1; index <= options.count; index += 1)
      insert.run(
        randomUUID(),
        options.roomId,
        sender.id,
        options.textOf(index),
        index,
        // Same text format Prisma's SQLite adapter writes (ISO 8601 with a +00:00 offset).
        new Date(start + index * 1000).toISOString().replace("Z", "+00:00"),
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
