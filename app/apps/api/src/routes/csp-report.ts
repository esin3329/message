import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { extractViolations, logViolation } from "../lib/cspReport.js";
import { allowedOrigins } from "../lib/constants.js";
import { errorBody } from "../lib/errors.js";
import {
  clientAddress,
  cspReportLimiter,
  limitRequests,
} from "../lib/rateLimit.js";

const maxBodyBytes = 16 * 1024;
const reportTypes = ["application/csp-report", "application/reports+json"];

// D4: collects violations reported by browsers (`report-uri` / `report-to`). No credentials are
// involved, so it is unauthenticated; abuse is bounded by the body size and a per-address limit.
const cspReport = new Hono().post(
  "/",
  limitRequests(cspReportLimiter, (c) => {
    const address = clientAddress(c);
    return address === undefined ? undefined : `ip:${address}`;
  }),
  bodyLimit({
    maxSize: maxBodyBytes,
    onError: (c) =>
      c.json(errorBody("PAYLOAD_TOO_LARGE", "보고 본문이 너무 큽니다"), 413),
  }),
  async (c) => {
    const mediaType = c.req
      .header("content-type")
      ?.split(";", 1)[0]
      ?.trim()
      .toLowerCase();
    if (!mediaType || !reportTypes.includes(mediaType))
      return c.json(
        errorBody("UNSUPPORTED_MEDIA_TYPE", "지원하지 않는 보고 형식입니다"),
        415,
      );
    let payload: unknown;
    try {
      payload = JSON.parse(await c.req.text());
    } catch {
      return c.json(
        errorBody("INVALID_INPUT", "요청 형식이 올바르지 않습니다"),
        400,
      );
    }
    for (const violation of extractViolations(payload, allowedOrigins))
      logViolation(violation);
    return c.body(null, 204);
  },
);

export default cspReport;
