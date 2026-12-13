import { expect, test } from '@playwright/test'
import { createTicket, deleteTicket, E2E_ADMIN, login } from './fixtures/api-client'
import { waitForHydration, webLogin } from './fixtures/page-helpers'

test('project search finds a live ticket by title and reference and restores a query on Back', async ({ page }) => {
  const { token } = await login(E2E_ADMIN.email, E2E_ADMIN.password)
  const title = 'Searchable login ' + Date.now()
  const ticket = await createTicket(token, 'fleet-e2e', { title, type: 'BUG' })
  try {
    await webLogin(page)
    await page.goto('/fleet-e2e/search')
    await waitForHydration(page)
    const input = page.getByRole('searchbox', { name: 'Project search' })
    await page.keyboard.press('Control+k')
    const palette = page.getByRole('combobox')
    await palette.fill(title)
    await palette.press('Shift+Enter')
    const result = page.getByTestId('search-tickets').getByRole('link', { name: title })
    await expect(result).toHaveAttribute('href', '/fleet-e2e/tickets/' + ticket.ref)
    await expect(page.getByText('Results for', { exact: false })).toBeVisible()
    await expect(page.getByText('Couldn’t search this source.')).toHaveCount(0)
    await input.fill(ticket.ref)
    await input.press('Enter')
    await expect(page.getByText('Results for “' + ticket.ref + '”')).toBeVisible()
    await expect(result).toBeVisible()
    await page.goBack()
    await expect(input).toHaveValue(title)
    await expect(result).toBeVisible()
  } finally {
    await deleteTicket(token, 'fleet-e2e', ticket.ref)
  }
})

for (const width of [1280, 390]) {
  test(`project search preserves partial results and retries one source at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 920 })
    await webLogin(page)
    let attempts = 0
    let documentCalls = 0
    await page.route('**/api/projects/fleet-e2e/kb/search', route => {
      documentCalls++
      return route.fulfill({ json: { ret: 0, data: { results: [
        { source: 'doc', sourceId: 'Authentication handbook', content: 'Sessions expire after seven days. Sign in again to renew access.' },
        { source: 'ticket', sourceId: 'mixed', content: 'Unrelated ticket chunk' },
      ] } } })
    })
    await page.route('**/api/projects/fleet-e2e/knowledge/search', route => {
      if (++attempts === 1) return route.fulfill({ status: 503, json: { ret: 503 } })
      return route.fulfill({ json: { ret: 0, data: { lexicalOnly: true, empty: false, hits: [
        { owner: 'acme', name: 'web', title: 'Login flow', path: 'docs/login.md', snippet: 'The session cookie is renewed on login.' },
      ] } } })
    })
    await page.route('**/api/projects/fleet-e2e/memory?*', route => route.fulfill({ json: { ret: 0, data: {
      records: [{ subject: 'Authentication', predicate: 'decision', object: 'Keep the session cookie HTTP-only' }],
    } } }))
    await page.route('**/api/code-intel/symbols?*', route => route.fulfill({ json: { ret: 0, data: {
      total: 1, items: [{ id: 'auth::login', name: 'login', file: 'src/auth.ts', kind: 'function' }],
    } } }))
    await page.route(/\/api\/code-intel\/symbols\/auth/, route => route.fulfill({ json: { ret: 0,
      data: decodeURIComponent(new URL(route.request().url()).pathname).endsWith('/auth::login')
        ? { name: 'login', file: 'src/auth.ts', kind: 'function', signature: 'login(user: User)' } : [],
    } }))
    await page.goto('/fleet-e2e/search?q=login')
    await waitForHydration(page)
    await expect(page.getByText(/Results are incomplete/)).toBeVisible()
    await expect(page.getByText('Authentication handbook')).toBeVisible()
    await expect(page.getByText('Unrelated ticket chunk')).toHaveCount(0)
    await page.getByTestId('search-repositories').getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByText(/Keyword results only/)).toBeVisible()
    await expect(page.getByText(/Results are incomplete/)).toHaveCount(0)
    await expect(page.getByText('Results for “login”')).toBeVisible()
    expect(attempts).toBe(2)
    expect(documentCalls).toBe(1)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    await page.getByRole('button', { name: /^Code 1/ }).click()
    await expect(page.getByTestId('search-documents')).toHaveCount(0)
    await expect(page.getByTestId('search-code').getByRole('link')).toHaveAttribute('href', '/fleet-e2e/code-intel?q=login&symbol=auth%3A%3Alogin')
    await page.getByTestId('search-code').getByRole('link').click()
    await expect(page.getByText('login(user: User)')).toBeVisible()
  })
}
