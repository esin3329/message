import type { PageCategory, TargetCategory } from "./categories";

// E3: queue of field samples, and the only place that decides what a request may contain and
// how often one is sent. It holds no identifiers by construction: a sample is a metric name, a
// number and members of closed sets (see categories.ts), nothing else.
//
// Wire format (the API's contract is apps/api/src/lib/webVitals.ts):
//   {"v":1,"samples":[{"metric":"lcp","value":1800,"page":"room"}, ...]}

export type VitalSample =
  | { metric: "lcp" | "cls"; value: number; page: PageCategory }
  | {
      metric: "inp";
      value: number;
      page: PageCategory;
      target: TargetCategory;
      inputDelay: number;
      processing: number;
      presentation: number;
    }
  | { metric: "ack_rtt"; value: number; outcome: "ok" | "error" | "timeout" }
  | { metric: "resync"; value: number; outcome: "ok" | "failed" };

// Same ranges as the API; a larger real value is clamped (it still lands in the "+Inf" bucket).
const maxValue = {
  lcp: 60_000,
  cls: 10,
  inp: 60_000,
  phase: 60_000,
  ack_rtt: 60_000,
  resync: 600_000,
} as const;

export const limits = {
  // Samples per request, request body bytes (the API rejects more), requests and samples per
  // page load, and the minimum gap between two requests.
  maxSamplesPerRequest: 16,
  maxBodyBytes: 4096,
  maxRequestsPerPage: 30,
  maxSamplesPerPage: 200,
  minRequestIntervalMs: 10_000,
  // Longest time a queued sample waits before a flush is attempted.
  maxHoldMs: 30_000,
} as const;

export type CollectorDeps = {
  send: (body: string) => void;
  now: () => number;
  setTimer: (callback: () => void, delayMs: number) => unknown;
};

const clamp = (value: number, max: number): number =>
  Math.min(Math.max(value, 0), max);
// Milliseconds to 0.1 ms; the scores keep 4 decimals. Rounding moves a value by at most half a
// unit of the last digit, which is the only way a sample can cross a rating threshold.
const ms = (value: number, max: number): number =>
  Math.round(clamp(value, max) * 10) / 10;
const score = (value: number, max: number): number =>
  Math.round(clamp(value, max) * 10_000) / 10_000;

// A sample rebuilt field by field from finite, in-range numbers and category members, or
// undefined (dropped). Nothing is spread from the input, so a field that is not named here
// cannot reach the wire even if a caller passes one.
export function normalizeSample(sample: VitalSample): VitalSample | undefined {
  if (!Number.isFinite(sample.value)) return undefined;
  switch (sample.metric) {
    case "lcp":
      return {
        metric: "lcp",
        value: ms(sample.value, maxValue.lcp),
        page: sample.page,
      };
    case "cls":
      return {
        metric: "cls",
        value: score(sample.value, maxValue.cls),
        page: sample.page,
      };
    case "ack_rtt":
      return {
        metric: "ack_rtt",
        value: ms(sample.value, maxValue.ack_rtt),
        outcome: sample.outcome,
      };
    case "resync":
      return {
        metric: "resync",
        value: ms(sample.value, maxValue.resync),
        outcome: sample.outcome,
      };
    case "inp": {
      const phase = (value: number) =>
        ms(Number.isFinite(value) ? value : 0, maxValue.phase);
      return {
        metric: "inp",
        value: ms(sample.value, maxValue.inp),
        page: sample.page,
        target: sample.target,
        inputDelay: phase(sample.inputDelay),
        processing: phase(sample.processing),
        presentation: phase(sample.presentation),
      };
    }
  }
}

const encoder = new TextEncoder();

export class VitalsCollector {
  private buffer: VitalSample[] = [];
  private accepted = 0;
  private requests = 0;
  private lastRequestAt = -Infinity;
  private timerPending = false;

  constructor(private readonly deps: CollectorDeps) {}

  add(sample: VitalSample): void {
    const normalized = normalizeSample(sample);
    if (!normalized || this.accepted >= limits.maxSamplesPerPage) return;
    this.accepted += 1;
    this.buffer.push(normalized);
    if (this.buffer.length >= limits.maxSamplesPerRequest) this.flush();
    else this.hold();
  }

  // A sample never waits longer than `maxHoldMs` for a flush, so a tab that stays visible for
  // hours still reports.
  private hold(): void {
    if (this.timerPending) return;
    this.timerPending = true;
    this.deps.setTimer(() => {
      this.timerPending = false;
      this.flush();
    }, limits.maxHoldMs);
  }

  // Sends what is queued, unless the request budget or the minimum interval says otherwise.
  // `urgent` is the page going hidden (the last reliable moment to send): it skips the minimum
  // interval but not the per-page request budget, so a tab that is hidden and shown over and
  // over still sends at most `maxRequestsPerPage` requests. Samples that cannot be sent in
  // time stay queued for a timer; those still queued when the page is gone are lost, which is
  // the price of the frequency cap.
  flush(urgent = false): void {
    if (this.buffer.length === 0) return;
    if (this.requests >= limits.maxRequestsPerPage) {
      this.buffer = [];
      return;
    }
    const wait = urgent
      ? 0
      : this.lastRequestAt + limits.minRequestIntervalMs - this.deps.now();
    if (wait > 0) {
      if (!this.timerPending) {
        this.timerPending = true;
        this.deps.setTimer(() => {
          this.timerPending = false;
          this.flush();
        }, wait);
      }
      return;
    }
    const samples = this.buffer.slice(0, limits.maxSamplesPerRequest);
    let body = JSON.stringify({ v: 1, samples });
    // Over the byte cap: send fewer samples now, keep the rest queued.
    while (
      samples.length > 1 &&
      encoder.encode(body).length > limits.maxBodyBytes
    ) {
      samples.pop();
      body = JSON.stringify({ v: 1, samples });
    }
    this.buffer = this.buffer.slice(samples.length);
    if (encoder.encode(body).length > limits.maxBodyBytes) return;
    this.requests += 1;
    this.lastRequestAt = this.deps.now();
    this.deps.send(body);
    if (this.buffer.length > 0) this.flush(urgent);
  }
}
