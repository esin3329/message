import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    exclude: ["**/dist/**"],
    // All test files share one temporary SQLite file; concurrent writers from parallel workers
    // made requests fail with HTTP 500, so files run one after another.
    fileParallelism: false,
    globalSetup: ["./vitest.global-setup.ts"],
  },
});
