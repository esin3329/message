import { prisma } from "../lib/db.js";
import { Prisma } from "../generated/prisma/client.js";
import { ApiError } from "../lib/errors.js";

export type RoomSummary = {
  id: string;
  name: string;
  createdAt: Date;
  isMember: boolean;
  _count: { members: number };
};
export type CreatedRoom = { id: string; name: string; createdAt: Date };
export type JoinResult = { roomId: string; userId: string };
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

export async function listRooms(userId: string): Promise<RoomSummary[]> {
  const rooms = await prisma.room.findMany({
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: {
      id: true,
      name: true,
      createdAt: true,
      _count: { select: { members: true } },
      members: { where: { userId }, select: { userId: true } },
    },
  });
  return rooms.map(({ members, ...room }) => ({
    ...room,
    isMember: members.length > 0,
  }));
}

export async function createRoom(
  userId: string,
  name: string,
): Promise<CreatedRoom> {
  return prisma.room.create({
    data: { name, members: { create: { userId } } },
    select: { id: true, name: true, createdAt: true },
  });
}

export async function joinRoom(
  userId: string,
  roomId: string,
): Promise<JoinResult> {
  const room = await prisma.room.findUnique({
    where: { id: roomId },
    select: { id: true },
  });
  if (!room)
    throw new ApiError(404, "ROOM_NOT_FOUND", "대화방을 찾을 수 없습니다");
  await prisma.roomMember.upsert({
    where: { roomId_userId: { roomId, userId } },
    create: { roomId, userId },
    update: {},
  });
  return { roomId, userId };
}

async function assertRoomMember(userId: string, roomId: string): Promise<void> {
  const membership = await prisma.roomMember.findUnique({
    where: { roomId_userId: { roomId, userId } },
  });
  if (membership) return;
  const room = await prisma.room.findUnique({
    where: { id: roomId },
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
export async function listRoomHeads(
  userId: string,
): Promise<{ roomId: string; lastSeq: number }[]> {
  const memberships = await prisma.roomMember.findMany({
    where: { userId },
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
        data: { lastSeq: { increment: 1 } },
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
