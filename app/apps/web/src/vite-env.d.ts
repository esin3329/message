/// <reference types="vite/client" />
interface ImportMetaEnv {
  readonly VITE_API_ORIGIN?: string;
  // E3: "true" turns field performance reporting on; the share of page loads that report.
  readonly VITE_WEB_VITALS?: string;
  readonly VITE_WEB_VITALS_SAMPLE_RATE?: string;
}
