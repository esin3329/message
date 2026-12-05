import "dotenv/config";
import { z } from "zod";

const bytes = (min: number) => (value: string) =>
  Buffer.byteLength(value) >= min;
const flag = z.enum(["true", "false"]).transform((value) => value === "true");

const schema = z.object({
  // Any `file:` URL is accepted so tests and deployments can point at their own SQLite file.
  DATABASE_URL: z
    .string()
    .refine((value) => value.startsWith("file:"), "must use the file: scheme"),
  JWT_SECRET: z.string().refine(bytes(32), "must contain at least 32 bytes"),
  JWT_ISSUER: z.string().min(1).default("message-api"),
  JWT_AUDIENCE: z.string().min(1).default("message-web"),
  // Derives the follow-up refresh token inside the grace window (A1); never stored.
  REFRESH_DERIVE_KEY: z
    .string()
    .refine(bytes(32), "must contain at least 32 bytes"),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  // Comma separated list of exact origins (scheme, host, port) allowed by CORS and Socket.IO.
  CORS_ORIGINS: z
    .string()
    .default("http://localhost:5173")
    .transform((value) =>
      value
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean),
    )
    .refine((origins) => origins.length > 0, "must list at least one origin"),
  // Browsers only store Secure cookies over HTTPS (localhost excepted); allow plain HTTP hosts.
  COOKIE_SECURE: flag.default(true),
  // D4: security headers. CSP starts as report-only and is switched to enforce once clean.
  CSP_MODE: z.enum(["report-only", "enforce"]).default("report-only"),
  HSTS_MAX_AGE: z.coerce.number().int().min(0).default(31_536_000),
  // G3: log level (pino names); unset means "info", or "silent" under NODE_ENV=test.
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .optional(),
  // G3: how long a graceful shutdown waits for sockets and requests before it forces them closed.
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(0).default(10_000),
  // G3: interval of the `metrics` log line in milliseconds; 0 turns it off.
  METRICS_LOG_INTERVAL_MS: z.coerce.number().int().min(0).default(60_000),
  // E3: field Web Vitals intake (POST /api/web-vitals). Off unless an operator turns it on; while
  // off the route answers 404 like any unknown path and nothing is recorded.
  WEB_VITALS_ENABLED: flag.default(false),
  // E3: upper bound on accepted batches per minute for the whole process. Excess batches get 429
  // and are counted in web_vitals.batches{result=rate_limited}.
  WEB_VITALS_MAX_BATCHES_PER_MINUTE: z.coerce
    .number()
    .int()
    .min(1)
    .max(100_000)
    .default(600),
});

export type Env = z.infer<typeof schema>;

function load(source: NodeJS.ProcessEnv): Env {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  return parsed.data;
}

export const env = load(process.env);

// The README's default database is apps/api/dev.db. Pointing elsewhere is legitimate
// (tests, deployments), so only warn during development.
if (process.env.NODE_ENV !== "production" && process.env.NODE_ENV !== "test") {
  const databasePath = env.DATABASE_URL.replaceAll("\\", "/");
  if (!/\/dev\.db$/.test(databasePath))
    console.warn(`DATABASE_URL does not point at dev.db: ${env.DATABASE_URL}`);
}
