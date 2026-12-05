// E3: the Core Web Vitals "good" / "poor" thresholds at the 75th percentile, in the unit of
// the metric (ms; CLS is a unitless score). One definition for both sides:
// - lib/metrics.ts builds the bucket bounds of web_vitals.lcp / inp / cls from these numbers,
//   so a threshold is always a bucket bound and p75 can be rated exactly;
// - tools/web-vitals-p75.ts rates with them and requires every group of these metrics to carry
//   them as bounds (histogramWindow `requiredBounds`) before it prints a rating.
// No imports on purpose: the reader tool must not load the server's environment.
export type VitalThreshold = { good: number; poor: number };

export const vitalThresholds: Readonly<Record<string, VitalThreshold>> = {
  "web_vitals.lcp": { good: 2500, poor: 4000 },
  "web_vitals.inp": { good: 200, poor: 500 },
  "web_vitals.cls": { good: 0.1, poor: 0.25 },
};

// The bounds a group of each of these metrics must have, in the shape `HistogramWindow` takes.
export const requiredVitalBounds: Readonly<Record<string, readonly number[]>> =
  Object.fromEntries(
    Object.entries(vitalThresholds).map(([name, { good, poor }]) => [
      name,
      [good, poor],
    ]),
  );
