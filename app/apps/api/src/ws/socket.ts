import type { Server as HttpServer } from "node:http";
import { Server, type Socket } from "socket.io";
import { z } from "zod";
import { prisma } from "../lib/db.js";
import type { HandshakeRejection } from "../lib/codes.js";
import { errorFields } from "../lib/errorClass.js";
import { lifecycle } from "../lib/lifecycle.js";
import { logger } from "../lib/logger.js";
import { metrics } from "../lib/metrics.js";
import {
  isFamilyRevoked,
  verifyAccessToken,
  type VerifiedAccessToken,
} from "../lib/session.js";
import { allowedOrigins } from "../lib/constants.js";
import { rateLimits } from "../lib/rateLimit.js";
import {
  conversationRoom,
  excludedRooms,
  pendingRoom,
  registerExpiredRooms,
  sessionRoom,
  userRoom,
} from "./broadcast.js";
import {
  ClientIdConflictError,
  listRoomHeads,
  saveMessage,
} from "../services/room.service.js";
import type {
  Ack,
  AuthRefreshResult,
  ChatMessage,
  ClientToServerEvents,
  InterServerEvents,
  ServerToClientEvents,
  SocketData,
} from "./events.js";

const sendSchema = z.object({
  roomId: z.string().min(1).max(64),
  text: z.string().trim().min(1).max(4000),
  // Optional for now so clients that predate B1 keep working; a given clientId is stored once.
  clientId: z.uuid().optional(),
});
const authRefreshSchema = z.object({ token: z.string().min(1) });
const sessionSelect = {
  userId: true,
  familyId: true,
  expiresAt: true,
  revokedAt: true,
} as const;

// Thrown inside the send transaction when revocation lands between the pre-check and the write,
// so the message row is rolled back instead of being persisted by a dead session.
class SessionRevokedError extends Error {}
// Thrown inside the send transaction when the sender is not a member of a live room (E1 moved
// the membership read into the transaction; there is no earlier check outside it).
class RoomForbiddenError extends Error {}
class RoomNotFoundError extends Error {}
// B3: the presented token does not belong to this connection's user and family, or its session
// is not alive. The socket is disconnected after the error ack.
class AuthRefreshRejectedError extends Error {}
// G3: the handshake refused the connection; `reason` is a fixed value safe to log and count.
class HandshakeRejectedError extends Error {
  constructor(readonly reason: Exclude<HandshakeRejection, "internal">) {
    super("unauthorized");
  }
}

// E1: exclusion rooms replace the per-recipient checks the broadcast used to do. All three are
// maintained synchronously by the in-memory adapter. An async adapter such as Redis needs
// the H1 redesign to preserve this boundary. REST-triggered emits and room operations go through
// `Broadcaster` (lib/realtime.ts), which states the same synchronous, single-process contract;
// the message broadcast below stays in this file because it is part of the socket server itself.
// A socket sits in `exp:<ceil(expiresAt / 10s)>`. Every bucket whose start time has passed is
// excluded, so a socket stops receiving up to 10s before its actual expiry (the safe direction)
// and never receives anything after it, even if the disconnect timer is late.
const expiryBucketMs = 10_000;
// F3: same cap as the room list preview (`RoomEntry.lastMessage`).
const lastMessagePreviewLength = 80;
const expiryRoom = (bucket: number): string => `exp:${bucket}`;

export type RealtimeServer = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;
export type RealtimeSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;

export type SocketServerOptions = {
  // Test seam: runs after a message is stored and before it is broadcast. A throw here simulates
  // a broadcast failure; production never passes it.
  onBeforeBroadcast?: (message: ChatMessage) => void | Promise<void>;
  // Test seam: the clock the broadcast reads to decide which expiry buckets already started.
  // Production never passes it (Date.now).
  now?: () => number;
  // Tests can hold a joined socket in pending while messages are sent.
  onSetupStage?: (
    socket: RealtimeSocket,
    stage: "joined" | "postJoin",
  ) => Promise<void>;
};

export function attachSocketServer(
  server: HttpServer,
  options: SocketServerOptions = {},
): RealtimeServer {
  const io = new Server<
    ClientToServerEvents,
    ServerToClientEvents,
    InterServerEvents,
    SocketData
  >(server, {
    cors: { origin: allowedOrigins, credentials: true },
  });
  // Active expiry buckets (bucket number -> sockets in it), so the broadcast can enumerate the
  // started ones without knowing every past bucket name.
  const activeBuckets = new Map<number, number>();
  // The disconnect timer is a safety net for sockets that failed to re-authenticate (B3); the
  // broadcast already excludes expired sockets by bucket, so a late timer changes nothing.
  const expiryTimers = new WeakMap<
    RealtimeSocket,
    ReturnType<typeof setTimeout>
  >();
  const sessionDeadlines = new WeakMap<RealtimeSocket, number>();
  const bucketOf = (expiresAt: number): number =>
    Math.ceil(expiresAt / expiryBucketMs);
  const expiryDeadline = (socket: RealtimeSocket): number =>
    Math.min(socket.data.expiresAt, sessionDeadlines.get(socket) ?? Infinity);

  function joinExpiryBucket(socket: RealtimeSocket, expiresAt: number): void {
    socket.data.expiresAt = expiresAt;
    const bucket = bucketOf(expiryDeadline(socket));
    socket.data.expBucket = bucket;
    socket.join(expiryRoom(bucket));
    activeBuckets.set(bucket, (activeBuckets.get(bucket) ?? 0) + 1);
  }

  function forgetExpiryBucket(socket: RealtimeSocket): void {
    const bucket = socket.data.expBucket;
    if (bucket === undefined) return;
    socket.data.expBucket = undefined;
    socket.leave(expiryRoom(bucket));
    const remaining = (activeBuckets.get(bucket) ?? 1) - 1;
    if (remaining <= 0) activeBuckets.delete(bucket);
    else activeBuckets.set(bucket, remaining);
  }

  function armExpiryTimer(socket: RealtimeSocket): void {
    clearTimeout(expiryTimers.get(socket));
    const timer = setTimeout(
      () => socket.disconnect(true),
      Math.max(0, expiryDeadline(socket) - Date.now()),
    );
    timer.unref();
    expiryTimers.set(socket, timer);
  }

  // G3: every async handler registers with the lifecycle for as long as it can touch the
  // database, so shutdown waits for it before closing Prisma. Once shutdown started, a handler
  // that still gets scheduled is refused instead of started.
  function tracked(task: () => Promise<void>, refused: () => void): void {
    const end = lifecycle.begin();
    if (!end) {
      refused();
      return;
    }
    void task().finally(end);
  }
  function refuseAck(ack: unknown): void {
    if (typeof ack === "function")
      ack({
        error: { code: "INTERNAL_ERROR", message: "서버가 종료 중입니다" },
      });
  }

  io.use(async (socket, next) => {
    const end = lifecycle.begin();
    if (!end) {
      next(new Error("unauthorized"));
      return;
    }
    try {
      const token = socket.handshake.auth.token;
      if (typeof token !== "string")
        throw new HandshakeRejectedError("missing_token");
      // verifyAccessToken returns the verified `exp` (B3); the payload is never re-parsed here.
      const claims = await verifyAccessToken(token).catch(() => {
        throw new HandshakeRejectedError("invalid_token");
      });
      const session = await prisma.session.findUnique({
        where: { id: claims.sessionId },
        select: sessionSelect,
      });
      if (
        !session ||
        session.userId !== claims.userId ||
        session.revokedAt ||
        session.expiresAt <= new Date() ||
        isFamilyRevoked(session.familyId)
      )
        throw new HandshakeRejectedError("invalid_session");
      if (claims.expiresAt <= Date.now())
        throw new HandshakeRejectedError("expired_token");
      socket.data = {
        userId: claims.userId,
        sessionId: claims.sessionId,
        familyId: session.familyId,
        expiresAt: claims.expiresAt,
        validated: false,
      };
      sessionDeadlines.set(socket, session.expiresAt.getTime());
      next();
    } catch (error) {
      // G3: the log line carries a reason chosen by this function, never an error's message
      // (the token can be anywhere in it). The client only ever sees "unauthorized".
      if (error instanceof HandshakeRejectedError) {
        metrics.increment("auth.failures", {
          source: "socket_handshake",
          code: error.reason,
        });
        logger.warn("socket.auth_failed", { reason: error.reason });
      } else {
        logger.error("socket.handshake_failed", errorFields(error));
      }
      next(new Error("unauthorized"));
    } finally {
      end();
    }
  });
  io.on("connection", (socket) => {
    // E1: the pending room excludes the socket from every broadcast until setup finished. It is
    // joined before any other room, in the same synchronous step as the connection event.
    socket.join(pendingRoom);
    joinExpiryBucket(socket, socket.data.expiresAt);
    armExpiryTimer(socket);
    // Register the send handler immediately so client emissions during async setup are not lost (N06).
    socket.on("message:send", (payload, ack) => {
      tracked(
        () => handleSend(socket, payload, ack),
        () => refuseAck(ack),
      );
    });
    socket.on("sync:heads", (ack) => {
      tracked(
        () => handleSyncHeads(socket, ack),
        () => refuseAck(ack),
      );
    });
    // B3: the client swaps the access token of a live connection instead of reconnecting.
    socket.on("auth:refresh", (payload, ack) => {
      tracked(
        () => handleAuthRefresh(socket, payload, ack),
        () => refuseAck(ack),
      );
    });
    socket.on("disconnect", () => {
      clearTimeout(expiryTimers.get(socket));
      forgetExpiryBucket(socket);
    });
    tracked(
      () => setupConnection(socket),
      () => socket.disconnect(true),
    );
  });

  // Re-validates the session after the handshake, then joins rooms only after validation passes.
  // A socket that fails validation is disconnected before it can receive any broadcast (F01).
  async function setupConnection(socket: RealtimeSocket): Promise<void> {
    try {
      const initialHeads = await listRoomHeads(socket.data.userId);
      // Final check immediately before the first join: revocation or access expiry that landed
      // during the membership query must not leave the socket in any room (F01, N05).
      const finalCheck = await prisma.session.findUnique({
        where: { id: socket.data.sessionId },
        select: sessionSelect,
      });
      if (
        !socket.connected ||
        !finalCheck ||
        finalCheck.userId !== socket.data.userId ||
        finalCheck.familyId !== socket.data.familyId ||
        finalCheck.revokedAt ||
        finalCheck.expiresAt <= new Date() ||
        Date.now() >= socket.data.expiresAt ||
        isFamilyRevoked(socket.data.familyId)
      ) {
        socket.disconnect(true);
        return;
      }
      socket.join(userRoom(socket.data.userId));
      socket.join(sessionRoom(socket.data.familyId));
      socket.join(initialHeads.map(({ roomId }) => `conversation:${roomId}`));
      await options.onSetupStage?.(socket, "joined");
      // A revocation that landed between the final read and the join must still be caught.
      const [postJoin] = await Promise.all([
        prisma.session.findUnique({
          where: { id: socket.data.sessionId },
          select: { revokedAt: true, expiresAt: true },
        }),
        options.onSetupStage?.(socket, "postJoin"),
      ]);
      // Read all heads together after joining. Messages saved before this read were excluded
      // by pending, but are in these heads and in afterSeq. Messages saved after the snapshot
      // while still pending are also picked up by afterSeq because the client does not cap it at H.
      const currentHeads = await listRoomHeads(socket.data.userId);
      if (
        !socket.connected ||
        !postJoin ||
        postJoin.revokedAt ||
        postJoin.expiresAt <= new Date() ||
        Date.now() >= socket.data.expiresAt ||
        isFamilyRevoked(socket.data.familyId)
      ) {
        socket.disconnect(true);
        return;
      }
      // A concurrent leave/delete can invalidate the original list. Room routes also join or
      // remove sockets through their user room while setup is in flight.
      const currentRoomIds = new Set(currentHeads.map(({ roomId }) => roomId));
      for (const { roomId } of initialHeads)
        if (!currentRoomIds.has(roomId)) socket.leave(`conversation:${roomId}`);
      const rooms = currentHeads.filter(({ roomId }) =>
        socket.rooms.has(`conversation:${roomId}`),
      );
      // E1/B2: leaving the pending room, becoming validated, and announcing the room heads are
      // one synchronous step, so the first broadcast the socket can receive is already after
      // `session:ready` and the client can anchor its incremental sync on it.
      socket.leave(pendingRoom);
      socket.data.validated = true;
      socket.emit("session:ready", { rooms });
    } catch {
      socket.disconnect(true);
    }
  }

  // B1: periodic high-water comparison. Answers the user's room heads from a single query so a
  // client that missed the last broadcast of a room finds out without waiting for another message.
  async function handleSyncHeads(
    socket: RealtimeSocket,
    ack: unknown,
  ): Promise<void> {
    if (typeof ack !== "function") return;
    if (!socket.data.validated) {
      ack({
        error: {
          code: "SESSION_SETUP_PENDING",
          message: "연결 준비 중입니다. 잠시 후 다시 시도해 주세요",
        },
      });
      return;
    }
    try {
      ack({ rooms: await listRoomHeads(socket.data.userId) });
    } catch (error) {
      logger.error("socket.sync_heads_failed", errorFields(error));
      ack({
        error: {
          code: "INTERNAL_ERROR",
          message: "동기화 정보를 불러오지 못했습니다",
        },
      });
    }
  }

  // B3: re-authenticates a live connection. Order per the design: verify the new token, await the
  // DB confirmation (alive session, same user and family), then — in one synchronous section —
  // re-check the revocation registry and swap sessionId, expiresAt, and the expiry bucket.
  // Anything else keeps the socket on its old, still-valid credentials or disconnects it.
  async function handleAuthRefresh(
    socket: RealtimeSocket,
    payload: unknown,
    ack: unknown,
  ): Promise<void> {
    const answer =
      typeof ack === "function"
        ? (ack as (result: Ack<AuthRefreshResult>) => void)
        : undefined;
    if (!socket.data.validated) {
      answer?.({
        error: {
          code: "SESSION_SETUP_PENDING",
          message: "연결 준비 중입니다. 잠시 후 다시 시도해 주세요",
        },
      });
      return;
    }
    let claims: VerifiedAccessToken;
    try {
      const parsed = authRefreshSchema.safeParse(payload);
      if (!parsed.success) throw new AuthRefreshRejectedError();
      claims = await verifyAccessToken(parsed.data.token);
      if (claims.userId !== socket.data.userId)
        throw new AuthRefreshRejectedError();
      if (claims.expiresAt <= Date.now()) throw new AuthRefreshRejectedError();
      const session = await prisma.session.findUnique({
        where: { id: claims.sessionId },
        select: sessionSelect,
      });
      if (
        !session ||
        session.userId !== socket.data.userId ||
        session.familyId !== socket.data.familyId ||
        session.revokedAt ||
        session.expiresAt <= new Date() ||
        claims.expiresAt <= Date.now()
      )
        throw new AuthRefreshRejectedError();
      // Same synchronous section as the swap: a revocation decided by now must not be overwritten.
      if (isFamilyRevoked(socket.data.familyId))
        throw new AuthRefreshRejectedError();
      if (!socket.connected) return;
      // A slower DB confirmation must not roll back a newer refresh on the same socket.
      if (claims.expiresAt >= socket.data.expiresAt) {
        socket.data.sessionId = claims.sessionId;
        sessionDeadlines.set(socket, session.expiresAt.getTime());
        forgetExpiryBucket(socket);
        joinExpiryBucket(socket, claims.expiresAt);
        armExpiryTimer(socket);
      }
      answer?.({ expiresAt: new Date(socket.data.expiresAt).toISOString() });
    } catch (error) {
      if (!(error instanceof AuthRefreshRejectedError)) {
        logger.error("socket.auth_refresh_failed", errorFields(error));
      }
      answer?.({
        error: {
          code: "INVALID_SESSION",
          message: "세션을 갱신하지 못했습니다",
        },
      });
      socket.disconnect(true);
    }
  }

  async function handleSend(
    socket: RealtimeSocket,
    payload: unknown,
    ack: unknown,
  ): Promise<void> {
    if (typeof ack !== "function") return;
    // D1: one token per send for every socket of the user; checked before any work is done.
    const limit = rateLimits.messageSend.consume(socket.data.userId);
    if (!limit.allowed) {
      ack({
        error: {
          code: "RATE_LIMITED",
          message:
            "메시지를 너무 빠르게 보내고 있습니다. 잠시 후 다시 시도해 주세요",
          retryAfterMs: limit.retryAfterMs,
        },
      });
      return;
    }
    try {
      const parsed = sendSchema.safeParse(payload);
      if (!parsed.success) {
        ack({
          error: {
            code: "INVALID_INPUT",
            message: parsed.error.issues.some(
              (issue) => issue.path[0] === "clientId",
            )
              ? "메시지 식별자가 올바르지 않습니다"
              : "메시지는 1자 이상 4000자 이하여야 합니다",
          },
        });
        return;
      }
      // Reject sends until setup completed; the client queues and retries on reconnect.
      if (!socket.data.validated) {
        ack({
          error: {
            code: "SESSION_SETUP_PENDING",
            message: "연결 준비 중입니다. 잠시 후 다시 시도해 주세요",
          },
        });
        return;
      }
      // Access-token expiry is enforced at send time, not only via the disconnect timer (N05).
      if (
        Date.now() >= expiryDeadline(socket) ||
        isFamilyRevoked(socket.data.familyId)
      ) {
        ack({
          error: {
            code: "INVALID_SESSION",
            message: "세션이 만료되었습니다",
          },
        });
        socket.disconnect(true);
        return;
      }
      // E1: authorize inside the write transaction, with one query for both session and room.
      const { message } = await saveMessage(
        {
          roomId: parsed.data.roomId,
          senderId: socket.data.userId,
          text: parsed.data.text,
          clientId: parsed.data.clientId,
        },
        async (tx) => {
          const [fresh] = await tx.$queryRaw<
            {
              revokedAt: Date | null;
              expiresAt: Date;
              roomId: string | null;
              isMember: number;
            }[]
          >`
            SELECT s."revokedAt", s."expiresAt", r."id" AS "roomId", EXISTS (
              SELECT 1 FROM "RoomMember" m
              WHERE m."userId" = s."userId" AND m."roomId" = r."id"
            ) AS "isMember"
            FROM "Session" s
            LEFT JOIN "Room" r ON r."id" = ${parsed.data.roomId} AND r."deletedAt" IS NULL
            WHERE s."id" = ${socket.data.sessionId} AND s."userId" = ${socket.data.userId}
          `;
          if (
            !fresh ||
            fresh.revokedAt ||
            fresh.expiresAt <= new Date() ||
            Date.now() >= expiryDeadline(socket) ||
            isFamilyRevoked(socket.data.familyId)
          )
            throw new SessionRevokedError();
          if (!fresh.roomId) throw new RoomNotFoundError();
          if (!fresh.isMember) throw new RoomForbiddenError();
        },
      );
      const result: ChatMessage = {
        ...message,
        createdAt: message.createdAt.toISOString(),
        ...(parsed.data.clientId ? { clientId: parsed.data.clientId } : {}),
      };
      try {
        if (options.onBeforeBroadcast) await options.onBeforeBroadcast(result);
        // Bucket selection, emit and ack run in one synchronous step (in-memory adapter only).
        emitNow(message.roomId, result);
      } catch (error) {
        // The row is stored, so the sender gets a successful ack. Receivers recover through the
        // seq gap check, the periodic sync:heads comparison, or the sender's idempotent resend (B1).
        logger.error("socket.broadcast_failed", errorFields(error));
      }
      ack(result);
    } catch (error) {
      if (error instanceof SessionRevokedError) {
        ack({
          error: {
            code: "INVALID_SESSION",
            message: "세션이 만료되었습니다",
          },
        });
        socket.disconnect(true);
        return;
      }
      if (error instanceof RoomNotFoundError) {
        ack({
          error: {
            code: "ROOM_NOT_FOUND",
            message: "대화방을 찾을 수 없습니다",
          },
        });
        return;
      }
      if (error instanceof RoomForbiddenError) {
        ack({
          error: {
            code: "ROOM_FORBIDDEN",
            message: "대화방 참여자만 메시지를 보낼 수 있습니다",
          },
        });
        return;
      }
      if (error instanceof ClientIdConflictError) {
        ack({
          error: {
            code: "CLIENT_ID_CONFLICT",
            message:
              "같은 메시지 식별자가 다른 대화방이나 다른 내용으로 이미 사용되었습니다. 새 메시지로 다시 보내 주세요",
          },
        });
        return;
      }
      logger.error("socket.message_send_failed", errorFields(error));
      ack({
        error: {
          code: "INTERNAL_ERROR",
          message: "메시지를 전송하지 못했습니다",
        },
      });
    }
  }

  // The expiry buckets that already started, read from the (injectable) clock.
  function expiredRooms(): string[] {
    const now = (options.now ?? Date.now)();
    const expired: string[] = [];
    for (const bucket of activeBuckets.keys())
      if ((bucket - 1) * expiryBucketMs <= now)
        expired.push(expiryRoom(bucket));
    return expired;
  }
  // REST-triggered room, list, and member notices (routes/rooms.ts) share this boundary.
  registerExpiredRooms(io, expiredRooms);

  // E1: one room-level emit with exclusion rooms, in a single synchronous section after the
  // transaction commit. `pending` holds sockets whose setup has not finished; `revoked` holds the
  // sockets of families whose revocation was decided (they are disconnected right after); the
  // started expiry buckets hold sockets whose access token already expired. A decision made
  // before this section is always honored; one made after it is "decided after the message".
  function emitNow(roomId: string, result: ChatMessage): void {
    const conversation = conversationRoom(roomId);
    const excluded = excludedRooms(io);
    io.to(conversation).except(excluded).emit("message:new", result);
    // F3: list activity. Members get the preview; everyone else only learns that the room is
    // active, so neither the text nor who wrote it leaves the membership.
    io.to(conversation)
      .except(excluded)
      .emit("room:activity", {
        roomId,
        lastMessageAt: result.createdAt,
        lastMessage: {
          text: [...result.text].slice(0, lastMessagePreviewLength).join(""),
          sender: result.sender,
          createdAt: result.createdAt,
        },
      });
    io.except([conversation, ...excluded]).emit("room:activity", {
      roomId,
      lastMessageAt: result.createdAt,
      lastMessage: null,
    });
  }

  return io;
}
