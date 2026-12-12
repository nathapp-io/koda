import { test, expect } from '@playwright/test'
import { login, createProject, deleteProject, E2E_ADMIN } from './fixtures/api-client'
import { webLogin, generateUniqueProjectKey, waitForHydration } from './fixtures/page-helpers'

const PROJECT_SAVE_REGEX = /Save Project|保存项目/i

test.describe('Project settings save', () => {
  let token: string
  let projectSlug: string

  test.beforeAll(async () => {
    ({ token } = await login(E2E_ADMIN.email, E2E_ADMIN.password))
    const project = await createProject(token, {
      name: 'E2E Settings Project VCS Sync PR', slug: `e2e-settings-${Date.now()}`,
      key: generateUniqueProjectKey('SP'), description: 'E2E settings coverage',
    })
    projectSlug = project.slug
  })
  test.afterAll(async () => { if (projectSlug) await deleteProject(token, projectSlug) })
  test.beforeEach(async ({ page }) => { await webLogin(page) })

  test('settings save sends PATCH /projects/:slug', async ({ page }) => {
    await page.goto(`/${projectSlug}/settings`)
    await waitForHydration(page)
    const projectForm = page.locator('form').first()
    const nameInput = projectForm.locator('input').first()
    await expect(nameInput).toBeVisible()
    await expect(nameInput).toHaveValue('E2E Settings Project VCS Sync PR')
    await nameInput.fill(`E2E Updated ${Date.now()}`)
    const patchRequest = page.waitForRequest(request => request.method() === 'PATCH' && request.url().includes(`/api/projects/${projectSlug}`))
    await page.getByRole('button', { name: PROJECT_SAVE_REGEX }).click()
    await expect(patchRequest).resolves.toBeTruthy()
  })
})
