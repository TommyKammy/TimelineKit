import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defineConfig, devices } from '@playwright/test';

/**
 * T4 integration suite: real browser, real same-origin HTTP, real SQLite file.
 *
 * The web server (owned and ended by this run) is:
 *   node apps/integration/server.ts
 * on 127.0.0.1:4183. Its control server and every per-test reference host bind
 * to port 0, and every test database lives in a fresh absolute temporary
 * directory that the test disposes and verifies.
 *
 * Matches the T2 convention: the existing DSH GUI (56022) and the T2 browser
 * server (4173) are never used. `reuseExistingServer` is false so a stale
 * listener fails loudly instead of hiding a broken setup.
 */

export const INTEGRATION_PORT = 4183;
export const INTEGRATION_STATE_FILE = join(
  tmpdir(),
  'timelinekit-integration-playwright-state.json',
);
export const SCREENSHOT_DIR = 'test/integration/screenshots';

process.env.TIMELINEKIT_INTEGRATION_STATE = INTEGRATION_STATE_FILE;

export default defineConfig({
  testDir: './test/integration',
  testMatch: '**/*.spec.ts',
  outputDir: 'test-results/integration',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${INTEGRATION_PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    timezoneId: 'Asia/Tokyo',
    locale: 'ja-JP',
    viewport: { width: 1100, height: 900 },
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
  webServer: {
    command: 'node apps/integration/server.ts',
    url: `http://127.0.0.1:${INTEGRATION_PORT}/apps/integration/`,
    reuseExistingServer: false,
    timeout: 120_000,
    // Without explicit graceful shutdown Playwright kills the webServer tree
    // with SIGKILL after the run. That skips this example's temp-root/state-file
    // cleanup, so give the owned server a bounded SIGTERM window.
    gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 },
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      INTEGRATION_PORT: String(INTEGRATION_PORT),
      INTEGRATION_STATE_FILE,
    },
  },
});
