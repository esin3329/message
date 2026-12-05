import { z } from "zod";
import { metrics } from "./metrics.js";

// E3: contract of POST /api/web-vitals. The endpoint is unauthenticated and everything in a
// body is written by whoever posts it, so the contract is closed on every axis:
// - fields: strict objects, an unknown key rejects the whole batch (nothing is copied through);
// - labels: only members of the enums below ever become metric labels, so no client text can
//   create a series, and the series count is bounded by their product;
// - values: finite numbers inside a per-metric range, never a string, id, URL or selector.
// The batch is all-or-nothing: one invalid sample rejects it, so a half-understood payload
// never skews a distribution.
// The browser side (apps/web/src/vitals/collector.ts) repeats these names and ranges; the
// shared fixture in both test suites keeps them from drifting.

export const pageCategories = ["auth", "room_list", "room", "other"] as const;
export const targetCategories = [
  "text_input",
  "button",
  "link",
  "other",
] as const;
export const inpPhases = ["input", "processing", "presentation"] as const;
export const ackOutcomes = ["ok", "error", "timeout"] as const;
export const resyncOutcomes = ["ok", "failed"] as const;

export const maxSamplesPerBatch = 16;
export const maxBodyBytes = 4096;

// Upper bounds a sample may carry. A real value above its bound is clamped by the browser, so
// it still lands in the "+Inf" bucket; a larger one is not plausible and rejects the batch.
export const valueLimits = {
  lcp: 60_000,
  inp: 60_000,
  cls: 10,
  phase: 60_000,
  ack: 60_000,
  resync: 600_000,
} as const;

const value = (max: number) => z.number().min(0).max(max);
const page = z.enum(pageCategories);

const sample = z.discriminatedUnion("metric", [
  z.strictObject({
    metric: z.literal("lcp"),
    value: value(valueLimits.lcp),
    page,
  }),
  z.strictObject({
    metric: z.literal("cls"),
    value: value(valueLimits.cls),
    page,
  }),
  z.strictObject({
    metric: z.literal("inp"),
    value: value(valueLimits.inp),
    page,
    target: z.enum(targetCategories),
    inputDelay: value(valueLimits.phase),
    processing: value(valueLimits.phase),
    presentation: value(valueLimits.phase),
  }),
  z.strictObject({
    metric: z.literal("ack_rtt"),
    value: value(valueLimits.ack),
    outcome: z.enum(ackOutcomes),
  }),
  z.strictObject({
    metric: z.literal("resync"),
    value: value(valueLimits.resync),
    outcome: z.enum(resyncOutcomes),
  }),
]);

export const batchSchema = z.strictObject({
  v: z.literal(1),
  samples: z.array(sample).min(1).max(maxSamplesPerBatch),
});

export type VitalsBatch = z.infer<typeof batchSchema>;

export type BatchResult =
  | "accepted"
  | "invalid"
  | "too_large"
  | "unsupported_media"
  | "origin_rejected"
  | "rate_limited";

export function countBatch(result: BatchResult): void {
  metrics.increment("web_vitals.batches", { result });
}

// Records an already validated batch. Labels are enum members from the parsed body.
export function recordBatch(batch: VitalsBatch): void {
  for (const item of batch.samples) {
    switch (item.metric) {
      case "lcp":
        metrics.observe("web_vitals.lcp", item.value, { page: item.page });
        break;
      case "cls":
        metrics.observe("web_vitals.cls", item.value, { page: item.page });
        break;
      case "inp":
        metrics.observe("web_vitals.inp", item.value, {
          page: item.page,
          target: item.target,
        });
        metrics.observe("web_vitals.inp_phase", item.inputDelay, {
          phase: "input",
          target: item.target,
        });
        metrics.observe("web_vitals.inp_phase", item.processing, {
          phase: "processing",
          target: item.target,
        });
        metrics.observe("web_vitals.inp_phase", item.presentation, {
          phase: "presentation",
          target: item.target,
        });
        break;
      case "ack_rtt":
        metrics.observe("client.send_ack_rtt", item.value, {
          outcome: item.outcome,
        });
        break;
      case "resync":
        metrics.observe("client.resync_gap_fill", item.value, {
          outcome: item.outcome,
        });
        break;
    }
  }
}
