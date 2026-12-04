import { createHash, createHmac, randomBytes } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { prisma } from "./db.js";
import { env } from "./env.js";
import { getRealtimeServer } from "./realtime.js";

const key = new TextEncoder().encode(env.JWT_SECRET);
export const issuer = env.JWT_ISSUER;
export const audience = env.JWT_AUDIENCE;
export const accessLifetimeSeconds = 15 * 60;
export const refreshLifetimeMs = 7 * 24 * 60 * 60 * 1000;
// A1 grace window: an already-rotated refresh token may be presented again this long after
// its rotation committed, while its successor is still unused.
export const graceWindowMs = 120_000;
// Caps that stop the window from becoming a standing replay allowance: reuses of one token,
// and consecutive rotations of one family that needed the grace path.
export const maxGraceUsesPerToken = 5;
export const maxGraceStreak = 3;

// In-process registry of session families revoked by this process (F01). A family is marked
// synchronously at the moment revocation is decided — BEFORE the async DB write that records
// it — so a broadcast continuation that runs after the revocation flow began observes the
// revocation without an async gap. The DB stays authoritative across restarts; this registry
// only closes the check/send race within a single process lifetime.
// A committed revocation is recorded as a single boolean per family — one constant entry
// regardless of how many revoke requests succeed afterwards (N09). A boolean alone is not
// enough while attempts can still roll back: if attempt B commits its revocation and a
// slower attempt A had marked the same family, A's rollback must not erase the record of
// B's committed revocation, or a held stale batch could still be delivered (F01
// mark-overwrite race). An entry therefore keeps the count of outstanding in-flight
// attempts alongside the committed flag, and disappears only when no committed revocation
// remains and every in-flight attempt has rolled back.
type RevocationMark = {
  committed: boolean;
  pending: number;
  committedAt: number;
};
const revokedFamilies = new Map<string, RevocationMark>();
// Tracks marks made by attempts that are still inside their DB write, so a failed attempt
// rolls back only marks it still owns (F01 unmark-ownership race).
const pendingMarks = new Map<symbol, string>();
let lastRegistrySweep = 0;

export function markFamilyRevoked(familyId: string): symbol {
  const owner = Symbol(familyId);
  const existing = revokedFamilies.get(familyId);
  if (existing) {
    existing.pending += 1;
  } else {
    revokedFamilies.set(familyId, {
      committed: false,
      pending: 1,
      committedAt: 0,
    });
  }
  // E1: every socket of the family stops receiving broadcasts from this synchronous moment,
  // the instant the revocation is decided and BEFORE the recording write. The in-memory adapter
  // joins rooms synchronously, so a later emit in the same tick cannot slip past it.
  // Moving to an asynchronous Redis adapter requires the H1 redesign.
  getRealtimeServer()?.in(`session:${familyId}`).socketsJoin("revoked");
  pendingMarks.set(owner, familyId);
  const now = Date.now();
  if (now - lastRegistrySweep < 60_000) return owner;
  lastRegistrySweep = now;
  // Entries become useless once the family's absolute expiry has passed; bound the map.
  // `pending` marks are at most one per in-flight request, so only `committed` entries
  // need their age swept — and a fresh mark must not push that sweep back (N09).
  for (const [id, mark] of revokedFamilies)
    if (mark.committed && now - mark.committedAt > refreshLifetimeMs)
      revokedFamilies.delete(id);
  return owner;
}

// Records that the revoking attempt's DB write committed. From this point the family is
// remembered revoked with a constant-size entry; the attempt's own rollback token is
// released because a committed revocation never rolls back (F01, N09).
export function commitFamilyRevoked(familyId: string, owner: symbol): void {
  if (!pendingMarks.delete(owner)) return;
  const mark = revokedFamilies.get(familyId);
  if (!mark) return;
  if (!mark.committed) {
    mark.committed = true;
    mark.committedAt = Date.now();
  }
  mark.pending -= 1;
}

// Rolls back an in-memory mark when the DB write meant to record it failed, so a family the
// DB still considers valid is not left disconnected until process restart (availability).
// Only the attempt's own mark is removed; the entry survives while a committed revocation
// or another in-flight attempt still holds it (F01).
export function unmarkFamilyRevoked(familyId: string, owner: symbol): void {
  if (!pendingMarks.delete(owner)) return;
  const mark = revokedFamilies.get(familyId);
  if (!mark) return;
  mark.pending -= 1;
  if (!mark.committed && mark.pending <= 0) {
    // No revocation of this family survived after all: let its sockets receive again (E1).
    revokedFamilies.delete(familyId);
    getRealtimeServer()?.in(`session:${familyId}`).socketsLeave("revoked");
  }
}

export function isFamilyRevoked(familyId: string): boolean {
  return revokedFamilies.has(familyId);
}

export type AccessClaims = { userId: string; sessionId: string };
// `expiresAt` is the exact expiry of the signed token (whole seconds), so clients schedule
// their refresh from it instead of guessing a fixed delay (A2). The socket layer reads the
// same value instead of re-parsing the JWT payload itself (B3).
export type IssuedAccessToken = { accessToken: string; expiresAt: string };
export async function issueAccessToken(
  userId: string,
  sessionId: string,
): Promise<IssuedAccessToken> {
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = issuedAt + accessLifetimeSeconds;
  const accessToken = await new SignJWT({ sid: sessionId })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt(issuedAt)
    .setExpirationTime(expiresAt)
    .sign(key);
  return { accessToken, expiresAt: new Date(expiresAt * 1000).toISOString() };
}

export type VerifiedAccessToken = AccessClaims & {
  // Milliseconds since epoch, straight from the verified `exp` claim (B3).
  expiresAt: number;
};
export async function verifyAccessToken(
  token: string,
): Promise<VerifiedAccessToken> {
  const { payload, protectedHeader } = await jwtVerify(token, key, {
    algorithms: ["HS256"],
    issuer,
    audience,
  });
  if (
    protectedHeader.alg !== "HS256" ||
    typeof payload.sub !== "string" ||
    typeof payload.sid !== "string" ||
    typeof payload.exp !== "number"
  )
    throw new Error("Invalid access token claims");
  return {
    userId: payload.sub,
    sessionId: payload.sid,
    expiresAt: payload.exp * 1000,
  };
}

const hashToken = (token: string): string =>
  createHash("sha256").update(token).digest("hex");
// The follow-up token is derived from the presented one instead of being random, so a grace
// request that arrives with the old token can recompute exactly the same follow-up without the
// server storing it (A1). ":" cannot occur in base64url, so the concatenation is unambiguous.
function deriveRefreshToken(refreshToken: string, familyId: string): string {
  return createHmac("sha256", env.REFRESH_DERIVE_KEY)
    .update(`${refreshToken}:${familyId}`)
    .digest("base64url");
}

export async function createSession(
  userId: string,
): Promise<{ sessionId: string; refreshToken: string } & IssuedAccessToken> {
  const sessionId = randomBytes(24).toString("base64url");
  const refreshToken = randomBytes(48).toString("base64url");
  await prisma.session.create({
    data: {
      id: sessionId,
      familyId: sessionId,
      userId,
      refreshHash: hashToken(refreshToken),
      expiresAt: new Date(Date.now() + refreshLifetimeMs),
    },
  });
  return {
    sessionId,
    refreshToken,
    ...(await issueAccessToken(userId, sessionId)),
  };
}

export type RefreshResult =
  | ({
      status: "ok";
      refreshToken: string;
      familyId: string;
      // True when the presented token had already been rotated and the answer was replayed
      // from the grace window instead of coming from a fresh rotation.
      grace: boolean;
    } & IssuedAccessToken)
  | { status: "invalid"; revokedFamilyId: string | null }
  | { status: "reused"; revokedFamilyId: string };
// What the transaction decides. The access token is signed only after it has committed: the
// better-sqlite3 adapter serializes transaction starts but runs queries issued outside a
// transaction on the same connection at once, so every real asynchronous wait inside the
// transaction (WebCrypto signing) would let unrelated writes join it and be rolled back with it.
type Rotation =
  | {
      status: "ok";
      refreshToken: string;
      familyId: string;
      grace: boolean;
      userId: string;
      tokenSessionId: string;
    }
  | Exclude<RefreshResult, { status: "ok" }>;
export async function rotateSession(
  refreshToken: string,
): Promise<RefreshResult> {
  const refreshHash = hashToken(refreshToken);
  const replacementId = randomBytes(24).toString("base64url");
  // Families marked during this attempt, with the owner token of each mark, so a failed
  // transaction rolls back only marks it still owns (F01 unmark-ownership race).
  const markedFamilies: { familyId: string; owner: symbol }[] = [];
  const mark = (familyId: string): void => {
    // Mark BEFORE the recording write: any broadcast continuation that runs from this
    // synchronous point on observes the revocation, closing the commit/teardown gap (F01).
    const owner = markFamilyRevoked(familyId);
    markedFamilies.push({ familyId, owner });
  };
  let rotation: Rotation;
  try {
    rotation = await prisma.$transaction(async (tx): Promise<Rotation> => {
      const now = new Date();
      const revokeFamily = async (
        familyId: string,
        status: "invalid" | "reused",
      ): Promise<Rotation> => {
        mark(familyId);
        await tx.session.updateMany({
          where: { familyId, revokedAt: null },
          data: { revokedAt: now },
        });
        return { status, revokedFamilyId: familyId };
      };
      let session = await tx.session.findUnique({ where: { refreshHash } });
      if (!session) return { status: "invalid", revokedFamilyId: null };
      const { familyId } = session;
      // Revocation is decided before any grace logic, so a logged-out or revoked family
      // can never be revived by the window (A1).
      if (session.revokedAt) return revokeFamily(familyId, "reused");
      if (session.expiresAt <= now) return revokeFamily(familyId, "invalid");
      // The follow-up token is a pure function of the presented token, so the first request
      // and every grace replay hand out the very same cookie.
      const followUp = deriveRefreshToken(refreshToken, familyId);
      if (!session.usedAt) {
        // Of all concurrent requests with the same token exactly one matches this
        // conditional update; SQLite serializes the writers, and the losers fall through to
        // the grace path below on a fresh read.
        const claimed = await tx.session.updateMany({
          where: { id: session.id, usedAt: null, revokedAt: null },
          data: { usedAt: now, replacedById: replacementId },
        });
        if (claimed.count === 1) {
          await tx.session.create({
            data: {
              id: replacementId,
              familyId,
              userId: session.userId,
              refreshHash: hashToken(followUp),
              expiresAt: session.expiresAt,
            },
          });
          return {
            status: "ok",
            refreshToken: followUp,
            familyId,
            grace: false,
            userId: session.userId,
            tokenSessionId: replacementId,
          };
        }
        const current = await tx.session.findUnique({
          where: { id: session.id },
        });
        if (!current || current.revokedAt || !current.usedAt)
          return revokeFamily(familyId, "reused");
        session = current;
      }
      // Grace path: the token was rotated before. It is honoured only shortly after that
      // rotation, only while its direct successor is unused and alive, and only within the
      // reuse caps. Anything else is indistinguishable from theft and revokes the family.
      if (
        !session.usedAt ||
        !session.replacedById ||
        now.getTime() - session.usedAt.getTime() > graceWindowMs
      )
        return revokeFamily(familyId, "reused");
      const successor = await tx.session.findUnique({
        where: { id: session.replacedById },
      });
      // graceStreak counts the consecutive earlier rotations of this family that needed the
      // grace path; using it here makes this rotation one more.
      const streak = session.graceStreak + 1;
      if (
        !successor ||
        successor.revokedAt ||
        successor.usedAt ||
        successor.refreshHash !== hashToken(followUp) ||
        streak >= maxGraceStreak
      )
        return revokeFamily(familyId, "reused");
      const counted = await tx.session.updateMany({
        where: { id: session.id, graceUses: { lt: maxGraceUsesPerToken } },
        data: { graceUses: { increment: 1 } },
      });
      if (counted.count !== 1) return revokeFamily(familyId, "reused");
      await tx.session.update({
        where: { id: successor.id },
        data: { graceStreak: streak },
      });
      return {
        status: "ok",
        refreshToken: followUp,
        familyId,
        grace: true,
        userId: session.userId,
        tokenSessionId: successor.id,
      };
    });
    // The transaction committed: convert every mark of this attempt into a constant
    // committed record so later revocations of the same family add no state (N09).
    for (const { familyId, owner } of markedFamilies)
      commitFamilyRevoked(familyId, owner);
  } catch (error) {
    for (const { familyId, owner } of markedFamilies)
      unmarkFamilyRevoked(familyId, owner);
    throw error;
  }
  if (rotation.status !== "ok") return rotation;
  const { userId, tokenSessionId, ...answer } = rotation;
  return { ...answer, ...(await issueAccessToken(userId, tokenSessionId)) };
}

export async function revokeRefreshToken(
  refreshToken: string | undefined,
): Promise<string | null> {
  if (!refreshToken) return null;
  const session = await prisma.session.findUnique({
    where: { refreshHash: hashToken(refreshToken) },
    select: { familyId: true },
  });
  if (!session) return null;
  // Mark before the recording write so an in-flight broadcast observes the logout (F01).
  const owner = markFamilyRevoked(session.familyId);
  try {
    await prisma.session.updateMany({
      where: { familyId: session.familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  } catch (error) {
    unmarkFamilyRevoked(session.familyId, owner);
    throw error;
  }
  commitFamilyRevoked(session.familyId, owner);
  return session.familyId;
}

// Identifies the session family a refresh cookie belongs to (D1 rate-limit key); a rotated or
// revoked token still resolves, an unknown one yields null.
export async function findRefreshFamilyId(
  refreshToken: string,
): Promise<string | null> {
  const session = await prisma.session.findUnique({
    where: { refreshHash: hashToken(refreshToken) },
    select: { familyId: true },
  });
  return session?.familyId ?? null;
}

// C6: rows are kept for a day past their expiry. Every row of a family inherits the expiry of
// the session it was rotated from, so a family ages out together; the A1 grace window (120 s)
// and reuse detection only matter for tokens that can still be presented, and an expired token
// is rejected before either is consulted. Session.replacedById is a plain column, not a
// foreign key, so deleting in any order cannot violate a constraint.
// The delete runs in its own transaction on purpose: the better-sqlite3 adapter executes a
// query issued outside a transaction on the same connection as any open interactive
// transaction, so a bare deleteMany issued while one is open would be rolled back with it.
// Starting a transaction goes through the adapter's mutex and waits for the open one to end.
export const expiredSessionRetentionMs = 24 * 60 * 60 * 1000;
export async function purgeExpiredSessions(
  now: Date = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - expiredSessionRetentionMs);
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.session.deleteMany({
      where: { expiresAt: { lt: cutoff } },
    });
    return count;
  });
}
