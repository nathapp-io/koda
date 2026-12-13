import { expect, test } from '@playwright/test'
import { waitForHydration, webLogin } from './fixtures/page-helpers'

for (const width of [1280, 390]) {
  test(`project repository actions at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await webLogin(page)
    let checks = 0
    let defaults = 0
    await page.route('**/api/fleet/repos/*/check', async route => {
      checks++
      await route.fulfill({ json: { ret: 0, data: { reachable: true, reason: null } } })
    })
    await page.route('**/api/fleet/review-settings', async route => {
      defaults++
      await route.continue()
    })
    // The local seed has no real forge credentials. Simulate a connected installation.
    await page.route('**/api/projects/fleet-e2e/fleet/repos?*', async route => {
      const response = await route.fetch()
      const body = await response.json()
      for (const repo of body.data.records) repo.githubInstallationId = '7'
      await route.fulfill({ response, json: body })
    })
    await page.goto('/fleet-e2e/repos')
    await waitForHydration(page)
    const row = page.getByRole('article', { name: 'acme/e2e-app', exact: true })
    await expect(row).toBeVisible()
    await expect(row.getByRole('link', { name: 'Configuration' })).toHaveAttribute('href', /\/fleet\/repos\/[^/]+\/config$/)
    await expect(row.getByRole('link', { name: 'Dispatch' })).toHaveAttribute('href', /\/fleet\/dispatch\?repoId=.+/)
    const search = page.getByRole('searchbox', { name: /Search loaded/ })
    await search.fill('unmatched-xyz')
    await expect(row).toHaveCount(0)
    await search.fill('ACME/E2E')
    await expect(row).toBeVisible()
    await search.clear()
    expect(defaults).toBe(0)
    const toggle = row.getByRole('button', { name: 'Automation' })
    await toggle.press('Enter')
    await expect(row.getByRole('switch', { name: 'Auto-review' })).toBeVisible()
    await toggle.click()
    await toggle.click()
    await expect(row.getByRole('switch', { name: 'Comment commands' })).toBeVisible()
    expect(defaults).toBe(1)
    expect(checks).toBe(0)
    await row.getByRole('button', { name: 'Check access' }).click()
    await expect(row.getByText('Reachable', { exact: true })).toBeVisible()
    expect(checks).toBe(1)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
  })
}
