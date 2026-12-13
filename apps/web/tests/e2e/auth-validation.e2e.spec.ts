import { expect, test } from '@playwright/test'
import { waitForHydration } from './fixtures/page-helpers'

for (const path of ['/login', '/forgot-password']) {
  test(`${path} focuses and describes the first invalid field`, async ({ page }) => {
    await page.goto(path)
    await waitForHydration(page)
    await page.locator('button[type="submit"]').click()
    const email = page.locator('input[type="email"]')
    await expect(email).toBeFocused()
    await expect(email).toHaveAttribute('aria-invalid', 'true')
    await expect(email).toHaveAccessibleDescription(/required/i)
    await email.fill('member@example.test')
    await expect(email).not.toHaveAttribute('aria-invalid', 'true')
    if (path === '/login') {
      await page.locator('button[type="submit"]').click()
      const password = page.locator('input[type="password"]')
      await expect(password).toBeFocused()
      await expect(password).toHaveAccessibleDescription(/required/i)
    }
  })
}
