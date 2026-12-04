import pino from "pino";
import { env } from "./env.js";

// G3: one structured JSON logger for the whole API. Every line is `{level, time, event, ...}`;
// `event` is a dotted name (`http.request`, `socket.connect`, ...) so logs can be filtered
// without parsing messages. Callers log through this module-level instance and pass context as
// fields; do not cache `logger.child(...)` at import time, because a child keeps the level it
// was created with and would ignore later `logger.level` changes.
//
// Privacy contract: message text, tokens, cookies, passwords and credentials never go into a
// log field. Callers must not pass them; `redact` below is the second line of defence for the
// well-known field names, not a license to log request or message objects wholesale.
export const redactedPaths = [
  "authorization",
  "cookie",
  "set-cookie",
  "password",
  "token",
  "accessToken",
  "refreshToken",
  "text",
  "*.authorization",
  "*.cookie",
  "*.set-cookie",
  "*.password",
  "*.token",
  "*.accessToken",
  "*.refreshToken",
  "*.text",
  'req.headers["authorization"]',
  'req.headers["cookie"]',
  'res.headers["set-cookie"]',
] as const;

export type LogSink = (line: string) => void;

// Test seam (same pattern as setRealtimeServer): tests capture the lines the logger would write
// and read them back as JSON. Production leaves the default, which writes to stdout.
let sink: LogSink | undefined;
export function setLogSink(next: LogSink | undefined): void {
  sink = next;
}

const destination = {
  write(line: string): void {
    if (sink) sink(line);
    else process.stdout.write(line);
  },
};

// Tests stay quiet unless a test raises the level itself.
const defaultLevel = process.env.NODE_ENV === "test" ? "silent" : "info";

// Prisma validation and query errors embed the offending arguments (a message's text, a
// username) after the first line of their message, and `stack` repeats the whole message. For
// those only the first line is kept and the stack is dropped.
const prismaErrorPrefix = "PrismaClient";

export function serializeError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { type: typeof error };
  const code = "code" in error ? error.code : undefined;
  const fromPrisma = error.name.startsWith(prismaErrorPrefix);
  return {
    type: error.name,
    message: fromPrisma
      ? (error.message.split("\n").find((line) => line.trim() !== "") ?? "")
      : error.message,
    ...(typeof code === "string" || typeof code === "number" ? { code } : {}),
    ...(fromPrisma ? {} : { stack: error.stack }),
  };
}

export const logger = pino(
  {
    level: env.LOG_LEVEL ?? defaultLevel,
    base: undefined,
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    redact: { paths: [...redactedPaths], censor: "[redacted]" },
    serializers: { err: serializeError },
    // pino copies `err.message` into `msg` when a line has an `err` field and no message, which
    // would bypass serializeError. Give those lines their event name as the message instead.
    hooks: {
      logMethod(args, method) {
        const [fields] = args;
        if (
          args.length === 1 &&
          typeof fields === "object" &&
          fields !== null &&
          "err" in fields
        ) {
          const event = "event" in fields ? fields.event : undefined;
          method.apply(this, [fields, typeof event === "string" ? event : ""]);
          return;
        }
        method.apply(this, args);
      },
    },
  },
  destination,
);
