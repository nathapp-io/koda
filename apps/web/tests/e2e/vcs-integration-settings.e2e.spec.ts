import { test, expect } from '@playwright/test'
import { login, createProject, deleteProject, E2E_ADMIN } from './fixtures/api-client'
import { webLogin, generateUniqueProjectKey } from './fixtures/page-helpers'

test.describe('Legacy VCS settings view', () => {
  let token: string
  let projectSlug: string
  const apiUrl = process.env['E2E_API_URL'] ?? 'http://localhost:3102'

  test.beforeAll(async () => {
    ({ token } = await login(E2E_ADMIN.email, E2E_ADMIN.password))
    const project = await createProject(token, { name: 'E2E VCS Settings Project', slug: `e2e-vcs-${Date.now()}`, key: generateUniqueProjectKey('VS') })
    projectSlug = project.slug
  })
  test.afterAll(async () => { if (projectSlug) await deleteProject(token, projectSlug) })
  test.beforeEach(async ({ page }) => {
    await webLogin(page)
    await page.request.delete(`${apiUrl}/api/projects/${projectSlug}/vcs`, { headers: { Authorization: `Bearer ${token}` } })
  })

  test('AC1a: Can navigate to settings and page renders', async ({ page }) => {
    await page.goto(`/${projectSlug}/settings`)
    await expect(page).toHaveURL(new RegExp(`/${projectSlug}/settings`))
    await expect(page.locator('h1, h2').first()).toBeVisible()
  })
  test('AC1b: VCS Integration tab remains visible', async ({ page }) => {
    await page.goto(`/${projectSlug}/settings`)
    await expect(page.getByRole('tab', { name: /VCS/i })).toBeVisible()
  })
  test('AC1c: VCS tab shows the empty legacy view', async ({ page }) => {
    await page.goto(`/${projectSlug}/settings?tab=vcs`)
    await expect(page.getByText(/No legacy VCS integration is configured|尚未配置旧版 VCS 集成/)).toBeVisible()
    await expect(page.getByRole('link', { name: /Go to Repositories|前往仓库/ })).toHaveAttribute('href', `/${projectSlug}/repos`)
  })
})
