import pino from "pino";
import { env } from "./env.js";
import type { MetricsSnapshot } from "./metrics.js";

// G3: one structured JSON logger for the whole API. Every line is `{level, time, event, ...}`;
// `event` is a dotted name (`http.request`, `socket.connect`, ...) so logs can be filtered
// without parsing messages.
//
// Privacy contract. Safety does not come from scrubbing strings afterwards (no filter can tell
// message text from a harmless word); it comes from what is allowed in at all:
// - the API takes an event name and flat scalar fields, so an Error, a request, a socket or any
//   other object cannot be handed over by accident;
// - callers pass only values they chose themselves (constants, counts, server-generated ids,
//   codes from the allow-lists in lib/codes.ts, `errorFields(error)` for failures) and never a
//   message, token, cookie, password, username, address, header, URL or client-supplied id;
// - `redact` below is only a backstop for well-known field names.
export type LogFields = Readonly<
  Record<string, string | number | boolean | null | undefined>
>;
export type LogLevel = "debug" | "info" | "warn" | "error" | "fatal";

const redactedPaths = [
  "authorization",
  "cookie",
  "set-cookie",
  "password",
  "token",
  "accessToken",
  "refreshToken",
  "text",
];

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

const base = pino(
  {
    level: env.LOG_LEVEL ?? defaultLevel,
    base: undefined,
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    redact: { paths: redactedPaths, censor: "[redacted]" },
  },
  destination,
);

export type Logger = Record<
  LogLevel,
  (event: string, fields?: LogFields) => void
> & {
  level: string;
  // The one nested payload the logger takes: a metrics snapshot (numbers and fixed names only).
  metrics(snapshot: MetricsSnapshot): void;
};

export const logger: Logger = {
  get level() {
    return base.level;
  },
  set level(value: string) {
    base.level = value;
  },
  debug: (event, fields) => base.debug({ ...fields, event }),
  info: (event, fields) => base.info({ ...fields, event }),
  warn: (event, fields) => base.warn({ ...fields, event }),
  error: (event, fields) => base.error({ ...fields, event }),
  fatal: (event, fields) => base.fatal({ ...fields, event }),
  metrics: (snapshot) => base.info({ ...snapshot, event: "metrics" }),
};
