// E3: collection of field performance data is opt-in at build time. An operator sets
//   VITE_WEB_VITALS=true                    turn it on (anything else, or unset: off)
//   VITE_WEB_VITALS_SAMPLE_RATE=0.1         share of page loads that report, in (0, 1]; default 0.1
// A value that cannot be read leaves collection off: a typo must never widen collection. The
// API has its own switch (WEB_VITALS_ENABLED); both must be on for samples to be stored.
export type VitalsConfig = { sampleRate: number };

export const defaultSampleRate = 0.1;

export function readVitalsConfig(env: {
  VITE_WEB_VITALS?: string;
  VITE_WEB_VITALS_SAMPLE_RATE?: string;
}): VitalsConfig | null {
  if (env.VITE_WEB_VITALS !== "true") return null;
  const raw = env.VITE_WEB_VITALS_SAMPLE_RATE?.trim();
  if (raw === undefined || raw === "") return { sampleRate: defaultSampleRate };
  const sampleRate = Number(raw);
  return Number.isFinite(sampleRate) && sampleRate > 0 && sampleRate <= 1
    ? { sampleRate }
    : null;
}
