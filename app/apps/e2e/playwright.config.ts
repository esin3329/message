import { defineConfig, devices } from "@playwright/test";
import { resolveBrowserPath } from "./support/browser.js";
import { webUrl } from "./support/env.js";

export default defineConfig({
  testDir: "./tests",
  globalSetup: "./support/global-setup.ts",
  // One worker and no retries: the scenarios share two accounts, and a flaky pass must not
  // hide a race. Every wait is an auto-waiting assertion, never a fixed sleep.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  timeout: 30_000,
  expect: { timeout: 10_000 },
  outputDir: "./test-results",
  reporter: [
    ["list"],
    ["html", { open: "never", outputFolder: "playwright-report" }],
  ],
  use: {
    ...devices["Desktop Chrome"],
    baseURL: webUrl,
    locale: "ko-KR",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    launchOptions: { executablePath: resolveBrowserPath() },
  },
});
