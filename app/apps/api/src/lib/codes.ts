// G3: closed sets of values that may appear in log fields and metric labels. A value that is not
// in the set is reported as "other", never as itself, so nothing a client controls can reach a
// log line or create a metric series.

// Error codes the API itself answers with (HTTP `error.code` and socket ack `error.code`).
const apiErrorCodes = [
  "CLIENT_ID_CONFLICT",
  "INTERNAL_ERROR",
  "INVALID_CREDENTIALS",
  "INVALID_CURSOR",
  "INVALID_INPUT",
  "INVALID_SESSION",
  "NOT_FOUND",
  "ORIGIN_REJECTED",
  "PAYLOAD_TOO_LARGE",
  "RATE_LIMITED",
  "ROOM_FORBIDDEN",
  "ROOM_NOT_FOUND",
  "ROOM_OWNER_ONLY",
  "SERVICE_UNAVAILABLE",
  "SESSION_REUSED",
  "SESSION_SETUP_PENDING",
  "UNAUTHENTICATED",
  "UNSUPPORTED_MEDIA_TYPE",
  "USERNAME_TAKEN",
] as const;
const apiErrorCodeSet: ReadonlySet<string> = new Set(apiErrorCodes);

export function apiErrorCode(value: unknown): string {
  return typeof value === "string" && apiErrorCodeSet.has(value)
    ? value
    : "other";
}

// Socket.IO's own disconnect reasons.
const disconnectReasons: ReadonlySet<string> = new Set([
  "server namespace disconnect",
  "client namespace disconnect",
  "server shutting down",
  "ping timeout",
  "transport close",
  "transport error",
  "parse error",
  "forced close",
  "forced server close",
  "client error",
]);

export function disconnectReason(value: unknown): string {
  return typeof value === "string" && disconnectReasons.has(value)
    ? value
    : "other";
}

const httpMethods: ReadonlySet<string> = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "HEAD",
]);

export function httpMethod(value: string): string {
  return httpMethods.has(value) ? value : "other";
}

// Why a socket handshake was refused. Chosen by the handshake code, never taken from an error.
export type HandshakeRejection =
  | "missing_token"
  | "invalid_token"
  | "expired_token"
  | "invalid_session"
  | "internal";
