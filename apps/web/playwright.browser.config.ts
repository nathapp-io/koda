import { defineConfig, devices } from '@playwright/test'

/**
 * Browser checks that need Chromium and nothing else: each test serves its own pages by request
 * routing, so there is no web server, API or database. The full-stack journeys are in
 * `playwright.config.ts`.
 */
export default defineConfig({
  testDir: './tests/browser',
  fullyParallel: true,
  forbidOnly: !!process.env['CI'],
  reporter: [['list']],
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
})
