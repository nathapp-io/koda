import { test, expect, type Page } from '@playwright/test'
import { E2E_ADMIN } from './fixtures/api-client'
import { waitForHydration, webLogin } from './fixtures/page-helpers'

const token = `ke_${'x'.repeat(192)}`
const sizes = [{ width: 390, height: 844 }, { width: 844, height: 390 }, { width: 1280, height: 800 }]
const commandHints = {
  en: "Run it as the runner's service user. Replace the server URL if the runner reaches koda at another address. The runner requires https unless the server is loopback or you add --insecure-http.",
  zh: '请以执行机的服务用户身份运行。如果执行机通过其他地址访问 koda，请替换服务器 URL。除非服务器是本机回环地址或添加 --insecure-http，执行机要求使用 https。',
}

async function installEnrollment(page: Page) {
  const origin = new URL(page.url()).origin
  const command = `koda-runner enroll --server ${origin} --token ${token}`
  let posts = 0
  await page.route('**/api/fleet/enrollments', async route => {
    posts += 1
    expect(route.request().method()).toBe('POST')
    expect(route.request().postDataJSON()).toEqual({ labels: [] })
    await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ ret: 0, data: {
      id: 'e2e-enrollment', labels: [], expiresAt: '2030-01-01T00:00:00.000Z', usedAt: null,
      runnerId: null, createdById: 'e2e-admin', createdAt: '2029-12-31T00:00:00.000Z', token,
    } }) })
  })
  return { command, postCount: () => posts }
}

async function prepare(page: Page, locale: 'en' | 'zh', size = { width: 390, height: 844 }) {
  await page.setViewportSize(size)
  await webLogin(page, E2E_ADMIN.email, E2E_ADMIN.password)
  await page.evaluate(value => { document.cookie = `koda_locale=${value}; path=/` }, locale)
  await page.goto(`${new URL(page.url()).origin}/admin/fleet/runners`)
  await waitForHydration(page)
  await page.evaluate(() => document.fonts.ready)
  await page.getByRole('button', { name: /enroll|注册/i }).click()
  const dialog = page.getByRole('dialog')
  await dialog.waitFor()
  const fixture = await installEnrollment(page)
  await dialog.locator('form').getByRole('button', { name: /create token|创建令牌/i }).click()
  await expect(page.getByTestId('enrollment-token')).toHaveValue(token)
  return { dialog, ...fixture }
}

async function resultGeometry(dialog: ReturnType<Page['getByRole']>) {
  return dialog.evaluate(element => {
    const dialogRect = element.getBoundingClientRect()
    const visibleLeft = Math.max(0, dialogRect.left)
    const visibleRight = Math.min(document.documentElement.clientWidth, dialogRect.right)
    const selectors = ['[data-testid="enrollment-token"]', 'pre', 'button', 'p']
    return selectors.flatMap(selector => Array.from(element.querySelectorAll<HTMLElement>(selector)).map(node => {
      const rect = node.getBoundingClientRect()
      return { selector, left: rect.left, right: rect.right, visibleLeft, visibleRight, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth }
    }))
  })
}

test.describe('runner enrollment result overflow', () => {
  for (const locale of ['en', 'zh'] as const) {
    test(`${locale}: enrollment result is contained, wraps and remains selectable at all target sizes`, async ({ page }) => {
      for (const size of sizes) {
        const { dialog, command, postCount } = await prepare(page, locale, size)
        expect(postCount()).toBe(1)
        const copyButtons = dialog.getByRole('button', { name: /copy|复制/i })
        const tokenCopyName = await copyButtons.nth(0).getAttribute('aria-label')
        const commandCopyName = await copyButtons.nth(1).getAttribute('aria-label')
        expect(tokenCopyName).toBeTruthy()
        expect(commandCopyName).toBeTruthy()
        expect(tokenCopyName).not.toBe(commandCopyName)
        expect(tokenCopyName).toMatch(locale === 'en' ? /token/i : /令牌/)
        expect(commandCopyName).toMatch(locale === 'en' ? /command/i : /命令/)
        expect(await dialog.locator('[data-testid="enrollment-token"]').inputValue()).toBe(token)
        const tokenInput = dialog.locator('[data-testid="enrollment-token"]')
        const commandText = dialog.locator('pre')
        const [tokenBox, commandBox] = await Promise.all([tokenInput.boundingBox(), commandText.boundingBox()])
        expect(tokenBox).not.toBeNull()
        expect(commandBox).not.toBeNull()
        if (!tokenBox || !commandBox) throw new Error('Enrollment values must have measurable bounds')
        expect(tokenBox.height).toBeGreaterThan(24)
        expect(commandBox.height).toBeGreaterThan(24)
        const visibleLines = (selector: string) => dialog.locator(selector).evaluate(node => {
          const style = getComputedStyle(node)
          const lineHeight = Number.parseFloat(style.lineHeight)
          const verticalPadding = Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom)
          return Math.ceil((node.scrollHeight - verticalPadding) / lineHeight)
        })
        expect(await visibleLines('[data-testid="enrollment-token"]')).toBeGreaterThanOrEqual(2)
        expect(await visibleLines('pre')).toBeGreaterThanOrEqual(2)
        expect(await dialog.locator('[data-testid="enrollment-token"]').evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true)
        expect(await commandText.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true)
        for (const group of await dialog.locator('.enrollment-result-group').all()) {
          const [groupBox, valueBox] = await Promise.all([group.boundingBox(), group.locator('.enrollment-value').boundingBox()])
          if (!groupBox || !valueBox) throw new Error('Enrollment group and value must have measurable bounds')
          expect(valueBox.width).toBeGreaterThanOrEqual(groupBox.width - 1)
        }
        const bounds = await resultGeometry(dialog)
        for (const box of bounds) {
          expect(box.left).toBeGreaterThanOrEqual(box.visibleLeft - 1)
          expect(box.right).toBeLessThanOrEqual(box.visibleRight + 1)
        }
        expect(await tokenInput.evaluate(node => node.getBoundingClientRect().top)).toBeGreaterThan(
          await copyButtons.first().evaluate(node => node.getBoundingClientRect().top),
        )
        expect(await commandText.evaluate(node => node.getBoundingClientRect().top)).toBeGreaterThan(
          await copyButtons.nth(1).evaluate(node => node.getBoundingClientRect().top),
        )
        expect(await commandText.innerText()).toBe(command)
        const hint = dialog.locator('p').last()
        expect(await hint.innerText()).toBe(commandHints[locale])
        const hintLayout = await hint.evaluate(node => {
          const range = document.createRange()
          range.selectNodeContents(node)
          const rects = Array.from(range.getClientRects())
          const textTop = Math.min(...rects.map(rect => rect.top))
          const textBottom = Math.max(...rects.map(rect => rect.bottom))
          return {
            clientWidth: node.clientWidth,
            scrollWidth: node.scrollWidth,
            clientHeight: node.clientHeight,
            scrollHeight: node.scrollHeight,
            textHeight: textBottom - textTop,
            lineClamp: getComputedStyle(node).webkitLineClamp,
          }
        })
        expect(hintLayout.scrollWidth).toBeLessThanOrEqual(hintLayout.clientWidth + 1)
        expect(hintLayout.scrollHeight).toBeLessThanOrEqual(hintLayout.clientHeight + 1)
        expect(hintLayout.textHeight).toBeLessThanOrEqual(hintLayout.clientHeight + 1)
        expect(hintLayout.lineClamp).toBe('none')
        await page.getByRole('button', { name: /done|完成/i }).click()
      }
    })
  }

  test('copy names are distinct, values copy exactly, failures toast without losing selectable values', async ({ page }) => {
    const { dialog, command } = await prepare(page, 'en')
    await page.evaluate(() => {
      const calls: string[] = []
      Object.defineProperty(window, '__clipboardCalls', { configurable: true, value: calls })
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { calls.push(value) } } })
    })
    const buttons = dialog.getByRole('button', { name: /copy|复制/i })
    const names = await buttons.allTextContents()
    expect(names).toHaveLength(2)
    const accessibleNames = [await buttons.nth(0).getAttribute('aria-label'), await buttons.nth(1).getAttribute('aria-label')]
    expect(accessibleNames[0]).toBeTruthy()
    expect(accessibleNames[1]).toBeTruthy()
    expect(accessibleNames[0]).not.toBe(accessibleNames[1])
    await buttons.nth(0).click()
    await buttons.nth(1).click()
    expect(await page.evaluate(() => Reflect.get(window, '__clipboardCalls') as string[])).toEqual([token, command])
    await page.evaluate(() => {
      // `writable: true`: Reflect.set on a defineProperty value without it silently fails, so the
      // counter below would stay at 0 however many times writeText ran.
      Object.defineProperty(window, '__writeCalls', { configurable: true, writable: true, value: 0 })
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {
        Reflect.set(window, '__writeCalls', (Reflect.get(window, '__writeCalls') as number) + 1)
        throw new Error('denied')
      } } })
    })
    await buttons.nth(0).click()
    await expect(page.locator('[data-sonner-toast]').filter({ hasText: /could not copy|复制失败|无法复制/i }).first()).toBeVisible()
    await expect.poll(() => page.evaluate(() => Reflect.get(window, '__writeCalls') as number)).toBe(1)
    await page.waitForTimeout(100)
    expect(await page.evaluate(() => Reflect.get(window, '__writeCalls') as number)).toBe(1)
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined }))
    await buttons.nth(1).click()
    // The first toast may still be on screen, so check the newest one rather than `getByText`
    // (which would resolve to both toasts and fail Playwright's strict mode).
    await expect(page.locator('[data-sonner-toast]').filter({ hasText: /could not copy|复制失败/i }).last()).toBeVisible()
    const tokenValue = dialog.locator('[data-testid="enrollment-token"]')
    await tokenValue.focus()
    expect(await tokenValue.evaluate(node => {
      const textarea = node as HTMLTextAreaElement
      return [textarea.selectionStart, textarea.selectionEnd]
    })).toEqual([0, token.length])
    expect(await dialog.locator('pre').evaluate(node => {
      const range = document.createRange()
      range.selectNodeContents(node)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      return selection?.toString()
    })).toBe(command)
    expect(await tokenValue.inputValue()).toBe(token)
  })

  test('short viewport can scroll to Done; dismissal preserves results and Done resets on reopen', async ({ page }) => {
    const { dialog } = await prepare(page, 'en', { width: 844, height: 390 })
    // Tab through the result controls until Done takes focus: the result branch replaces the submit
    // button that had focus, so where the first Tab lands is the focus scope's choice, not a fixed count.
    const done = dialog.getByRole('button', { name: /done/i })
    let doneFocused = false
    for (let step = 0; step < 8 && !doneFocused; step += 1) {
      await page.keyboard.press('Tab')
      doneFocused = await done.evaluate(node => document.activeElement === node)
    }
    expect(doneFocused).toBe(true)
    await expect.poll(async () => {
      const box = await done.boundingBox()
      return box !== null && box.y >= -0.5 && box.y + box.height <= 390.5
    }).toBe(true)
    const doneBox = await done.boundingBox()
    if (!doneBox) throw new Error('Done button must have measurable bounds')
    expect(doneBox.y).toBeGreaterThanOrEqual(0)
    expect(doneBox.y + doneBox.height).toBeLessThanOrEqual(390)
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('enrollment-token')).toHaveValue(token)
    await page.mouse.click(5, 5)
    await expect(page.getByTestId('enrollment-token')).toHaveValue(token)
    await done.click()
    await page.getByRole('button', { name: /enroll/i }).click()
    await expect(dialog.locator('form')).toBeVisible()
    await expect(dialog.getByTestId('enrollment-token')).toHaveCount(0)
  })
})
