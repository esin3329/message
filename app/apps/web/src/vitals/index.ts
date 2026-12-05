import { apiOrigin } from "../apiOrigin";
import { asTargetCategory, pageCategory, targetCategory } from "./categories";
import { setAppMetricsSink } from "./appMetrics";
import { VitalsCollector, type VitalSample } from "./collector";
import { readVitalsConfig, type VitalsConfig } from "./config";

// E3: field performance reporting (docs/web-vitals.md). Off unless the build turns it on, and
// then only for a sampled share of page loads. Nothing here may carry an identifier: the
// collector's samples hold numbers and categories only, and the request is sent without
// cookies, without a Referer and without any Authorization header.

let collector: VitalsCollector | undefined;

function transport(body: string): void {
  // `omit`: no cookie even for a same-site API; `no-referrer`: the page URL (room ids in the
  // path) never reaches the intake; `text/plain`: a CORS-safelisted type, so no preflight;
  // `keepalive`: the request may outlive the page, which is when most samples are sent.
  // `cors`: even a same-origin post keeps its real Origin header under `no-referrer`, which the
  // API checks against its allowed origins.
  void fetch(`${apiOrigin}/api/web-vitals`, {
    method: "POST",
    body,
    headers: { "Content-Type": "text/plain;charset=UTF-8" },
    credentials: "omit",
    referrerPolicy: "no-referrer",
    keepalive: true,
    mode: "cors",
  }).catch(() => undefined);
}

// Starts collection when the build enables it and this page load is sampled. The decision is
// per page load (not per event), so the samples of one load are all in or all out and a
// percentile over loads is not biased by chatty sessions. Returns whether it started.
export function startWebVitals(
  config: VitalsConfig | null = readVitalsConfig(import.meta.env),
  random: () => number = Math.random,
): boolean {
  if (!config || collector || random() >= config.sampleRate) return false;
  const active = new VitalsCollector({
    send: transport,
    now: () => performance.now(),
    setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
  });
  collector = active;
  setAppMetricsSink(active);
  // A failed chunk download only means this load does not report.
  observe(active).catch(() => undefined);
  return true;
}

async function observe(active: VitalsCollector): Promise<void> {
  // Dynamic on purpose: the attribution build is its own chunk, so page loads that are not
  // sampled (and every load while collection is off) never download it.
  const { onCLS, onINP, onLCP } = await import("web-vitals/attribution");
  // The library reports a metric again when it changes after the page was hidden; one page
  // load counts once, so later reports of the same metric instance are ignored.
  const reported = new Set<string>();
  const once = (id: string, sample: VitalSample) => {
    if (reported.has(id)) return;
    reported.add(id);
    active.add(sample);
    // CLS and INP are reported while the page is being hidden, sometimes after our own hidden
    // handler ran (the library registers its listeners later than this code does). A sample
    // that arrives hidden is sent at once; there may be no later chance.
    if (document.visibilityState === "hidden") active.flush(true);
  };
  const page = () => pageCategory(window.location.pathname);

  onLCP((metric) =>
    once(metric.id, { metric: "lcp", value: metric.value, page: page() }),
  );
  onCLS((metric) =>
    once(metric.id, { metric: "cls", value: metric.value, page: page() }),
  );
  onINP(
    (metric) => {
      const { attribution } = metric;
      once(metric.id, {
        metric: "inp",
        value: metric.value,
        page: page(),
        target: asTargetCategory(attribution.interactionTarget),
        inputDelay: attribution.inputDelay,
        processing: attribution.processingDuration,
        presentation: attribution.presentationDelay,
      });
    },
    // The category replaces the CSS selector the library would build by default.
    { generateTarget: targetCategory },
  );
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") active.flush(true);
  });
  window.addEventListener("pagehide", () => active.flush(true));
}
