import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import app from "./app.js";
import { prisma } from "./lib/db.js";
import {
  deletedSender,
  purgeExpiredSendKeys,
  sendKeyRetentionMs,
} from "./services/room.service.js";
import type { ChatMessage } from "./ws/events.js";
import {
  allowAllSends,
  cleanupTestData,
  connectReady,
  createRoom,
  expectMessage,
  getMessages,
  joinRoom,
  registerUser,
  sendMessage,
  startRealtime,
  type TestRealtime,
  type TestSocket,
  type TestUser,
} from "./testing/harness.js";

const migrationsUrl = new URL("../prisma/migrations/", import.meta.url);
const senderMigration = "20261205090000_message_sender_set_null";

// C5: deleting an account keeps the messages it wrote; they are served as "탈퇴한 사용자".
// There is no account-deletion endpoint yet, so the tests delete the User row directly, which is
// exactly what the future feature will do.
describe("message retention after account deletion (C5)", () => {
  it("migrates a populated database without losing a message, then keeps messages when the sender is deleted", () => {
    const directory = mkdtempSync(join(tmpdir(), "moa-retention-migration-"));
    const db = new DatabaseSync(join(directory, "legacy.db"));
    const apply = (name: string) =>
      db.exec(
        readFileSync(new URL(`${name}/migration.sql`, migrationsUrl), "utf8"),
      );
    try {
      const all = readdirSync(migrationsUrl, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
      const before = all.slice(0, all.indexOf(senderMigration));
      expect(before.length).toBeGreaterThan(0);
      for (const name of before) apply(name);
      db.exec(`
        INSERT INTO "User" ("id", "username", "passwordHash") VALUES
          ('leaver', 'leaver', 'unused'), ('stayer', 'stayer', 'unused');
        INSERT INTO "Room" ("id", "name", "createdById", "lastSeq") VALUES ('room', 'Room', 'stayer', 3);
        INSERT INTO "Message" ("id", "roomId", "senderId", "text", "seq", "createdAt") VALUES
          ('m1', 'room', 'leaver', 'from leaver', 1, '2026-01-01T09:00:00.000Z'),
          ('m2', 'room', 'stayer', 'from stayer', 2, '2026-01-01T09:01:00.000Z'),
          ('m3', 'room', 'leaver', 'leaver again', 3, '2026-01-01T09:02:00.000Z');
      `);
      const before_rows = db
        .prepare('SELECT * FROM "Message" ORDER BY "seq"')
        .all();

      apply(senderMigration);
      db.exec("PRAGMA foreign_keys=ON;");

      expect(
        db.prepare('SELECT * FROM "Message" ORDER BY "seq"').all(),
      ).toEqual(before_rows);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      const columns = db.prepare('PRAGMA table_info("Message")').all() as {
        name: string;
        notnull: number;
      }[];
      expect(
        columns.find((column) => column.name === "senderId")?.notnull,
      ).toBe(0);
      const indexes = db.prepare('PRAGMA index_list("Message")').all() as {
        name: string;
      }[];
      expect(indexes.map((index) => index.name)).toEqual(
        expect.arrayContaining([
          "Message_roomId_seq_key",
          "Message_roomId_createdAt_id_idx",
          "Message_senderId_idx",
        ]),
      );

      db.exec(`DELETE FROM "User" WHERE "id" = 'leaver'`);
      expect(
        db
          .prepare(
            'SELECT "id", "senderId", "text", "seq" FROM "Message" ORDER BY "seq"',
          )
          .all(),
      ).toEqual([
        { id: "m1", senderId: null, text: "from leaver", seq: 1 },
        { id: "m2", senderId: "stayer", text: "from stayer", seq: 2 },
        { id: "m3", senderId: null, text: "leaver again", seq: 3 },
      ]);
      // Room deletion still cascades to its messages.
      db.exec(`DELETE FROM "Room" WHERE "id" = 'room'`);
      expect(db.prepare('SELECT COUNT(*) AS n FROM "Message"').get()).toEqual({
        n: 0,
      });
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  describe("through the API", () => {
    let realtime: TestRealtime;
    let leaver: TestUser;
    let stayer: TestUser;
    let roomId: string;
    let leaverSocket: TestSocket;
    let stayerSocket: TestSocket;
    const sent: ChatMessage[] = [];

    beforeAll(async () => {
      allowAllSends();
      realtime = await startRealtime();
      leaver = await registerUser("leaver");
      stayer = await registerUser("stayer");
      roomId = await createRoom(stayer);
      await joinRoom(leaver, roomId);
      leaverSocket = await connectReady(realtime.url, leaver);
      stayerSocket = await connectReady(realtime.url, stayer);
      for (const [socket, text] of [
        [leaverSocket, "first from leaver"],
        [stayerSocket, "reply from stayer"],
        [leaverSocket, "last from leaver"],
      ] as const)
        sent.push(expectMessage(await sendMessage(socket, { roomId, text })));
      leaverSocket.disconnect();
      await prisma.user.delete({ where: { id: leaver.user.id } });
    });
    afterAll(async () => {
      stayerSocket.disconnect();
      await realtime.close();
      await cleanupTestData();
      await prisma.$disconnect();
    });

    it("keeps every row and serves the deleted author as a placeholder with the same shape", async () => {
      expect(await prisma.message.count({ where: { roomId } })).toBe(3);
      const body = (await (await getMessages(stayer, roomId)).json()) as {
        messages: ChatMessage[];
      };
      expect(
        body.messages
          .toSorted((a, b) => a.seq - b.seq)
          .map(({ seq, text, senderId, sender }) => ({
            seq,
            text,
            senderId,
            sender,
          })),
      ).toEqual([
        {
          seq: sent[0].seq,
          text: "first from leaver",
          senderId: deletedSender.id,
          sender: deletedSender,
        },
        {
          seq: sent[1].seq,
          text: "reply from stayer",
          senderId: stayer.user.id,
          sender: { id: stayer.user.id, username: stayer.user.username },
        },
        {
          seq: sent[2].seq,
          text: "last from leaver",
          senderId: deletedSender.id,
          sender: deletedSender,
        },
      ]);
      expect(deletedSender.username).toBe("탈퇴한 사용자");
    });

    it("serves the same placeholder through the seq window", async () => {
      const slice = (await (
        await getMessages(stayer, roomId, "?afterSeq=0&limit=10")
      ).json()) as { messages: ChatMessage[]; hasMore: boolean };
      expect(slice.messages.map((message) => message.seq)).toEqual(
        sent.map((message) => message.seq),
      );
      expect(slice.messages.map((message) => message.sender.id)).toEqual([
        deletedSender.id,
        stayer.user.id,
        deletedSender.id,
      ]);
    });

    it("keeps the room preview and counts the deleted author's messages as unread", async () => {
      // The stayer's own message is not unread; the two from the deleted author are.
      const page = (await (
        await app.request("/api/rooms?scope=mine", {
          headers: { Authorization: `Bearer ${stayer.accessToken}` },
        })
      ).json()) as {
        rooms: {
          id: string;
          unreadCount: number;
          lastMessage: {
            text: string;
            sender: { id: string; username: string };
          };
        }[];
      };
      const room = page.rooms.find((entry) => entry.id === roomId);
      expect(room?.unreadCount).toBe(2);
      expect(room?.lastMessage).toMatchObject({
        text: "last from leaver",
        sender: deletedSender,
      });
    });

    it("keeps the room usable: new messages continue the sequence", async () => {
      const next = expectMessage(
        await sendMessage(stayerSocket, { roomId, text: "after the leaver" }),
      );
      expect(next.seq).toBe(sent[2].seq + 1);
      expect(next.sender.id).toBe(stayer.user.id);
    });
  });
});

// The send-key purge must not share a transaction with whatever else is running on the adapter's
// connection: a bare delete issued while another request's interactive transaction is open
// executes inside it and is rolled back with it.
describe("send key purge isolation (B1)", () => {
  class Abort extends Error {}
  const owner = `purge-iso-${randomUUID()}`;
  afterAll(async () => {
    await prisma.messageSendKey.deleteMany({ where: { senderId: owner } });
    await prisma.$disconnect();
  });

  it("commits the purge even while another transaction is open and rolls back", async () => {
    const now = Date.now();
    const expired = randomUUID();
    const fresh = randomUUID();
    const inFlight = randomUUID();
    await prisma.messageSendKey.createMany({
      data: [
        {
          senderId: owner,
          clientId: expired,
          messageId: "m-expired",
          createdAt: new Date(now - sendKeyRetentionMs - 60_000),
        },
        { senderId: owner, clientId: fresh, messageId: "m-fresh" },
      ],
    });

    let purge: Promise<number> | undefined;
    await prisma
      .$transaction(async (tx) => {
        await tx.messageSendKey.create({
          data: {
            senderId: owner,
            clientId: inFlight,
            messageId: "m-inflight",
          },
        });
        // Issued while the transaction above is open. A real wait is required: the purge has no
        // observable "started" signal and must be given the chance to run inside the transaction.
        purge = purgeExpiredSendKeys(now);
        await sleep(100);
        throw new Abort();
      })
      .catch((error: unknown) => {
        if (!(error instanceof Abort)) throw error;
      });

    expect(await purge).toBeGreaterThanOrEqual(1);
    const left = await prisma.messageSendKey.findMany({
      where: { senderId: owner },
      select: { clientId: true },
    });
    // The expired key is gone (the purge was not rolled back with the aborted transaction) and
    // the aborted transaction's own insert did not survive.
    expect(left.map((key) => key.clientId)).toEqual([fresh]);
  });
});
