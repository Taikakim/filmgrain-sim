import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: "tests/**/*.e2e.mjs",
  timeout: 120_000,
  workers: 1,            // one browser, one single-thread WASM worker: keeps CPU load low
  fullyParallel: false,
  use: { browserName: "chromium" },
});
