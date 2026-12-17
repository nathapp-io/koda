import { expect, test } from '@playwright/test'
import { createUser, E2E_ADMIN, login } from './fixtures/api-client'
import { waitForHydration, webLogin } from './fixtures/page-helpers'

const desktopWidths = [1024, 1280, 1440]
const locales = ['en', 'zh'] as const
const longLocalPart = 'a'.repeat(50)

async function ready(page: import('@playwright/test').Page) {
  await waitForHydration(page)
  await page.evaluate(async () => { await document.fonts.ready })
}

async function elementGeometry(locator: import('@playwright/test').Locator) {
  return locator.evaluate((node) => {
    const rect = node.getBoundingClientRect()
    const style = getComputedStyle(node)
    return { left: rect.left, right: rect.right, width: rect.width,
      contentWidth: rect.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) }
  })
}

async function geometry(page: import('@playwright/test').Page, selector: string) {
  return elementGeometry(page.locator(selector))
}

async function expectNoDocumentOverflow(page: import('@playwright/test').Page) {
  const widths = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }))
  expect(widths.scroll).toBeLessThanOrEqual(widths.client + 1)
}

test.describe('workspace dashboard viewport fit', () => {
  test('empty dashboard remains within desktop bounds in both locales and with a long account', async ({ page }) => {
    const { token } = await login(E2E_ADMIN.email, E2E_ADMIN.password)
    const email = `${longLocalPart}@koda-e2e.test`
    const user = { email, name: 'Overflow User', password: 'Passw0rd!e2e' }
    await createUser(token, user)

    for (const locale of locales) {
      await page.setViewportSize({ width: 1024, height: 900 })
      await webLogin(page, email, user.password)
      await page.context().addCookies([{ name: 'koda_locale', value: locale, url: page.url() }])
      await page.goto('/')
      await ready(page)
      await expect(page.getByText(locale === 'en'
        ? 'No projects yet. Ask an administrator to add you to a project.'
        : '暂无项目。请联系管理员将你加入项目。').first()).toBeVisible()

      for (const width of desktopWidths) {
        await page.setViewportSize({ width, height: 900 })
        await ready(page)
        await expectNoDocumentOverflow(page)
        const header = await geometry(page, 'header')
        const headerControls = page.locator('header [data-testid="header-account-link"]')
        const trigger = page.locator('header button').nth(1)
        const controlsBounds = await geometry(page, 'header > div:last-child')
        expect(controlsBounds.left).toBeGreaterThanOrEqual(header.left - 1)
        expect(controlsBounds.right).toBeLessThanOrEqual(header.right + 1)
        if (width === 1024) {
          // boundingBox() has no `right`: measure the trigger's own rect instead.
          const triggerBounds = await elementGeometry(trigger)
          expect(controlsBounds.left).toBeGreaterThanOrEqual(triggerBounds.right - 1)
        }
        await expect(headerControls).toBeVisible()
        const main = await geometry(page, '#main')
        const sidebar = await geometry(page, 'aside')
        expect(Math.abs(main.left - sidebar.right)).toBeLessThanOrEqual(1)
        const card = await geometry(page, '#main > div > div.rounded-lg')
        expect(Math.abs(card.width - main.contentWidth)).toBeLessThanOrEqual(1)
        const hint = await geometry(page, '#main > div > div.rounded-lg p')
        expect(hint.left).toBeGreaterThanOrEqual(card.left - 1)
        expect(hint.right).toBeLessThanOrEqual(card.right + 1)
        // One locator per control: `header button:last-child` is not a single element (a `:last-child`
        // suffix matches the last child of every parent), so measure the logout button as the header's
        // last button in DOM order instead.
        const actionControls = [
          page.locator('header [data-testid="notification-bell"]'),
          page.locator('header [data-testid="header-account-link"]'),
          page.locator('header button').last(),
        ]
        for (const control of actionControls) {
          const bounds = await elementGeometry(control)
          expect(bounds.left).toBeGreaterThanOrEqual(-1)
          expect(bounds.right).toBeLessThanOrEqual(width + 1)
        }
      }
      await page.context().clearCookies()
    }
  })

  test('sidebar collapse, mobile drawer and desktop return preserve content geometry', async ({ page }) => {
    const { token } = await login(E2E_ADMIN.email, E2E_ADMIN.password)
    const user = {
      email: `dashboard-empty-${Date.now()}@koda-e2e.test`,
      name: 'Empty Dashboard',
      password: 'Passw0rd!e2e',
    }
    await createUser(token, user)
    await webLogin(page, user.email, user.password)
    await page.goto('/')
    await ready(page)
    await expect(page.getByText('No projects yet. Ask an administrator to add you to a project.')).toBeVisible()
    const toggle = page.locator('#sidebar-toggle')
    await page.setViewportSize({ width: 1280, height: 900 })
    const original = await geometry(page, '#main')
    const originalCard = await geometry(page, '#main > div > div.rounded-lg')
    await toggle.click()
    await expect.poll(async () => (await geometry(page, '#main')).left).toBeLessThanOrEqual(1)
    const expanded = await geometry(page, '#main')
    const clientWidth = await page.evaluate(() => document.documentElement.clientWidth)
    expect(Math.abs(expanded.width - clientWidth)).toBeLessThanOrEqual(1)
    await toggle.click()
    expect(Math.abs((await geometry(page, '#main')).left - original.left)).toBeLessThanOrEqual(1)
    const restoredCard = await geometry(page, '#main > div > div.rounded-lg')
    expect(Math.abs(restoredCard.left - originalCard.left)).toBeLessThanOrEqual(1)
    expect(Math.abs(restoredCard.right - originalCard.right)).toBeLessThanOrEqual(1)
    await page.setViewportSize({ width: 390, height: 844 })
    await expectNoDocumentOverflow(page)
    const closed = await geometry(page, '#main')
    await toggle.click()
    await expect(page.locator('aside')).toBeVisible()
    expect(Math.abs((await geometry(page, '#main')).left - closed.left)).toBeLessThanOrEqual(1)
    // The open drawer sits over an inert #main, so #sidebar-toggle cannot be clicked to close it:
    // dismiss through the drawer's own close button, then check the desktop return.
    await page.getByRole('button', { name: 'Close sidebar' }).click()
    await expect(page.locator('aside')).toBeHidden()
    await page.setViewportSize({ width: 1280, height: 900 })
    await ready(page)
    await expect.poll(async () => Math.abs((await geometry(page, '#main')).left - original.left)).toBeLessThanOrEqual(1)
    await expect(page.locator('aside')).toBeVisible()
  })

  test('seeded populated home and failed home request retain their expected states', async ({ page }) => {
    await webLogin(page)
    await page.goto('/')
    await ready(page)
    await expect(page.getByTestId('home-projects')).toBeVisible()
    for (const width of desktopWidths) {
      await page.setViewportSize({ width, height: 900 })
      await expectNoDocumentOverflow(page)
    }

    // Home is read through useAsyncData: a reload fetches /api/home inside the Nitro server, which
    // page.route cannot see. Leave home client-side (the sidebar link) so the failing request is
    // the browser's own and the interception below really is what / renders.
    const homeRequests: string[] = []
    await page.route('**/api/home', (route) => {
      homeRequests.push(route.request().url())
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ ret: 1, msg: 'failed' }) })
    })
    await page.goto('/agents')
    await ready(page)
    await page.locator('a[href="/"]').first().click()
    await expect(page).toHaveURL(/\/$/)
    await expect(page.getByText('Failed to load data')).toBeVisible()
    await expect(page.getByText('Create your first project')).toHaveCount(0)
    expect(homeRequests.some(url => url.includes('/api/home'))).toBe(true)
  })
})
