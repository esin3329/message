import { prisma } from "../lib/db.js";
import { Prisma } from "../generated/prisma/client.js";
import { ApiError } from "../lib/errors.js";

export type RoomDetail = {
  id: string;
  name: string;
  createdAt: Date;
  memberCount: number;
  isMember: boolean;
  role: "owner" | "member" | null;
  createdBy: { id: string; username: string } | null;
  lastMessageAt: Date | null;
  unreadCount: number;
  lastReadMessageId: string | null;
  lastReadSeq: number | null;
};
export type RoomListItem = RoomDetail & {
  lastMessage: {
    text: string;
    sender: { id: string; username: string };
    createdAt: Date;
  } | null;
};
export type RoomListQuery = {
  cursor?: string;
  limit: number;
  scope: "mine" | "discover" | "all";
  sort: "active" | "new";
  q?: string;
};
export type RoomPage = { rooms: RoomListItem[]; nextCursor: string | null };
export type CreatedRoom = { id: string; name: string; createdAt: Date };
export type JoinResult = {
  roomId: string;
  userId: string;
  joined: boolean;
  memberCount: number;
};
type ReadMark = Pick<RoomDetail, "lastReadMessageId" | "lastReadSeq">;
type StoredMessageRow = Prisma.MessageGetPayload<{
  include: { sender: { select: { id: true; username: true } } };
}>;
// C5: the API contract keeps `senderId` and `sender` non-null. A message whose author's account
// was deleted (Message.senderId is SET NULL) is served with this placeholder instead. The id can
// never equal a real user id (those are cuids) and the name cannot be registered (usernames are
// ASCII), so clients and sender comparisons need no special case.
export const deletedSender = { id: "deleted-user", username: "탈퇴한 사용자" };
export type RoomMessage = Omit<StoredMessageRow, "senderId" | "sender"> & {
  senderId: string;
  sender: { id: string; username: string };
};
function withSender(row: StoredMessageRow): RoomMessage {
  return row.sender
    ? { ...row, senderId: row.sender.id, sender: row.sender }
    : { ...row, senderId: deletedSender.id, sender: { ...deletedSender } };
}
export type MessagePage = {
  messages: RoomMessage[];
  nextCursor: string | null;
};
// B1: forward/backward window read by per-room sequence. Messages are always ascending by seq.
export type MessageSlice = { messages: RoomMessage[]; hasMore: boolean };
export type SeqQuery = { afterSeq?: number; beforeSeq?: number; limit: number };
export type StoredMessage = { message: RoomMessage; replayed: boolean };
const senderInclude = {
  sender: { select: { id: true, username: true } },
} as const;
// Idempotency keys older than this are purged; a client retries within minutes, never days.
export const sendKeyRetentionMs = 7 * 24 * 60 * 60 * 1000;
const unreadCountCap = 99;
const lastMessagePreviewLength = 80;

const roomSelect = (userId: string) =>
  ({
    id: true,
    name: true,
    createdAt: true,
    memberCount: true,
    createdBy: { select: { id: true, username: true } },
    lastMessageAt: true,
    members: {
      where: { userId },
      select: { role: true, lastReadMessageId: true, lastReadSeq: true },
    },
  }) as const;
type RoomRecord = Prisma.RoomGetPayload<{
  select: ReturnType<typeof roomSelect>;
}>;

function roomNotFound(): ApiError {
  return new ApiError(404, "ROOM_NOT_FOUND", "대화방을 찾을 수 없습니다");
}

function roomDetail(
  { members: [member], ...room }: RoomRecord,
  unreadCount = 0,
): RoomDetail {
  return {
    ...room,
    isMember: Boolean(member),
    role: member ? (member.role === "owner" ? "owner" : "member") : null,
    unreadCount,
    lastReadMessageId: member?.lastReadMessageId ?? null,
    lastReadSeq: member?.lastReadSeq ?? null,
  };
}

type RoomCursor = [RoomListQuery["sort"], string, string];

function encodeRoomCursor(
  sort: RoomListQuery["sort"],
  value: string,
  id: string,
): string {
  return Buffer.from(JSON.stringify([sort, value, id])).toString("base64url");
}

function decodeRoomCursor(
  cursor: string,
  sort: RoomListQuery["sort"],
): RoomCursor {
  try {
    if (cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor))
      throw new Error();
    const decoded: unknown = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    );
    if (!Array.isArray(decoded) || decoded.length !== 3) throw new Error();
    const [cursorSort, value, id] = decoded;
    if (
      cursorSort !== sort ||
      typeof value !== "string" ||
      typeof id !== "string" ||
      !id.length ||
      id.length > 64
    )
      throw new Error();
    const normalized = new Date(value).toISOString();
    if (
      (value !== normalized && value !== normalized.replace(/Z$/, "+00:00")) ||
      encodeRoomCursor(sort, value, id) !== cursor
    )
      throw new Error();
    return [sort, value, id];
  } catch {
    throw new ApiError(400, "INVALID_CURSOR", "목록 커서가 올바르지 않습니다");
  }
}

// One query for a page or a detail. The indexed subquery stops at the badge cap.
async function countUnread(
  db: Prisma.TransactionClient,
  userId: string,
  roomIds: string[],
) {
  const rows = await db.$queryRaw<{ roomId: string; unreadCount: bigint }[]>`
    SELECT rm."roomId", (
      SELECT COUNT(*) FROM (
        SELECT 1 FROM "Message" m
        WHERE m."roomId" = rm."roomId" AND m."seq" > COALESCE(rm."lastReadSeq", 0)
          AND m."senderId" IS NOT rm."userId"
        LIMIT ${unreadCountCap}
      )
    ) AS "unreadCount"
    FROM "RoomMember" rm
    WHERE rm."userId" = ${userId} AND rm."roomId" IN (${Prisma.join(roomIds)})
  `;
  return new Map(
    rows.map(({ roomId, unreadCount }) => [roomId, Number(unreadCount)]),
  );
}

type PreviewRow = {
  roomId: string;
  text: string;
  createdAt: string;
  senderId: string | null;
  username: string | null;
};

async function latestPreviews(db: Prisma.TransactionClient, roomIds: string[]) {
  const rows = await db.$queryRaw<PreviewRow[]>`
    SELECT r."id" AS "roomId", substr(m."text", 1, ${lastMessagePreviewLength}) AS "text",
      strftime('%Y-%m-%dT%H:%M:%fZ', m."createdAt") AS "createdAt", m."senderId", u."username"
    FROM "Room" r
    JOIN "Message" m ON m."id" = (
      SELECT "id" FROM "Message" WHERE "roomId" = r."id" ORDER BY "seq" DESC LIMIT 1
    )
    LEFT JOIN "User" u ON u."id" = m."senderId"
    WHERE r."id" IN (${Prisma.join(roomIds)})
  `;
  return new Map(
    rows.map(({ roomId, text, createdAt, senderId, username }) => [
      roomId,
      {
        text,
        createdAt: new Date(createdAt),
        // C5: a deleted author is shown as the placeholder; the preview itself is kept.
        sender:
          senderId !== null && username !== null
            ? { id: senderId, username }
            : { ...deletedSender },
      },
    ]),
  );
}

export async function listRooms(
  userId: string,
  { cursor, limit, sort, q, scope }: RoomListQuery,
): Promise<RoomPage> {
  const anchor = cursor === undefined ? null : decodeRoomCursor(cursor, sort);
  // Creation and migration fill lastMessageAt, including rooms that have no messages.
  const orderColumn = sort === "new" ? "createdAt" : "lastMessageAt";
  const sortKey =
    sort === "new" ? Prisma.sql`"createdAt"` : Prisma.sql`"lastMessageAt"`;
  const conditions = [Prisma.sql`"deletedAt" IS NULL`];
  const membership = Prisma.sql`EXISTS (
    SELECT 1 FROM "RoomMember" rm WHERE rm."roomId" = "Room"."id" AND rm."userId" = ${userId}
  )`;
  if (scope === "mine") conditions.push(membership);
  if (scope === "discover") conditions.push(Prisma.sql`NOT ${membership}`);
  if (q) {
    const escaped = q.replace(/[\\%_]/g, "\\$&");
    conditions.push(Prisma.sql`"name" LIKE ${`%${escaped}%`} ESCAPE '\\'`);
  }
  if (anchor) {
    const [, value, id] = anchor;
    conditions.push(Prisma.sql`(${sortKey}, "id") < (${value}, ${id})`);
  }

  return prisma.$transaction(async (tx) => {
    const keys = await tx.$queryRaw<{ id: string; key: string }[]>`
      SELECT "id", CAST(${sortKey} AS TEXT) AS "key" FROM "Room"
      WHERE ${Prisma.join(conditions, " AND ")}
      ORDER BY ${sortKey} DESC, "id" DESC
      LIMIT ${limit + 1}
    `;
    const ids = keys.slice(0, limit).map(({ id }) => id);
    if (!ids.length) return { rooms: [], nextCursor: null };
    const rooms = await tx.room.findMany({
      where: { id: { in: ids } },
      orderBy: [{ [orderColumn]: "desc" }, { id: "desc" }],
      select: roomSelect(userId),
    });
    const joinedIds = rooms
      .filter((room) => room.members.length)
      .map(({ id }) => id);
    const previews = joinedIds.length
      ? await latestPreviews(tx, joinedIds)
      : undefined;
    const unread = joinedIds.length
      ? await countUnread(tx, userId, joinedIds)
      : undefined;
    const last = keys[limit - 1];
    return {
      rooms: rooms.map((room) => ({
        ...roomDetail(room, unread?.get(room.id)),
        lastMessage: previews?.get(room.id) ?? null,
      })),
      nextCursor:
        keys.length > limit && last
          ? encodeRoomCursor(sort, last.key, last.id)
          : null,
    };
  });
}

async function getRoomDetailFrom(
  db: Prisma.TransactionClient,
  userId: string,
  roomId: string,
): Promise<RoomDetail> {
  const room = await db.room.findFirst({
    where: { id: roomId, deletedAt: null },
    select: roomSelect(userId),
  });
  if (!room) throw roomNotFound();
  const unread = room.members.length
    ? (await countUnread(db, userId, [roomId])).get(roomId)
    : 0;
  return roomDetail(room, unread);
}

export function getRoomDetail(
  userId: string,
  roomId: string,
): Promise<RoomDetail> {
  return prisma.$transaction((tx) => getRoomDetailFrom(tx, userId, roomId));
}

export async function createRoom(
  userId: string,
  name: string,
): Promise<CreatedRoom> {
  const createdAt = new Date();
  return prisma.room.create({
    data: {
      name,
      createdAt,
      createdById: userId,
      lastMessageAt: createdAt,
      memberCount: 1,
      members: { create: { userId, role: "owner" } },
    },
    select: { id: true, name: true, createdAt: true },
  });
}

export function joinRoom(userId: string, roomId: string): Promise<JoinResult> {
  return prisma.$transaction(async (tx) => {
    const room = await tx.room.findFirst({
      where: { id: roomId, deletedAt: null },
      select: {
        memberCount: true,
        members: { where: { userId }, select: { userId: true } },
      },
    });
    if (!room) throw roomNotFound();
    if (room.members.length)
      return { roomId, userId, joined: false, memberCount: room.memberCount };
    await tx.roomMember.create({
      data: {
        roomId,
        userId,
        role: room.memberCount === 0 ? "owner" : "member",
      },
    });
    const { memberCount } = await tx.room.update({
      where: { id: roomId },
      data: { memberCount: { increment: 1 } },
      select: { memberCount: true },
    });
    return { roomId, userId, joined: true, memberCount };
  });
}

export function leaveRoom(
  userId: string,
  roomId: string,
): Promise<number | null> {
  return prisma.$transaction(async (tx) => {
    const room = await tx.room.findFirst({
      where: { id: roomId, deletedAt: null },
      select: { members: { where: { userId }, select: { role: true } } },
    });
    if (!room) throw roomNotFound();
    const member = room.members[0];
    if (!member) return null;
    await tx.roomMember.delete({
      where: { roomId_userId: { roomId, userId } },
    });
    const { memberCount } = await tx.room.update({
      where: { id: roomId },
      data: { memberCount: { decrement: 1 } },
      select: { memberCount: true },
    });
    if (member.role === "owner" && memberCount > 0) {
      const successor = await tx.roomMember.findFirstOrThrow({
        where: { roomId },
        orderBy: [{ joinedAt: "asc" }, { userId: "asc" }],
        select: { userId: true },
      });
      await tx.roomMember.update({
        where: { roomId_userId: { roomId, userId: successor.userId } },
        data: { role: "owner" },
      });
    }
    return memberCount;
  });
}

async function assertRoomOwner(
  db: Prisma.TransactionClient,
  userId: string,
  roomId: string,
): Promise<void> {
  const room = await db.room.findFirst({
    where: { id: roomId, deletedAt: null },
    select: { members: { where: { userId }, select: { role: true } } },
  });
  if (!room) throw roomNotFound();
  if (room.members[0]?.role !== "owner")
    throw new ApiError(
      403,
      "ROOM_OWNER_ONLY",
      "방 소유자만 관리할 수 있습니다",
    );
}

export function renameRoom(
  userId: string,
  roomId: string,
  name: string,
): Promise<RoomDetail> {
  return prisma.$transaction(async (tx) => {
    await assertRoomOwner(tx, userId, roomId);
    await tx.room.update({ where: { id: roomId }, data: { name } });
    return getRoomDetailFrom(tx, userId, roomId);
  });
}

export function deleteRoom(userId: string, roomId: string): Promise<void> {
  return prisma.$transaction(async (tx) => {
    await assertRoomOwner(tx, userId, roomId);
    await tx.room.update({
      where: { id: roomId },
      data: { deletedAt: new Date() },
    });
  });
}

export function markRoomRead(
  userId: string,
  roomId: string,
  messageId: string,
): Promise<ReadMark> {
  return prisma.$transaction(async (tx) => {
    await assertRoomMember(userId, roomId, tx);
    const message = await tx.message.findFirst({
      where: { id: messageId, roomId },
      select: { seq: true },
    });
    if (!message)
      throw new ApiError(400, "INVALID_INPUT", "읽음 위치가 올바르지 않습니다");
    await tx.roomMember.updateMany({
      where: {
        roomId,
        userId,
        OR: [{ lastReadSeq: null }, { lastReadSeq: { lt: message.seq } }],
      },
      data: {
        lastReadMessageId: messageId,
        lastReadAt: new Date(),
        lastReadSeq: message.seq,
      },
    });
    return tx.roomMember.findUniqueOrThrow({
      where: { roomId_userId: { roomId, userId } },
      select: { lastReadMessageId: true, lastReadSeq: true },
    });
  });
}

async function assertRoomMember(
  userId: string,
  roomId: string,
  db: Prisma.TransactionClient = prisma,
): Promise<void> {
  const room = await db.room.findFirst({
    where: { id: roomId, deletedAt: null },
    select: { members: { where: { userId }, select: { userId: true } } },
  });
  if (!room) throw roomNotFound();
  if (!room.members.length)
    throw new ApiError(
      403,
      "ROOM_FORBIDDEN",
      "대화방 참여자만 메시지를 볼 수 있습니다",
    );
}

export async function listRoomMessages(
  userId: string,
  roomId: string,
  cursor?: string,
): Promise<MessagePage> {
  await assertRoomMember(userId, roomId);
  const anchor = cursor
    ? await prisma.message.findUnique({
        where: { id: cursor },
        select: { id: true, roomId: true, createdAt: true },
      })
    : null;
  if (cursor && (!anchor || anchor.roomId !== roomId))
    throw new ApiError(
      400,
      "INVALID_CURSOR",
      "메시지 커서가 올바르지 않습니다",
    );
  const where = anchor
    ? {
        roomId,
        OR: [
          { createdAt: { lt: anchor.createdAt } },
          { createdAt: anchor.createdAt, id: { lt: anchor.id } },
        ],
      }
    : { roomId };
  const fetched = await prisma.message.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 31,
    include: senderInclude,
  });
  const hasMore = fetched.length > 30;
  const messages = fetched.slice(0, 30).map(withSender);
  return {
    messages,
    nextCursor: hasMore ? (messages.at(-1)?.id ?? null) : null,
  };
}

// B1/B2: afterSeq reads forward (the incremental-sync cursor), beforeSeq reads the newest rows below
// it, and neither reads the newest rows of the room. hasMore says whether more rows exist beyond
// the window in the direction that was read.
export async function listRoomMessagesBySeq(
  userId: string,
  roomId: string,
  { afterSeq, beforeSeq, limit }: SeqQuery,
): Promise<MessageSlice> {
  await assertRoomMember(userId, roomId);
  const forward = afterSeq !== undefined;
  const fetched = await prisma.message.findMany({
    where: {
      roomId,
      ...(forward
        ? { seq: { gt: afterSeq } }
        : beforeSeq !== undefined
          ? { seq: { lt: beforeSeq } }
          : {}),
    },
    orderBy: { seq: forward ? "asc" : "desc" },
    take: limit + 1,
    include: senderInclude,
  });
  const hasMore = fetched.length > limit;
  const window = fetched.slice(0, limit).map(withSender);
  return { messages: forward ? window : window.reverse(), hasMore };
}

// B1: one query for the high-water mark of every room the user belongs to (sync:heads).
export async function listRoomHeads(
  userId: string,
): Promise<{ roomId: string; lastSeq: number }[]> {
  const memberships = await prisma.roomMember.findMany({
    where: { userId, room: { deletedAt: null } },
    select: { room: { select: { id: true, lastSeq: true } } },
  });
  return memberships.map(({ room }) => ({
    roomId: room.id,
    lastSeq: room.lastSeq,
  }));
}

async function findSentMessage(
  db: Prisma.TransactionClient,
  senderId: string,
  clientId: string,
  roomId: string,
): Promise<RoomMessage | null> {
  const key = await db.messageSendKey.findUnique({
    where: { senderId_clientId: { senderId, clientId } },
  });
  if (!key) return null;
  const message = await db.message.findUnique({
    where: { id: key.messageId },
    include: { ...senderInclude, room: { select: { deletedAt: true } } },
  });
  if (message) {
    const { room, ...stored } = message;
    if (stored.roomId === roomId && room.deletedAt) throw roomNotFound();
    return withSender(stored);
  }
  // The message is gone but the key survived; a new send must not be
  // answered with a row that no longer exists.
  await db.messageSendKey.delete({
    where: { senderId_clientId: { senderId, clientId } },
  });
  return null;
}

function isUniqueConflict(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

// Thrown when a clientId that already identifies a stored message is reused for another room or
// another text. The stored row must not be answered for a different request.
export class ClientIdConflictError extends Error {}

// A replay is only a replay of the same request: same room and same (trimmed) text.
function replayOf(
  existing: RoomMessage,
  request: { roomId: string; text: string },
): StoredMessage {
  if (existing.roomId !== request.roomId || existing.text !== request.text)
    throw new ClientIdConflictError();
  return { message: existing, replayed: true };
}

// Saves a message and, in the same transaction, its idempotency key and its per-room sequence.
// A repeated (senderId, clientId) returns the stored row with replayed=true instead of writing,
// or throws ClientIdConflictError when the repeat differs in room or text.
// beforeWrite runs inside the transaction so callers can veto the write (revoked session).
export async function saveMessage(
  input: {
    roomId: string;
    senderId: string;
    text: string;
    clientId?: string;
  },
  beforeWrite: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<StoredMessage> {
  const { roomId, senderId, text, clientId } = input;
  try {
    return await prisma.$transaction(async (tx) => {
      await beforeWrite(tx);
      if (clientId) {
        const existing = await findSentMessage(tx, senderId, clientId, roomId);
        if (existing) return replayOf(existing, input);
      }
      const createdAt = new Date();
      const room = await tx.room
        .update({
          where: { id: roomId, deletedAt: null },
          data: { lastSeq: { increment: 1 }, lastMessageAt: createdAt },
          select: { lastSeq: true },
        })
        .catch((error: unknown) => {
          if (
            error instanceof Prisma.PrismaClientKnownRequestError &&
            error.code === "P2025"
          )
            throw roomNotFound();
          throw error;
        });
      const message = await tx.message.create({
        data: { roomId, senderId, text, seq: room.lastSeq, createdAt },
        include: senderInclude,
      });
      if (clientId)
        await tx.messageSendKey.create({
          data: { senderId, clientId, messageId: message.id },
        });
      return { message: withSender(message), replayed: false };
    });
  } catch (error) {
    // A concurrent send with the same clientId committed first. The transaction rolled back
    // (including its sequence increment), so converge on the winner's row.
    if (!clientId || !isUniqueConflict(error)) throw error;
    // Its own transaction: findSentMessage may delete a dangling key, and a bare write would be
    // rolled back with (or committed by) any transaction another request has open.
    const existing = await prisma.$transaction((tx) =>
      findSentMessage(tx, senderId, clientId, roomId),
    );
    if (!existing) throw error;
    return replayOf(existing, input);
  }
}

// Idempotency keys are pruned in a transaction of their own, never through the bare client. The
// better-sqlite3 adapter runs a query issued outside a transaction on the same connection as any
// open interactive transaction (a message send, a rotation), so a bare deleteMany would be rolled
// back with it, or commit alongside it. $transaction waits for the open one through the adapter's
// mutex, which keeps the purge atomic and independent of in-flight sends (same reasoning as
// purgeExpiredSessions).
export async function purgeExpiredSendKeys(
  now: number = Date.now(),
): Promise<number> {
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.messageSendKey.deleteMany({
      where: { createdAt: { lt: new Date(now - sendKeyRetentionMs) } },
    });
    return count;
  });
}
