import { defineConfig, devices } from '@playwright/test';
import os from 'os';
import path from 'path';

const API_PORT = process.env['E2E_API_PORT'] ?? '3102';
const WEB_PORT = process.env['E2E_WEB_PORT'] ?? '3103';
const API_URL = `http://localhost:${API_PORT}`;
const WEB_URL = `http://localhost:${WEB_PORT}`;
// Test-owned proxy observes server-side auth probes as well as browser requests (auth-outage-retry).
const AUTH_PROXY_PORT = process.env['E2E_AUTH_PROXY_PORT'] ?? String(Number(WEB_PORT) + 1);
const AUTH_PROXY_URL = `http://127.0.0.1:${AUTH_PROXY_PORT}`;
process.env['E2E_AUTH_PROXY_URL'] = AUTH_PROXY_URL;

// Postgres from docker-compose.test.yml (`bun run test:db:up` in apps/api).
// `prisma migrate reset` creates the koda_e2e database if missing.
const E2E_DATABASE_URL =
  process.env['E2E_DATABASE_URL'] ?? 'postgresql://koda:koda@localhost:5433/koda_e2e';

// Propagate resolved URLs to test worker processes (used by api-client.ts fixture)
process.env['E2E_API_URL'] = API_URL;
process.env['E2E_WEB_URL'] = WEB_URL;

// koda #466: the e2e API's seed writes the auth fixtures the password journeys need (a reset token,
// an expired reset token and a refresh token that was already used) to this file, and the browser
// journeys read it back. Under the OS temp directory, like the fleet artifacts.
const AUTH_FIXTURE_FILE = path.join(os.tmpdir(), `koda-e2e-auth-fixture-${API_PORT}.json`);
process.env['E2E_AUTH_FIXTURE_FILE'] = AUTH_FIXTURE_FILE;

// E2E_WEB_MODE=build (CI): serve the production build instead of `nuxt dev`.
// Build first: `bunx turbo run build --filter=@nathapp/koda-web`.
const WEB_BUILD_MODE = process.env['E2E_WEB_MODE'] === 'build';
// E2E_API_MODE=dist (CI): start the prebuilt API (`bunx turbo run build
// --filter=@nathapp/koda-api` first) instead of `bunx nest start`, which
// recompiles the whole app on the webServer's critical path.
const API_DIST_MODE = process.env['E2E_API_MODE'] === 'dist';
const API_BOOT = `bunx prisma migrate reset --force && bun prisma/seed-e2e.ts`;
const API_NEST_COMMAND = `bash -c "${API_BOOT} && bunx nest start"`;
const API_DIST_COMMAND = `bash -c "test -f dist/main.js || { echo 'E2E_API_MODE=dist needs an API build first (bunx turbo run build --filter=@nathapp/koda-api)' >&2; exit 1; }; ${API_BOOT} && node dist/main.js"`;
const WEB_DEV_COMMAND = `bash -lc "bunx nuxt dev --port ${WEB_PORT} 2>&1 | grep -Ev 'Two component files resolving to the same name|/components/ui/.*/index.ts|/components/ui/.*/[A-Za-z]+\\.vue|MODULE_TYPELESS_PACKAGE_JSON|Reparsing as ES module because module syntax was detected|To eliminate this warning, add "type": "module"'"`;
const WEB_BUILD_COMMAND = `bash -c "test -f .output/server/index.mjs || { echo 'E2E_WEB_MODE=build needs a web build first' >&2; exit 1; }; node .output/server/index.mjs"`;

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  forbidOnly: !!process.env['CI'],
  retries: process.env['CI'] ? 2 : 0,
  workers: 1,
  reporter: [['html', { outputFolder: 'playwright-report' }], ['list']],

  use: {
    baseURL: WEB_URL,
    // A stuck click/fill/select fails in 15 s instead of waiting out the whole test timeout (150-180 s on the
    // fleet specs), which every CI retry then pays again. An action that needs longer passes its own timeout.
    actionTimeout: 15_000,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },

  webServer: [
    {
      // API
      command: API_DIST_MODE ? API_DIST_COMMAND : API_NEST_COMMAND,
      url: `${API_URL}/api/health`,
      cwd: path.resolve(__dirname, '../api'),
      reuseExistingServer: false,
      timeout: 180_000,
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        DATABASE_URL: E2E_DATABASE_URL,
        API_PORT: String(API_PORT),
        // Passkeys work only at the address the server names (account-passkeys, #734).
        WEB_PUBLIC_URL: WEB_URL,
        // The seed writes the auth fixtures the password journeys read (koda #466).
        E2E_AUTH_FIXTURE_FILE: AUTH_FIXTURE_FILE,
        VCS_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        // Deterministic offline embeddings so the KB specs run without Ollama.
        EMBEDDING_PROVIDER: process.env['EMBEDDING_PROVIDER'] ?? 'fake',
        // Keep e2e vectors out of the dev ./lancedb (CI sets this too).
        RAG_IN_MEMORY_ONLY: process.env['RAG_IN_MEMORY_ONLY'] ?? 'true',
        // #144: raise the auth login throttle from 5/min. Every webLogin is a login of its own (one session per
        // browser context, see fixtures/session.ts) and all spec files share one client IP, so a minute of short
        // UI specs logs in far more than 5 times; 300/min also covers CI retries that restart workers.
        AUTH_LOGIN_THROTTLE_LIMIT: process.env['AUTH_LOGIN_THROTTLE_LIMIT'] ?? '300',
        // Every spec shares one client IP; the S4a notification bell adds two API reads per page load,
        // which pushes a full run past the production 100/min default throttle.
        THROTTLE_LIMIT: process.env['THROTTLE_LIMIT'] ?? '1000',
        // Fleet slice 4c: the scripted runner's idle sync returns within 1 s instead of
        // long-polling 25 s, and job bundles land outside the repo.
        FLEET_SYNC_WAIT_MS: '1000',
        FLEET_ARTIFACT_DIR: path.join(os.tmpdir(), `koda-e2e-fleet-artifacts-${API_PORT}`),
        // S1b 3b D213: the schedules e2e fires a schedule through the test-only hook (never on in production).
        FLEET_TEST_HOOKS: 'true',
        // S3 plan C11: the config-page e2e seeds nax files through the test-only fake repo-files reader (never on in production).
        FLEET_TEST_FAKE_NAX_FILES: 'true',
        // S1.5 2b: the bash e2e waits for the approval expiry sweep; run it every 2 s
        // (default 15 s) so a timed-out ask is marked expired right after its deadline.
        FLEET_SWEEP_ENABLED: 'true',
        FLEET_APPROVAL_SWEEP_MS: '2000',
        // S5a B4-R2: the thread web journey needs the thread kill switch on for the whole suite.
        FLEET_THREADS_ENABLED: 'true',
        // S2b (c) D426: the dashboard reports a queued job no runner fits after 10 s (the env schema minimum) instead
        // of 60 s. Only the dashboard reads this threshold.
        FLEET_JOB_QUEUED_WARN_SEC: '10',
      },
    },
    {
      command: 'bun tests/e2e/fixtures/auth-probe-proxy.ts',
      url: `${AUTH_PROXY_URL}/__test/health`,
      cwd: path.resolve(__dirname),
      reuseExistingServer: false,
      env: { E2E_PROXY_UPSTREAM: API_URL, E2E_AUTH_PROXY_PORT: AUTH_PROXY_PORT },
    },
    {
      // Web
      command: WEB_BUILD_MODE ? WEB_BUILD_COMMAND : WEB_DEV_COMMAND,
      url: WEB_URL,
      cwd: path.resolve(__dirname),
      reuseExistingServer: false,
      timeout: 180_000,
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        NUXT_API_INTERNAL_URL: AUTH_PROXY_URL,
        E2E_RUN: '1',
        PORT: String(WEB_PORT),
      },
    },
  ],

  globalSetup: path.resolve(__dirname, 'tests/e2e/global-setup.ts'),
  globalTeardown: path.resolve(__dirname, 'tests/e2e/global-teardown.ts'),

  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});
