import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { allowedOrigins } from "../lib/constants.js";
import { env } from "../lib/env.js";
import { errorBody } from "../lib/errors.js";
import { checkOrigin } from "../lib/originPolicy.js";
import {
  SlidingWindowLimiter,
  clientAddress,
  tooManyRequests,
} from "../lib/rateLimit.js";
import {
  batchSchema,
  countBatch,
  maxBodyBytes,
  recordBatch,
} from "../lib/webVitals.js";

export type WebVitalsOptions = {
  enabled: boolean;
  // Batches accepted per minute across all clients of this process.
  maxBatchesPerMinute: number;
  allowedOrigins: readonly string[];
};

const minute = 60_000;
// One address may send a batch per 2 seconds on average; a browser flushes far less often.
const perAddressPerMinute = 30;
// Browsers send a CORS-safelisted type so the report never needs a preflight; sendBeacon-style
// `text/plain` is what the web client uses. JSON is accepted for other senders.
const bodyTypes = ["text/plain", "application/json"];

// E3: intake of field performance samples from the browser (docs/web-vitals.md).
// - Off by default: with WEB_VITALS_ENABLED=false every request gets the generic 404, so the
//   endpoint is not even discoverable, and nothing is parsed or recorded.
// - No credentials: the route reads no cookie or Authorization header and never touches the
//   database, a session or a socket. Only a browser from a configured web origin may post.
// - Bounded: body size, samples per batch, batches per address and batches per process are
//   capped, and every outcome is counted in `web_vitals.batches{result}`.
// - Nothing from the body is logged. It is validated against closed enums and ranges
//   (lib/webVitals.ts) and only enters the metrics histograms as bucket counts.
export function createWebVitalsRoute(options: WebVitalsOptions) {
  const perAddress = new SlidingWindowLimiter({
    limit: perAddressPerMinute,
    windowMs: minute,
  });
  const overall = new SlidingWindowLimiter({
    limit: options.maxBatchesPerMinute,
    windowMs: minute,
    maxKeys: 1,
  });
  const notFound = () =>
    errorBody("NOT_FOUND", "요청한 경로를 찾을 수 없습니다");

  return new Hono().post(
    "/",
    async (c, next) => {
      if (!options.enabled) return c.json(notFound(), 404);
      if (
        checkOrigin(
          {
            origin: c.req.header("origin"),
            secFetchSite: c.req.header("sec-fetch-site"),
          },
          options.allowedOrigins,
        ) === "reject"
      ) {
        countBatch("origin_rejected");
        return c.json(
          errorBody("ORIGIN_REJECTED", "허용되지 않은 출처입니다"),
          403,
        );
      }
      const mediaType = c.req
        .header("content-type")
        ?.split(";", 1)[0]
        ?.trim()
        .toLowerCase();
      if (!mediaType || !bodyTypes.includes(mediaType)) {
        countBatch("unsupported_media");
        return c.json(
          errorBody("UNSUPPORTED_MEDIA_TYPE", "지원하지 않는 보고 형식입니다"),
          415,
        );
      }
      // Charged before the body is read, so oversized or malformed bodies cannot be used to get
      // around the frequency cap. The address check comes first: a rejected address must not
      // spend the shared budget.
      const address = clientAddress(c);
      const decision =
        address === undefined ? undefined : perAddress.hit(`ip:${address}`);
      const shared =
        decision?.allowed === false ? decision : overall.hit("all");
      if (!shared.allowed) {
        countBatch("rate_limited");
        return tooManyRequests(c, shared.retryAfterMs);
      }
      await next();
    },
    bodyLimit({
      maxSize: maxBodyBytes,
      onError: (c) => {
        countBatch("too_large");
        return c.json(
          errorBody("PAYLOAD_TOO_LARGE", "보고 본문이 너무 큽니다"),
          413,
        );
      },
    }),
    async (c) => {
      let payload: unknown;
      try {
        payload = JSON.parse(await c.req.text());
      } catch {
        countBatch("invalid");
        return c.json(
          errorBody("INVALID_INPUT", "요청 형식이 올바르지 않습니다"),
          400,
        );
      }
      const parsed = batchSchema.safeParse(payload);
      if (!parsed.success) {
        countBatch("invalid");
        return c.json(
          errorBody("INVALID_INPUT", "요청 형식이 올바르지 않습니다"),
          400,
        );
      }
      recordBatch(parsed.data);
      countBatch("accepted");
      return c.body(null, 204);
    },
  );
}

export default createWebVitalsRoute({
  enabled: env.WEB_VITALS_ENABLED,
  maxBatchesPerMinute: env.WEB_VITALS_MAX_BATCHES_PER_MINUTE,
  allowedOrigins,
});
