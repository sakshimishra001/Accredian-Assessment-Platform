import { defineConfig, devices } from "@playwright/test";

/*
 * Real-browser tests against the deployed platform, with LOADTEST learners only.
 *   BROWSERS=1|5|10|20 — concurrent learners (one Chromium context each; never 100 on a laptop).
 * Camera: Chromium's fake camera (a test pattern). Screen sharing: Chromium auto-selects the
 * entire screen. Headless by default; HEADED=1 to watch.
 */
// The same settings file as the other load-test tools (LOADTEST_BASE_URL, LOADTEST_PASSWORD), if present.
try {
  process.loadEnvFile(new URL("../.env.loadtest", import.meta.url));
} catch {
  // Not present: use the shell's environment.
}
const browsers = Number(process.env.BROWSERS ?? 1);

export default defineConfig({
  testDir: "./playwright",
  timeout: 15 * 60_000,
  expect: { timeout: 20_000 },
  fullyParallel: true,
  workers: browsers,
  retries: 0,
  reporter: [["list"], ["html", { outputFolder: "results/playwright-report", open: "never" }]],
  outputDir: "results/playwright-artifacts",
  use: {
    ...devices["Desktop Chrome"],
    baseURL: process.env.LOADTEST_BASE_URL,
    headless: process.env.HEADED !== "1",
    permissions: ["camera"],
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    launchOptions: {
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        "--auto-select-desktop-capture-source=Entire screen",
        "--enable-features=AutoSelectDesktopCaptureSource",
      ],
    },
  },
});
