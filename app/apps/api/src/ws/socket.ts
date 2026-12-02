import type { Server as HttpServer } from "node:http";
import { Server, type Socket } from "socket.io";
import { z } from "zod";
import { prisma } from "../lib/db.js";
import { isFamilyRevoked, verifyAccessToken } from "../lib/session.js";
import { allowedOrigins } from "../lib/constants.js";
import { messageSendLimiter } from "../lib/rateLimit.js";
import {
  ClientIdConflictError,
  listRoomHeads,
  saveMessage,
} from "../services/room.service.js";
import type {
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
const accessPayloadSchema = z.object({ exp: z.number() });
const sessionSelect = {
  userId: true,
  familyId: true,
  expiresAt: true,
  revokedAt: true,
} as const;

// Thrown inside the send transaction when revocation lands between the pre-check and the write,
// so the message row is rolled back instead of being persisted by a dead session.
class SessionRevokedError extends Error {}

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
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth.token;
      if (typeof token !== "string") throw new Error("Missing token");
      const claims = await verifyAccessToken(token);
      const session = await prisma.session.findUnique({
        where: { id: claims.sessionId },
        select: sessionSelect,
      });
      if (
        !session ||
        session.userId !== claims.userId ||
        session.revokedAt ||
        session.expiresAt <= new Date()
      )
        throw new Error("Invalid session");
      const payload = accessPayloadSchema.parse(
        JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()),
      );
      if (payload.exp * 1000 <= Date.now())
        throw new Error("Expired access token");
      socket.data = {
        userId: claims.userId,
        sessionId: claims.sessionId,
        familyId: session.familyId,
        expiresAt: payload.exp * 1000,
        validated: false,
      };
      next();
    } catch {
      next(new Error("unauthorized"));
    }
  });
  io.on("connection", (socket) => {
    // Register the send handler immediately so client emissions during async setup are not lost (N06).
    socket.on("message:send", (payload, ack) => {
      void handleSend(socket, payload, ack);
    });
    socket.on("sync:heads", (ack) => {
      void handleSyncHeads(socket, ack);
    });
    const expiryTimer = setTimeout(
      () => socket.disconnect(true),
      Math.max(0, socket.data.expiresAt - Date.now()),
    );
    expiryTimer.unref();
    socket.on("disconnect", () => clearTimeout(expiryTimer));
    void setupConnection(socket);
  });

  // Re-validates the session after the handshake, then joins rooms only after validation passes.
  // A socket that fails validation is disconnected before it can receive any broadcast (F01).
  async function setupConnection(socket: RealtimeSocket): Promise<void> {
    try {
      const session = await prisma.session.findUnique({
        where: { id: socket.data.sessionId },
        select: sessionSelect,
      });
      if (
        !session ||
        session.userId !== socket.data.userId ||
        session.revokedAt ||
        session.expiresAt <= new Date() ||
        Date.now() >= socket.data.expiresAt
      ) {
        socket.disconnect(true);
        return;
      }
      const memberships = await prisma.roomMember.findMany({
        where: { userId: socket.data.userId },
        select: { roomId: true },
      });
      // Final check immediately before the first join: revocation or access expiry that landed
      // during the membership query must not leave the socket in any room (F01, N05).
      const finalCheck = await prisma.session.findUnique({
        where: { id: socket.data.sessionId },
        select: { revokedAt: true, expiresAt: true },
      });
      if (
        !finalCheck ||
        finalCheck.revokedAt ||
        finalCheck.expiresAt <= new Date() ||
        Date.now() >= socket.data.expiresAt
      ) {
        socket.disconnect(true);
        return;
      }
      socket.join(`user:${socket.data.userId}`);
      socket.join(`session:${socket.data.familyId}`);
      for (const membership of memberships)
        await socket.join(`conversation:${membership.roomId}`);
      // A revocation that landed between the final read and the join must still be caught.
      const postJoin = await prisma.session.findUnique({
        where: { id: socket.data.sessionId },
        select: { revokedAt: true, expiresAt: true },
      });
      if (
        !postJoin ||
        postJoin.revokedAt ||
        postJoin.expiresAt <= new Date() ||
        Date.now() >= socket.data.expiresAt
      ) {
        socket.disconnect(true);
        return;
      }
      socket.data.validated = true;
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
      console.error("sync:heads failed", error);
      ack({
        error: {
          code: "INTERNAL_ERROR",
          message: "동기화 정보를 불러오지 못했습니다",
        },
      });
    }
  }

  async function handleSend(
    socket: RealtimeSocket,
    payload: unknown,
    ack: unknown,
  ): Promise<void> {
    if (typeof ack !== "function") return;
    // D1: one token per send for every socket of the user; checked before any work is done.
    const limit = messageSendLimiter.consume(socket.data.userId);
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
      if (Date.now() >= socket.data.expiresAt) {
        ack({
          error: {
            code: "INVALID_SESSION",
            message: "세션이 만료되었습니다",
          },
        });
        socket.disconnect(true);
        return;
      }
      const session = await prisma.session.findUnique({
        where: { id: socket.data.sessionId },
        select: { revokedAt: true, expiresAt: true },
      });
      if (!session || session.revokedAt || session.expiresAt <= new Date()) {
        ack({
          error: {
            code: "INVALID_SESSION",
            message: "세션이 만료되었습니다",
          },
        });
        socket.disconnect(true);
        return;
      }
      const membership = await prisma.roomMember.findUnique({
        where: {
          roomId_userId: {
            roomId: parsed.data.roomId,
            userId: socket.data.userId,
          },
        },
        select: { roomId: true },
      });
      if (!membership) {
        ack({
          error: {
            code: "ROOM_FORBIDDEN",
            message: "대화방 참여자만 메시지를 보낼 수 있습니다",
          },
        });
        return;
      }
      // The session is re-validated inside the write transaction, so a revocation that
      // lands after the pre-check rolls the row back instead of persisting a dead session's message.
      // The key row and the room sequence are written in the same transaction as the message
      // (B1). A repeated clientId returns the stored row, which is acked and broadcast again so a
      // sender retry also reaches receivers that missed the first broadcast.
      const { message } = await saveMessage(
        {
          roomId: membership.roomId,
          senderId: socket.data.userId,
          text: parsed.data.text,
          clientId: parsed.data.clientId,
        },
        async (tx) => {
          const fresh = await tx.session.findUnique({
            where: { id: socket.data.sessionId },
            select: { revokedAt: true, expiresAt: true },
          });
          if (!fresh || fresh.revokedAt || fresh.expiresAt <= new Date())
            throw new SessionRevokedError();
        },
      );
      const result: ChatMessage = {
        ...message,
        createdAt: message.createdAt.toISOString(),
        ...(parsed.data.clientId ? { clientId: parsed.data.clientId } : {}),
      };
      try {
        await broadcast(message.roomId, result);
      } catch (error) {
        // The row is stored, so the sender gets a successful ack. Receivers recover through the
        // seq gap check, the periodic sync:heads comparison, or the sender's idempotent resend (B1).
        console.error("message broadcast failed", error);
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
      ack({
        error: {
          code: "INTERNAL_ERROR",
          message: "메시지를 전송하지 못했습니다",
        },
      });
    }
  }

  async function broadcast(roomId: string, result: ChatMessage): Promise<void> {
    await options.onBeforeBroadcast?.(result);
    // Filter recipients at broadcast time so a socket that joined with a stale validation
    // result (or was revoked after joining) does not receive the message (F01).
    // Two layers share one boundary here: the batch DB snapshot below filters sessions
    // revoked before the read, and the in-process revocation registry — marked synchronously
    // before the revoking write commits — is consulted in the same synchronous emit loop,
    // so a revocation decided after the snapshot was taken is still honored (F01).
    const targets = await io.in(`conversation:${roomId}`).fetchSockets();
    const now = Date.now();
    const candidates = targets.filter(
      (target) => target.data.validated && now < target.data.expiresAt,
    );
    const sessionIds = candidates.map((target) => target.data.sessionId);
    const sessions = await prisma.session.findMany({
      where: { id: { in: sessionIds } },
      select: { id: true, revokedAt: true, expiresAt: true },
    });
    const validSessions = new Map(
      sessions
        .filter(
          (session) => !session.revokedAt && session.expiresAt > new Date(),
        )
        .map((session) => [session.id, session]),
    );
    for (const target of candidates) {
      if (
        !validSessions.has(target.data.sessionId) ||
        isFamilyRevoked(target.data.familyId)
      ) {
        target.disconnect(true);
        continue;
      }
      target.emit("message:new", result);
    }
  }
  return io;
}
