import { Prisma } from "../generated/prisma/client.js";

// G3: what a log line may say about a failure. An error's message, stack, name and arbitrary
// properties can carry anything (message text and usernames inside Prisma messages, SQL, file
// paths, tokens), and no string filter can tell which. So none of it is ever logged. A failure
// is reduced to a class chosen by this module (a constant from the list below) and, only when it
// has exactly the shape of a driver or system code, that code.
export type ErrorKind =
  | "prisma_known"
  | "prisma_validation"
  | "prisma_initialization"
  | "prisma_other"
  | "database_driver"
  | "token_invalid"
  | "type_error"
  | "range_error"
  | "syntax_error"
  | "error"
  | "non_error";

export type ErrorFields = { errorKind: ErrorKind; errorCode?: string };

// Prisma error codes (P2002), SQLite result codes (SQLITE_BUSY) and Node system or API codes
// (ECONNRESET, ERR_INVALID_ARG_TYPE). Anything else in `code` is dropped, not echoed.
const codeShape =
  /^(P\d{4}|SQLITE_[A-Z0-9_]{1,40}|E[A-Z]{2,15}|ERR_[A-Z0-9_]{1,40})$/;

function kindOf(error: Error): ErrorKind {
  if (error instanceof Prisma.PrismaClientKnownRequestError)
    return "prisma_known";
  if (error instanceof Prisma.PrismaClientValidationError)
    return "prisma_validation";
  if (error instanceof Prisma.PrismaClientInitializationError)
    return "prisma_initialization";
  if (
    error instanceof Prisma.PrismaClientUnknownRequestError ||
    error instanceof Prisma.PrismaClientRustPanicError
  )
    return "prisma_other";
  // The driver adapter and better-sqlite3 do not export a class that is safe to import here;
  // their constructor names are compared, and the answer is our own constant either way.
  if (
    error.name === "DriverAdapterError" ||
    error.name === "SqliteError" ||
    error.constructor.name === "DriverAdapterError"
  )
    return "database_driver";
  if (/^(JWT|JWS|JWE|JOSE)/.test(error.name)) return "token_invalid";
  if (error instanceof TypeError) return "type_error";
  if (error instanceof RangeError) return "range_error";
  if (error instanceof SyntaxError) return "syntax_error";
  return "error";
}

export function errorFields(error: unknown): ErrorFields {
  if (!(error instanceof Error)) return { errorKind: "non_error" };
  const errorKind = kindOf(error);
  const code = "code" in error ? error.code : undefined;
  return typeof code === "string" && codeShape.test(code)
    ? { errorKind, errorCode: code }
    : { errorKind };
}
