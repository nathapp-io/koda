import { expect, test } from '@playwright/test'
import { createComment, createProject, createTicket, deleteProject, E2E_ADMIN, login } from './fixtures/api-client'
import { generateUniqueProjectKey, waitForHydration, webLogin } from './fixtures/page-helpers'

test.describe('markdown ordered-list marker spacing', () => {
  let token: string
  let projectSlug: string

  test.beforeAll(async () => {
    ({ token } = await login(E2E_ADMIN.email, E2E_ADMIN.password))
    const suffix = Date.now().toString().slice(-6)
    const project = await createProject(token, {
      name: 'Ordered list spacing',
      slug: `e2elist${suffix}`,
      key: generateUniqueProjectKey('OL'),
    })
    projectSlug = project.slug
  })

  test.afterAll(async () => {
    if (projectSlug) await deleteProject(token, projectSlug)
  })

  test('AC-4: a 120-item comment list has padding for its three-digit markers', async ({ page }) => {
    const ticket = await createTicket(token, projectSlug, { title: `Ordered list ${Date.now()}`, type: 'BUG' })
    const body = Array.from({ length: 120 }, (_, index) => `${index + 1}. item`).join('\n')
    await createComment(token, projectSlug, ticket.ref, body)

    await webLogin(page, E2E_ADMIN.email, E2E_ADMIN.password)
    await page.goto(`/${projectSlug}/tickets/${ticket.ref}`)
    await waitForHydration(page)

    // The ticket was just created and this is its only comment; list markers are generated
    // content and therefore cannot be used to identify the comment via rendered text.
    const comments = page.getByTestId('comment-body')
    await expect(comments).toHaveCount(1)
    const list = comments.first().locator('ol')
    await expect(list).toBeVisible()
    const spacing = await list.evaluate((element) => {
      const style = getComputedStyle(element)
      return {
        padding: Number.parseFloat(style.paddingInlineStart),
        fontSize: Number.parseFloat(style.fontSize),
      }
    })
    expect(spacing.padding).toBeGreaterThanOrEqual(2.5 * spacing.fontSize)
  })
})
