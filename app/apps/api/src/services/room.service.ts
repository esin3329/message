import { prisma } from "../lib/db.js";
import { Prisma } from "../generated/prisma/client.js";
import { ApiError } from "../lib/errors.js";

export type RoomRole = "owner" | "member";
export type RoomListItem = {
  id: string;
  name: string;
  createdAt: Date;
  // C2: denormalized member count; no per-room aggregate query.
  memberCount: number;
  isMember: boolean;
  // C3: the caller's role in the room, null when not a member. Inlined (not the RoomRole
  // alias) so the route's emitted client types stay structural and portable.
  role: "owner" | "member" | null;
  lastMessageAt: Date | null;
  // C4: only for the caller's own rooms (mine): messages that arrived after lastRead, capped.
  unreadCount: number | null;
  // C4: preview of the newest message (first 80 characters).
  lastMessage: {
    text: string;
    sender: string;
    createdAt: Date;
  } | null;
};
export type RoomListQuery = {
  cursor?: string;
  limit: number;
  sort: "active" | "new";
  q?: string;
  mine?: boolean;
};
export type RoomPage = { rooms: RoomListItem[]; nextCursor: string | null };
export type RoomDetail = {
  id: string;
  name: string;
  createdAt: Date;
  memberCount: number;
  isMember: boolean;
  // Inlined union like RoomListItem.role, so the emitted client types stay structural.
  role: "owner" | "member" | null;
  // C4: the caller's read position, for the unread divider and the first scroll target.
  lastRead: { messageId: string; seq: number } | null;
};
export type CreatedRoom = { id: string; name: string; createdAt: Date };
export type JoinResult = {
  roomId: string;
  userId: string;
  // True when this call actually added the caller; false for an idempotent re-join, so the
  // route emits member:joined only once (C3).
  joined: boolean;
  // The denormalized count after the join, for the member:joined notice.
  memberCount: number;
};
export type LeaveResult = {
  roomId: string;
  userId: string;
  memberCount: number;
};
export type RenamedRoom = { id: string; name: string };
export type ReadMark = { lastReadMessageId: string | null };
export type RoomMessage = Prisma.MessageGetPayload<{
  include: { sender: { select: { id: true; username: true } } };
}>;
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
// C4: the unread badge stops counting here.
export const unreadCountCap = 99;
// C4: preview length of the newest message.
export const lastMessagePreviewLength = 80;

// C2: keyset cursor over (sort column, id). Opaque to the client, plain to read in logs.
type RoomCursor = { value: string; id: string };
function encodeCursor(cursor: RoomCursor): string {
  return `${cursor.value}|${cursor.id}`;
}
function decodeCursor(cursor: string): RoomCursor {
  const separator = cursor.lastIndexOf("|");
  if (separator <= 0) throw invalidCursor();
  return { value: cursor.slice(0, separator), id: cursor.slice(separator + 1) };
}
function invalidCursor(): ApiError {
  return new ApiError(400, "INVALID_CURSOR", "목록 커서가 올바르지 않습니다");
}
function parseCursorValue(anchor: { value: string }): Date {
  const value = new Date(anchor.value);
  if (Number.isNaN(value.getTime())) throw invalidCursor();
  return value;
}

export async function listRooms(
  userId: string,
  { cursor, limit, sort, q, mine }: RoomListQuery,
): Promise<RoomPage> {
  const anchor = cursor ? decodeCursor(cursor) : null;
  const anchorValue = anchor ? parseCursorValue(anchor) : null;
  // "active" orders by the denormalized last message time (creation counts as the first
  // activity, so the column is always set by createRoom); "new" by creation.
  const orderColumn = sort === "new" ? "createdAt" : "lastMessageAt";
  const where: Prisma.RoomWhereInput = {
    deletedAt: null,
    ...(q ? { name: { contains: q } } : {}),
    ...(mine ? { members: { some: { userId } } } : {}),
    ...(anchor && anchorValue
      ? {
          OR: [
            { [orderColumn]: { lt: anchorValue } },
            { [orderColumn]: anchorValue, id: { lt: anchor.id } },
          ],
        }
      : {}),
  };
  const fetched = await prisma.room.findMany({
    where,
    orderBy: [{ [orderColumn]: "desc" }, { id: "desc" }],
    take: limit + 1,
    select: {
      id: true,
      name: true,
      createdAt: true,
      lastMessageAt: true,
      lastSeq: true,
      memberCount: true,
      members: { where: { userId }, select: { role: true, lastReadSeq: true } },
    },
  });
  const hasMore = fetched.length > limit;
  const page = fetched.slice(0, limit);
  // C4: the newest message of each room on the page, in one query — the newest row always has
  // seq == Room.lastSeq because per-room sequences are gap-free and rows are never deleted.
  const latestMessages =
    mine && page.length
      ? await prisma.message.findMany({
          where: {
            OR: page
              .filter((room) => room.lastSeq > 0)
              .map((room) => ({ roomId: room.id, seq: room.lastSeq })),
          },
          select: {
            roomId: true,
            text: true,
            createdAt: true,
            sender: { select: { username: true } },
          },
        })
      : [];
  const latestByRoom = new Map(latestMessages.map((m) => [m.roomId, m]));
  const rooms: RoomListItem[] = page.map((room) => {
    const membership = room.members[0];
    const latest = latestByRoom.get(room.id);
    return {
      id: room.id,
      name: room.name,
      createdAt: room.createdAt,
      memberCount: room.memberCount,
      isMember: Boolean(membership),
      role: membership
        ? membership.role === "owner"
          ? "owner"
          : "member"
        : null,
      lastMessageAt: room.lastMessageAt,
      // Seqs are gap-free from 1 to lastSeq, so this is exactly the count of messages above
      // the read position, without a per-room count query.
      unreadCount: membership
        ? Math.min(room.lastSeq - (membership.lastReadSeq ?? 0), unreadCountCap)
        : null,
      lastMessage: latest
        ? {
            text: latest.text.slice(0, lastMessagePreviewLength),
            sender: latest.sender.username,
            createdAt: latest.createdAt,
          }
        : null,
    };
  });
  const last = page.at(-1);
  return {
    rooms,
    nextCursor:
      hasMore && last ? encodeCursor(nextCursorValue(last, sort)) : null,
  };
}

function nextCursorValue(
  room: { createdAt: Date; lastMessageAt: Date | null; id: string },
  sort: "active" | "new",
): RoomCursor {
  return {
    value:
      (sort === "new" ? room.createdAt : (room.lastMessageAt ?? room.createdAt))
        .toISOString(),
    id: room.id,
  };
}

// C1: the room screen reads one room, not the whole list.
export async function getRoomDetail(
  userId: string,
  roomId: string,
): Promise<RoomDetail> {
  const room = await prisma.room.findFirst({
    where: { id: roomId, deletedAt: null },
    select: {
      id: true,
      name: true,
      createdAt: true,
      memberCount: true,
      members: {
        where: { userId },
        select: { role: true, lastReadMessageId: true, lastReadSeq: true },
      },
    },
  });
  if (!room)
    throw new ApiError(404, "ROOM_NOT_FOUND", "대화방을 찾을 수 없습니다");
  const membership = room.members[0];
  return {
    id: room.id,
    name: room.name,
    createdAt: room.createdAt,
    memberCount: room.memberCount,
    isMember: Boolean(membership),
    role: membership
      ? membership.role === "owner"
        ? "owner"
        : "member"
      : null,
    lastRead:
      membership?.lastReadMessageId && membership.lastReadSeq !== null
        ? { messageId: membership.lastReadMessageId, seq: membership.lastReadSeq }
        : null,
  };
}

export async function createRoom(
  userId: string,
  name: string,
): Promise<CreatedRoom> {
  return prisma.room.create({
    data: {
      name,
      // C3: the creator owns the room; C2: creation is the first activity.
      createdById: userId,
      lastMessageAt: new Date(),
      memberCount: 1,
      members: { create: { userId, role: "owner" } },
    },
    select: { id: true, name: true, createdAt: true },
  });
}

export async function joinRoom(
  userId: string,
  roomId: string,
): Promise<JoinResult> {
  const room = await prisma.room.findFirst({
    where: { id: roomId, deletedAt: null },
    select: { id: true },
  });
  if (!room)
    throw new ApiError(404, "ROOM_NOT_FOUND", "대화방을 찾을 수 없습니다");
  try {
    // The member row and the denormalized count move together; a concurrent join that loses
    // the unique race rolls back its own increment.
    const memberCount = await prisma.$transaction(async (tx) => {
      await tx.roomMember.create({ data: { roomId, userId } });
      const counted = await tx.room.update({
        where: { id: roomId },
        data: { memberCount: { increment: 1 } },
        select: { memberCount: true },
      });
      return counted.memberCount;
    });
    return { roomId, userId, joined: true, memberCount };
  } catch (error) {
    if (!isUniqueConflict(error)) throw error;
  }
  const existing = await prisma.room.findUnique({
    where: { id: roomId },
    select: { memberCount: true },
  });
  return {
    roomId,
    userId,
    joined: false,
    memberCount: existing?.memberCount ?? 0,
  };
}

// C3: the caller leaves the room. An owner who is not the last member hands ownership to the
// oldest remaining member; an owner who is last leaves the room ownerless (nobody may rename
// or delete it from then on, but everyone keeps chatting).
export async function leaveRoom(
  userId: string,
  roomId: string,
): Promise<LeaveResult> {
  const membership = await prisma.roomMember.findUnique({
    where: { roomId_userId: { roomId, userId } },
  });
  if (!membership) {
    const room = await prisma.room.findFirst({
      where: { id: roomId, deletedAt: null },
      select: { id: true },
    });
    if (!room)
      throw new ApiError(404, "ROOM_NOT_FOUND", "대화방을 찾을 수 없습니다");
    throw new ApiError(
      403,
      "ROOM_FORBIDDEN",
      "대화방 참여자만 나갈 수 있습니다",
    );
  }
  return prisma.$transaction(async (tx) => {
    await tx.roomMember.delete({ where: { roomId_userId: { roomId, userId } } });
    const room = await tx.room.update({
      where: { id: roomId },
      data: { memberCount: { decrement: 1 } },
      select: { memberCount: true, createdById: true },
    });
    if (room.createdById === userId) {
      const heir = await tx.roomMember.findFirst({
        where: { roomId },
        orderBy: [{ joinedAt: "asc" }, { userId: "asc" }],
        select: { userId: true },
      });
      await tx.room.update({
        where: { id: roomId },
        data: { createdById: heir?.userId ?? null },
      });
      if (heir)
        await tx.roomMember.update({
          where: { roomId_userId: { roomId, userId: heir.userId } },
          data: { role: "owner" },
        });
    }
    return { roomId, userId, memberCount: Math.max(0, room.memberCount) };
  });
}

// C3: owner-only rename.
export async function renameRoom(
  userId: string,
  roomId: string,
  name: string,
): Promise<RenamedRoom> {
  const room = await prisma.room.findFirst({
    where: { id: roomId, deletedAt: null },
    select: { createdById: true },
  });
  if (!room)
    throw new ApiError(404, "ROOM_NOT_FOUND", "대화방을 찾을 수 없습니다");
  if (room.createdById !== userId)
    throw new ApiError(
      403,
      "ROOM_FORBIDDEN",
      "방 소유자만 이름을 바꿀 수 있습니다",
    );
  await prisma.room.update({ where: { id: roomId }, data: { name } });
  return { id: roomId, name };
}

// C3: owner-only soft delete. The rows stay (history is kept); every room read filters
// deletedAt, and the memberships are removed so heads, lists, and sockets forget the room.
export async function deleteRoom(userId: string, roomId: string): Promise<void> {
  const room = await prisma.room.findFirst({
    where: { id: roomId, deletedAt: null },
    select: { createdById: true },
  });
  if (!room)
    throw new ApiError(404, "ROOM_NOT_FOUND", "대화방을 찾을 수 없습니다");
  if (room.createdById !== userId)
    throw new ApiError(403, "ROOM_FORBIDDEN", "방 소유자만 삭제할 수 있습니다");
  await prisma.$transaction(async (tx) => {
    await tx.room.update({
      where: { id: roomId },
      data: { deletedAt: new Date() },
    });
    await tx.roomMember.deleteMany({ where: { roomId } });
  });
}

// C4: advances the caller's read position. Only a forward move is stored; a stale messageId is
// answered with the current position instead of moving it back.
export async function markRoomRead(
  userId: string,
  roomId: string,
  messageId: string,
): Promise<ReadMark> {
  await assertRoomMember(userId, roomId);
  const message = await prisma.message.findUnique({
    where: { id: messageId },
    select: { roomId: true, seq: true },
  });
  if (!message || message.roomId !== roomId)
    throw new ApiError(400, "INVALID_INPUT", "읽음 위치가 올바르지 않습니다");
  const moved = await prisma.roomMember.updateMany({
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
  if (moved.count === 0) {
    const current = await prisma.roomMember.findUnique({
      where: { roomId_userId: { roomId, userId } },
      select: { lastReadMessageId: true },
    });
    return { lastReadMessageId: current?.lastReadMessageId ?? null };
  }
  return { lastReadMessageId: messageId };
}

async function assertRoomMember(
  userId: string,
  roomId: string,
): Promise<{ roomId: string; userId: string }> {
  const membership = await prisma.roomMember.findUnique({
    where: { roomId_userId: { roomId, userId } },
  });
  if (membership) return membership;
  const room = await prisma.room.findFirst({
    where: { id: roomId, deletedAt: null },
    select: { id: true },
  });
  if (!room)
    throw new ApiError(404, "ROOM_NOT_FOUND", "대화방을 찾을 수 없습니다");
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
  const messages = fetched.slice(0, 30);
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
  const window = fetched.slice(0, limit);
  return { messages: forward ? window : window.reverse(), hasMore };
}

// B1: one query for the high-water mark of every room the user belongs to (sync:heads).
// Deleted rooms drop out here because their memberships were removed with the room (C3).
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
): Promise<RoomMessage | null> {
  const key = await db.messageSendKey.findUnique({
    where: { senderId_clientId: { senderId, clientId } },
  });
  if (!key) return null;
  const message = await db.message.findUnique({
    where: { id: key.messageId },
    include: senderInclude,
  });
  if (message) return message;
  // The message is gone (its room was deleted) but the key survived; a new send must not be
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
        const existing = await findSentMessage(tx, senderId, clientId);
        if (existing) return replayOf(existing, input);
      }
      const room = await tx.room.update({
        where: { id: roomId },
        // C2: the activity sort advances with the message, in the same transaction.
        data: { lastSeq: { increment: 1 }, lastMessageAt: new Date() },
        select: { lastSeq: true },
      });
      const message = await tx.message.create({
        data: { roomId, senderId, text, seq: room.lastSeq },
        include: senderInclude,
      });
      if (clientId)
        await tx.messageSendKey.create({
          data: { senderId, clientId, messageId: message.id },
        });
      return { message, replayed: false };
    });
  } catch (error) {
    // A concurrent send with the same clientId committed first. The transaction rolled back
    // (including its sequence increment), so converge on the winner's row.
    if (!clientId || !isUniqueConflict(error)) throw error;
    const existing = await findSentMessage(prisma, senderId, clientId);
    if (!existing) throw error;
    return replayOf(existing, input);
  }
}

export async function purgeExpiredSendKeys(
  now: number = Date.now(),
): Promise<number> {
  const { count } = await prisma.messageSendKey.deleteMany({
    where: { createdAt: { lt: new Date(now - sendKeyRetentionMs) } },
  });
  return count;
}
