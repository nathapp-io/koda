import { test, expect } from '@playwright/test'
import { login, createProject, deleteProject, E2E_ADMIN } from './fixtures/api-client'
import { webLogin, generateUniqueProjectKey, waitForHydration } from './fixtures/page-helpers'

const PROJECT_NAME = 'E2E Project Agents Nav'

test.describe('Project agents nav (issue #252)', () => {
  let token: string
  let slug: string

  test.beforeAll(async () => {
    ({ token } = await login(E2E_ADMIN.email, E2E_ADMIN.password))
    const proj = await createProject(token, {
      name: PROJECT_NAME,
      slug: `e2e-project-agents-${Date.now()}`,
      key: generateUniqueProjectKey('PA'),
    })
    slug = proj.slug
  })

  test.afterAll(async () => {
    if (slug) await deleteProject(token, slug)
  })

  test('the sidebar project block links to the project roster from a project page', async ({ page }) => {
    await webLogin(page)
    await page.goto(`/${slug}`)
    await waitForHydration(page)

    const aside = page.getByRole('complementary', { name: 'Primary' })
    await page.getByTestId('nav-group-tools').locator('summary').click()
    await expect(aside.locator(`a[href="/${slug}/agents"]`)).toBeVisible()
    await aside.locator(`a[href="/${slug}/agents"]`).click()
    await expect(page).toHaveURL(new RegExp(`/${slug}/agents$`))
  })

  test('the roster link is active on the roster page and the global link is not', async ({ page }) => {
    await webLogin(page)
    await page.goto(`/${slug}/agents`)
    await waitForHydration(page)

    const aside = page.getByRole('complementary', { name: 'Primary' })
    // Check the current route independently of the selected-link color treatment.
    await expect(aside.locator(`a[href="/${slug}/agents"]`)).toHaveAttribute('aria-current', 'page')
    await expect(aside.locator('a[href="/agents"]')).not.toHaveAttribute('aria-current', 'page')
  })

  test('the roster page breadcrumb reads Koda > project name > Agents', async ({ page }) => {
    await webLogin(page)
    await page.goto(`/${slug}/agents`)
    await waitForHydration(page)

    const breadcrumb = page.locator('nav', { hasText: 'Koda' })
    // R4-5: the project crumb reads the project name (not the slug) and still links to the board.
    const projectCrumb = breadcrumb.getByRole('link', { name: PROJECT_NAME })
    await expect(projectCrumb).toBeVisible()
    await expect(projectCrumb).toHaveAttribute('href', `/${slug}`)
    await expect(breadcrumb.locator('span.font-medium')).toHaveText('Agent accounts')
  })
})
