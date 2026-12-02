import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { getRealtimeServer } from "../lib/realtime.js";
import { ApiError, errorBody } from "../lib/errors.js";
import { limitRequests, roomCreateLimiter } from "../lib/rateLimit.js";
import { requireAuth, type AuthVariables } from "../middleware/auth.js";
import {
  createRoom,
  joinRoom,
  listRoomMessages,
  listRoomMessagesBySeq,
  listRooms,
} from "../services/room.service.js";

const roomNameSchema = z.object({ name: z.string().trim().min(1).max(80) });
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
const defaultSliceLimit = 100;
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
const messageCursor = zValidator("query", messageQuerySchema, (result, c) => {
  if (!result.success)
    return c.json(
      errorBody("INVALID_INPUT", "메시지 조회 조건이 올바르지 않습니다"),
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
  .get("/", async (c) => c.json(await listRooms(c.get("userId"))))
  .post("/", roomName, roomCreateLimit, async (c) => {
    const userId = c.get("userId");
    const room = await createRoom(userId, c.req.valid("json").name.trim());
    getRealtimeServer()
      ?.in(`user:${userId}`)
      .socketsJoin(`conversation:${room.id}`);
    return c.json(room, 201);
  })
  .post("/:id/members/me", roomParams, async (c) => {
    const membership = await joinRoom(c.get("userId"), c.req.valid("param").id);
    getRealtimeServer()
      ?.in(`user:${c.get("userId")}`)
      .socketsJoin(`conversation:${membership.roomId}`);
    return c.json(membership, 201);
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
