import { rateLimitMessage } from "./rateLimitMessage";

// F5: the one place that turns what went wrong into text for the user. Server errors arrive as
// `{ error: { code, message } }` (api-spec.md, "오류 코드"); screens branch on `code`, never on the
// server's wording, and show the sentence below.
const codeMessages: Record<string, string> = {
  INVALID_INPUT: "입력한 내용을 확인해 주세요",
  INVALID_CURSOR: "목록 위치가 올바르지 않습니다. 새로 불러와 주세요",
  UNAUTHENTICATED: "로그인이 필요합니다. 다시 로그인해 주세요",
  INVALID_CREDENTIALS: "사용자명 또는 비밀번호가 올바르지 않습니다",
  INVALID_SESSION: "로그인 세션이 만료되었습니다. 다시 로그인해 주세요",
  SESSION_REUSED: "로그인 세션이 만료되었습니다. 다시 로그인해 주세요",
  USERNAME_TAKEN: "이미 사용 중인 사용자명입니다",
  ROOM_NOT_FOUND: "대화방을 찾을 수 없습니다. 삭제되었을 수 있어요",
  ROOM_FORBIDDEN: "대화방에 참여한 사람만 이용할 수 있습니다",
  ROOM_OWNER_ONLY: "방 소유자만 할 수 있는 작업입니다",
  RATE_LIMITED: "요청이 너무 많습니다. 잠시 뒤에 다시 시도해 주세요",
  CLIENT_ID_CONFLICT:
    "같은 메시지가 이미 사용되었습니다. 새 메시지로 보내 주세요",
  SESSION_SETUP_PENDING:
    "연결을 준비하는 중입니다. 잠시 뒤에 다시 시도해 주세요",
  INTERNAL_ERROR: "서버에 문제가 생겼습니다. 잠시 뒤에 다시 시도해 주세요",
  // Client-side causes, not sent by the server.
  NETWORK_ERROR:
    "네트워크에 연결할 수 없습니다. 연결을 확인하고 다시 시도해 주세요",
  TIMEOUT: "응답이 늦어지고 있습니다. 잠시 뒤에 다시 시도해 주세요",
  REFRESH_UNAVAILABLE:
    "로그인 상태를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요",
  UNKNOWN: "요청을 완료하지 못했습니다. 잠시 뒤에 다시 시도해 주세요",
};

export function messageForCode(code: string | null | undefined): string {
  return (code && codeMessages[code]) || codeMessages.UNKNOWN!;
}

// A failed request, already carrying its user-facing sentence. `code` is the server's error code
// (or one of the client-side causes above); `status` is the HTTP status (0 when none was seen).
export class ApiRequestError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number, message = messageForCode(code)) {
    super(message);
    this.name = "ApiRequestError";
    this.code = code;
    this.status = status;
  }
}

function statusFallbackCode(status: number): string {
  if (status === 400) return "INVALID_INPUT";
  if (status === 401) return "UNAUTHENTICATED";
  if (status === 429) return "RATE_LIMITED";
  return status >= 500 ? "INTERNAL_ERROR" : "UNKNOWN";
}

// Reads the error code out of a non-ok response. A body that is not the documented envelope (a
// proxy's 502 page, an empty body) falls back to a code derived from the status.
export async function errorCodeOf(response: Response): Promise<string> {
  try {
    const body: unknown = await response.json();
    if (typeof body === "object" && body !== null && "error" in body) {
      const { error } = body;
      if (typeof error === "object" && error !== null && "code" in error) {
        const { code } = error;
        if (typeof code === "string" && code) return code;
      }
    }
  } catch {
    // Not JSON.
  }
  return statusFallbackCode(response.status);
}

// Builds the error for a non-ok response. 429 keeps the server's wait time (`Retry-After`).
export async function requestError(
  response: Response,
): Promise<ApiRequestError> {
  const code = await errorCodeOf(response);
  const limited = rateLimitMessage(response);
  return new ApiRequestError(
    code,
    response.status,
    limited ?? messageForCode(code),
  );
}

// The sentence for anything a request can throw: an ApiRequestError, a network failure (`fetch`
// rejects with a TypeError), or a timeout (`AbortSignal.timeout` rejects with a TimeoutError).
export function errorMessage(error: unknown): string {
  if (error instanceof ApiRequestError) return error.message;
  if (
    error instanceof DOMException &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  )
    return messageForCode("TIMEOUT");
  if (error instanceof TypeError) return messageForCode("NETWORK_ERROR");
  return messageForCode("UNKNOWN");
}

export function errorCode(error: unknown): string | null {
  return error instanceof ApiRequestError ? error.code : null;
}
