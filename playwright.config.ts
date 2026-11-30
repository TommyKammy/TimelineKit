import { defineConfig, devices } from '@playwright/test';

/**
 * T2 browser tests.
 *
 * The web server is owned by this test run on 127.0.0.1:4173 and serves the
 * workspace root through Vite. The existing DSH GUI (127.0.0.1:56022) is never
 * touched, and `reuseExistingServer` is false so a stray process on 4173 fails
 * loudly instead of being reused.
 */
export default defineConfig({
  testDir: './test/browser',
  testMatch: '**/*.spec.ts',
  timeout: 30_000,
  expect: { timeout: 7_500 },
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:4173',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    timezoneId: 'Asia/Tokyo',
    locale: 'en-US',
    viewport: { width: 960, height: 900 },
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
  webServer: {
    command: 'node ./node_modules/vite/bin/vite.js --config test/browser/vite.config.ts',
    url: 'http://127.0.0.1:4173/test/browser/fixture.html',
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
