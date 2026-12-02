import type { Server as HttpServer } from "node:http";
import { Server, type Socket } from "socket.io";
import { z } from "zod";
import { prisma } from "../lib/db.js";
import {
  isFamilyRevoked,
  verifyAccessToken,
  type VerifiedAccessToken,
} from "../lib/session.js";
import { allowedOrigins } from "../lib/constants.js";
import { messageSendLimiter } from "../lib/rateLimit.js";
import {
  ClientIdConflictError,
  listRoomHeads,
  saveMessage,
} from "../services/room.service.js";
import type {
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
// B3: the presented token does not belong to this connection's user and family, or its session
// is not alive. The socket is disconnected after the error ack.
class AuthRefreshRejectedError extends Error {}

// E1: exclusion rooms replace the per-recipient checks the broadcast used to do. All three are
// maintained synchronously — joins and leaves on the in-memory adapter need no await — so a
// decision and the emit that must honor it cannot interleave (same guarantee the old checks gave).
const pendingRoom = "pending";
const revokedRoom = "revoked";
// A socket sits in `exp:<floor(expiresAt / 10s)>`. Every bucket whose start time has passed is
// excluded, so a socket stops receiving up to 10s before its actual expiry (the safe direction)
// and never receives anything after it, even if the disconnect timer is late.
const expiryBucketMs = 10_000;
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
  const expiryTimers = new WeakMap<RealtimeSocket, ReturnType<typeof setTimeout>>();
  const bucketOf = (expiresAt: number): number =>
    Math.floor(expiresAt / expiryBucketMs);

  function joinExpiryBucket(socket: RealtimeSocket, expiresAt: number): void {
    const bucket = bucketOf(expiresAt);
    socket.data.expiresAt = expiresAt;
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
      Math.max(0, socket.data.expiresAt - Date.now()),
    );
    timer.unref();
    expiryTimers.set(socket, timer);
  }

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth.token;
      if (typeof token !== "string") throw new Error("Missing token");
      // verifyAccessToken returns the verified `exp` (B3); the payload is never re-parsed here.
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
      if (claims.expiresAt <= Date.now())
        throw new Error("Expired access token");
      socket.data = {
        userId: claims.userId,
        sessionId: claims.sessionId,
        familyId: session.familyId,
        expiresAt: claims.expiresAt,
        validated: false,
      };
      next();
    } catch {
      next(new Error("unauthorized"));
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
      void handleSend(socket, payload, ack);
    });
    socket.on("sync:heads", (ack) => {
      void handleSyncHeads(socket, ack);
    });
    // B3: the client swaps the access token of a live connection instead of reconnecting.
    socket.on("auth:refresh", (payload, ack) => {
      void handleAuthRefresh(socket, payload, ack);
    });
    socket.on("disconnect", () => {
      clearTimeout(expiryTimers.get(socket));
      forgetExpiryBucket(socket);
    });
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
        where: { userId: socket.data.userId, room: { deletedAt: null } },
        select: {
          roomId: true,
          room: { select: { lastSeq: true } },
        },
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
        Date.now() >= socket.data.expiresAt ||
        isFamilyRevoked(socket.data.familyId)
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
        Date.now() >= socket.data.expiresAt ||
        isFamilyRevoked(socket.data.familyId)
      ) {
        socket.disconnect(true);
        return;
      }
      // E1/B2: leaving the pending room, becoming validated, and announcing the room heads are
      // one synchronous step, so the first broadcast the socket can receive is already after
      // `session:ready` and the client can anchor its incremental sync on it.
      socket.leave(pendingRoom);
      socket.data.validated = true;
      socket.emit("session:ready", {
        rooms: memberships.map(({ roomId, room }) => ({
          roomId,
          lastSeq: room.lastSeq,
        })),
      });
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

  // B3: re-authenticates a live connection. Order per the design: verify the new token, await the
  // DB confirmation (alive session, same user and family), then — in one synchronous section —
  // re-check the revocation registry and swap sessionId, expiresAt, and the expiry bucket.
  // Anything else keeps the socket on its old, still-valid credentials or disconnects it.
  async function handleAuthRefresh(
    socket: RealtimeSocket,
    payload: unknown,
    ack: unknown,
  ): Promise<void> {
    // A test may omit the ack callback; the swap still happens and the socket is dropped.
    const answer: (result: AuthRefreshResult | {
      error: { code: string; message: string };
    }) => void =
      typeof ack === "function"
        ? (ack as (result: AuthRefreshResult | {
            error: { code: string; message: string };
          }) => void)
        : () => undefined;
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
        session.expiresAt <= new Date()
      )
        throw new AuthRefreshRejectedError();
      // Same synchronous section as the swap: a revocation decided by now must not be overwritten.
      if (isFamilyRevoked(socket.data.familyId))
        throw new AuthRefreshRejectedError();
      socket.data.sessionId = claims.sessionId;
      forgetExpiryBucket(socket);
      joinExpiryBucket(socket, claims.expiresAt);
      armExpiryTimer(socket);
      answer({ expiresAt: new Date(claims.expiresAt).toISOString() });
    } catch (error) {
      if (!(error instanceof AuthRefreshRejectedError)) {
        console.error("auth:refresh failed", error);
      }
      answer({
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
      // E1: the session and the membership are verified inside the write transaction — the only
      // reads a send does. A revocation or a leave that lands before the write rolls the row back
      // instead of persisting a dead session's message.
      const { message } = await saveMessage(
        {
          roomId: parsed.data.roomId,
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
          const membership = await tx.roomMember.findUnique({
            where: {
              roomId_userId: {
                roomId: parsed.data.roomId,
                userId: socket.data.userId,
              },
            },
            select: { room: { select: { deletedAt: true } } },
          });
          if (!membership || membership.room.deletedAt)
            throw new RoomForbiddenError();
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
      ack({
        error: {
          code: "INTERNAL_ERROR",
          message: "메시지를 전송하지 못했습니다",
        },
      });
    }
  }

  // E1: one room-level emit with exclusion rooms, in a single synchronous section after the
  // transaction commit. `pending` holds sockets whose setup has not finished; `revoked` holds the
  // sockets of families whose revocation was decided (they are disconnected right after); the
  // started expiry buckets hold sockets whose access token already expired. A decision made
  // before this section is always honored; one made after it is "decided after the message".
  function emitNow(roomId: string, result: ChatMessage): void {
    const now = (options.now ?? Date.now)();
    const expiredBuckets: string[] = [];
    for (const bucket of activeBuckets.keys())
      if (bucket * expiryBucketMs <= now)
        expiredBuckets.push(expiryRoom(bucket));
    io.to(`conversation:${roomId}`)
      .except([pendingRoom, revokedRoom, ...expiredBuckets])
      .emit("message:new", result);
  }

  // The test seam may be async; production has no hook, so the emit stays in the caller's
  // synchronous section and a revocation decided before it cannot slip past.
  function broadcast(roomId: string, result: ChatMessage): void | Promise<void> {
    const hook = options.onBeforeBroadcast?.(result);
    if (hook instanceof Promise) return hook.then(() => emitNow(roomId, result));
    emitNow(roomId, result);
  }
  return io;
}
