import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { getRealtimeServer } from "../lib/realtime.js";
import { ApiError, errorBody } from "../lib/errors.js";
import { limitRequests, roomCreateLimiter } from "../lib/rateLimit.js";
import { requireAuth, type AuthVariables } from "../middleware/auth.js";
import {
  createRoom,
  deleteRoom,
  getRoomDetail,
  joinRoom,
  leaveRoom,
  listRoomMessages,
  listRoomMessagesBySeq,
  listRooms,
  markRoomRead,
  renameRoom,
} from "../services/room.service.js";

import type { Server } from "socket.io";
import {
  conversationRoom,
  emitPublic,
  emitToConversation,
} from "../ws/broadcast.js";
import type {
  MemberChanged,
  RoomCreated,
  RoomDeleted,
  RoomUpdated,
} from "../ws/events.js";

// C3/F3: members get who joined or left; every other socket only gets the new head count, so the
// public room list stays accurate without exposing membership.
function emitMemberChange(
  io: Server,
  event: "member:joined" | "member:left",
  roomId: string,
  userId: string,
  memberCount: number,
): void {
  emitToConversation(io, roomId, event, {
    roomId,
    userId,
    memberCount,
  } satisfies MemberChanged);
  emitPublic(io, event, { roomId, memberCount } satisfies MemberChanged, [
    conversationRoom(roomId),
  ]);
}

const roomNameSchema = z.object({ name: z.string().trim().min(1).max(80) });
const readMarkSchema = z.object({
  messageId: z.string().trim().min(1).max(64),
});
const paramsSchema = z.object({ id: z.string().min(1).max(64) });
const seqParam = z
  .string()
  .regex(/^\d{1,9}$/)
  .transform(Number);
const limitParam = z
  .string()
  .regex(/^\d{1,3}$/)
  .transform(Number)
  .pipe(z.number().int().min(1).max(100));
// Without afterSeq/beforeSeq/limit the legacy newest-first cursor pages (30 rows) are served,
// so existing clients keep working. Any seq parameter selects the ascending seq window (B1/B2).
const messageQuerySchema = z
  .object({
    cursor: z.string().min(1).max(64).optional(),
    afterSeq: seqParam.optional(),
    beforeSeq: seqParam.optional(),
    limit: limitParam.optional(),
  })
  .refine(
    (query) =>
      !(query.afterSeq !== undefined && query.beforeSeq !== undefined) &&
      !(
        query.cursor !== undefined &&
        (query.afterSeq !== undefined ||
          query.beforeSeq !== undefined ||
          query.limit !== undefined)
      ),
  );
// C2: validate the cursor in the service so malformed values share INVALID_CURSOR.
const listQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: limitParam.optional(),
  sort: z.enum(["active", "new"]).optional(),
  q: z.string().trim().min(1).max(80).optional(),
  scope: z.enum(["mine", "discover", "all"]).optional(),
});
const defaultSliceLimit = 100;
const defaultListLimit = 30;
const roomParams = zValidator("param", paramsSchema, (result, c) => {
  if (!result.success)
    return c.json(
      errorBody("INVALID_INPUT", "대화방 식별자가 올바르지 않습니다"),
      400,
    );
});
const roomName = zValidator("json", roomNameSchema, (result, c) => {
  if (!result.success)
    return c.json(
      errorBody("INVALID_INPUT", "방 이름은 1자 이상 80자 이하여야 합니다"),
      400,
    );
});
const readMark = zValidator("json", readMarkSchema, (result, c) => {
  if (!result.success)
    return c.json(
      errorBody("INVALID_INPUT", "읽음 위치가 올바르지 않습니다"),
      400,
    );
});
const messageCursor = zValidator("query", messageQuerySchema, (result, c) => {
  if (!result.success)
    return c.json(
      errorBody("INVALID_INPUT", "메시지 조회 조건이 올바르지 않습니다"),
      400,
    );
});
const roomListQuery = zValidator("query", listQuerySchema, (result, c) => {
  if (!result.success)
    return c.json(
      errorBody("INVALID_INPUT", "대화방 목록 조회 조건이 올바르지 않습니다"),
      400,
    );
});

// D1: ten room creations per hour per user.
const roomCreateLimit = limitRequests<{ Variables: AuthVariables }>(
  roomCreateLimiter,
  (c) => c.get("userId"),
);

const rooms = new Hono<{ Variables: AuthVariables }>()
  .use("*", requireAuth)
  .get("/", roomListQuery, async (c) => {
    const { cursor, limit, sort, q, scope } = c.req.valid("query");
    return c.json(
      await listRooms(c.get("userId"), {
        cursor,
        limit: limit ?? defaultListLimit,
        sort: sort ?? "active",
        ...(q ? { q } : {}),
        scope: scope ?? "all",
      }),
    );
  })
  .post("/", roomName, roomCreateLimit, async (c) => {
    const userId = c.get("userId");
    const room = await createRoom(userId, c.req.valid("json").name.trim());
    const io = getRealtimeServer();
    if (io) {
      io.in(`user:${userId}`).socketsJoin(conversationRoom(room.id));
      // F3: new rooms are public listings; every signed-in user's list can pick them up.
      emitPublic(io, "room:created", {
        roomId: room.id,
        name: room.name,
        createdAt: room.createdAt.toISOString(),
        createdById: userId,
      } satisfies RoomCreated);
    }
    return c.json(room, 201);
  })
  // C1: one room for the room screen, instead of the whole list.
  .get("/:id", roomParams, async (c) =>
    c.json(await getRoomDetail(c.get("userId"), c.req.valid("param").id)),
  )
  .post("/:id/members/me", roomParams, async (c) => {
    const membership = await joinRoom(c.get("userId"), c.req.valid("param").id);
    const io = getRealtimeServer();
    io?.in(`user:${c.get("userId")}`).socketsJoin(
      conversationRoom(membership.roomId),
    );
    // C3: the room learns about a first join only; re-joins are idempotent.
    if (io && membership.joined)
      emitMemberChange(
        io,
        "member:joined",
        membership.roomId,
        membership.userId,
        membership.memberCount,
      );
    return c.json(membership, 201);
  })
  // C3: self-leave. The caller's sockets drop the conversation room and the room is told.
  .delete("/:id/members/me", roomParams, async (c) => {
    const userId = c.get("userId");
    const roomId = c.req.valid("param").id;
    const memberCount = await leaveRoom(userId, roomId);
    if (memberCount !== null) {
      const io = getRealtimeServer();
      if (io) {
        emitMemberChange(io, "member:left", roomId, userId, memberCount);
        io.in(`user:${userId}`).socketsLeave(conversationRoom(roomId));
      }
    }
    return c.body(null, 204);
  })
  // C3: owner-only rename. F3: the name is public, so every list hears it.
  .patch("/:id", roomParams, roomName, async (c) => {
    const room = await renameRoom(
      c.get("userId"),
      c.req.valid("param").id,
      c.req.valid("json").name.trim(),
    );
    const io = getRealtimeServer();
    if (io)
      emitPublic(io, "room:updated", {
        roomId: room.id,
        name: room.name,
      } satisfies RoomUpdated);
    return c.json(room);
  })
  // C3: owner-only soft delete. Everyone's sockets drop the room after the notice. F3: every
  // list drops the room, not only its members.
  .delete("/:id", roomParams, async (c) => {
    const roomId = c.req.valid("param").id;
    await deleteRoom(c.get("userId"), roomId);
    const io = getRealtimeServer();
    if (io) {
      emitPublic(io, "room:deleted", { roomId } satisfies RoomDeleted);
      io.in(conversationRoom(roomId)).socketsLeave(conversationRoom(roomId));
    }
    return c.body(null, 204);
  })
  // C4: advance the caller's read position (monotonic).
  .put("/:id/read", roomParams, readMark, async (c) => {
    const userId = c.get("userId");
    const roomId = c.req.valid("param").id;
    try {
      const mark = await markRoomRead(
        userId,
        roomId,
        c.req.valid("json").messageId,
      );
      return c.json(mark);
    } catch (error) {
      if (error instanceof ApiError)
        return c.json(errorBody(error.code, error.message), error.status);
      throw error;
    }
  })
  .get("/:id/messages", roomParams, messageCursor, async (c) => {
    try {
      const userId = c.get("userId");
      const roomId = c.req.valid("param").id;
      const { cursor, afterSeq, beforeSeq, limit } = c.req.valid("query");
      if (
        cursor !== undefined ||
        (afterSeq === undefined &&
          beforeSeq === undefined &&
          limit === undefined)
      )
        return c.json(await listRoomMessages(userId, roomId, cursor));
      return c.json(
        await listRoomMessagesBySeq(userId, roomId, {
          afterSeq,
          beforeSeq,
          limit: limit ?? defaultSliceLimit,
        }),
      );
    } catch (error) {
      if (error instanceof ApiError)
        return c.json(errorBody(error.code, error.message), error.status);
      throw error;
    }
  });

export default rooms;
