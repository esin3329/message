import type { VitalSample } from "./collector";

// E3: where the socket layer reports its own timings. It is kept apart from `index.ts` (which
// reads `window` and loads the collector) so that code which is also exercised outside a
// browser, like the room sync, imports nothing but this tiny module. Until collection starts
// there is no sink and every call is a no-op.
type Sink = { add(sample: VitalSample): void };

let sink: Sink | undefined;

export function setAppMetricsSink(next: Sink | undefined): void {
  sink = next;
}

export function recordAckRoundTrip(
  durationMs: number,
  outcome: "ok" | "error" | "timeout",
): void {
  sink?.add({ metric: "ack_rtt", value: durationMs, outcome });
}

export function recordResync(
  durationMs: number,
  outcome: "ok" | "failed",
): void {
  sink?.add({ metric: "resync", value: durationMs, outcome });
}
