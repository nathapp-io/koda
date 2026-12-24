import { expect, test } from '@playwright/test'
import type { Frame, Page } from '@playwright/test'
import { expectMarkerOn, keptScrolls, ofType, open, pinAt, placed, send, switchTo } from './mock-frame-harness'

/** The frame says where it is scrolled, and the next version's frame can be scrolled there. */

const tall = (height: number, head = '') => `<!doctype html>${head}<body style="margin:0">
<div style="height:900px"></div><p style="margin:0;height:40px;width:200px">pinned</p>
<div style="height:${height}px;width:2000px"></div>`
const PINNED = 'body > p:nth-of-type(1)'

const restore = (page: Page, x: number, y: number) => send(page, { koda: 1, type: 'restoreScroll', x, y })
const offset = (frame: Frame) => frame.evaluate(() => ({ x: window.scrollX, y: window.scrollY }))
const lastKept = async (page: Page) => {
  const { x, y } = (await keptScrolls(page)).at(-1) ?? {}
  return { x, y }
}

test('a tall mock reports where it is scrolled, and the next version is scrolled there', async ({ page, context }) => {
  const { frame, errors } = await open(page, context, tall(3000))
  await frame.evaluate(() => window.scrollTo(40, 850.4))
  await expect.poll(() => lastKept(page)).toEqual({ x: 40, y: 850 })
  const scrolls = await ofType(page, 'scroll')
  expect(scrolls.every(entry => entry.fromFrame && entry.parsed !== null)).toBe(true)

  const next = await switchTo(page, tall(4000, '<style>html { scroll-behavior: smooth }</style>'))
  expect(await offset(next)).toEqual({ x: 0, y: 0 })
  await restore(page, 40, 850)
  await expect.poll(() => offset(next)).toEqual({ x: 40, y: 850 })
  expect(errors).toEqual([])
})

test('posts at most once per 100 ms, and ends with where the scrolling stopped', async ({ page, context }) => {
  const { frame } = await open(page, context, tall(5000))
  const elapsed = await frame.evaluate(() => new Promise<number>((resolve) => {
    const started = performance.now()
    let y = 0
    const step = () => {
      y += 5
      window.scrollTo(0, y)
      if (y < 500) requestAnimationFrame(step)
      else resolve(performance.now() - started)
    }
    requestAnimationFrame(step)
  }))
  await expect.poll(() => lastKept(page)).toEqual({ x: 0, y: 500 })
  await page.waitForTimeout(300)

  const sent = (await ofType(page, 'scroll')).length
  expect(sent).toBeGreaterThanOrEqual(2)
  expect(sent).toBeLessThanOrEqual(Math.floor(elapsed / 100) + 2)
  // The page's limit never bites an honest frame.
  expect(await keptScrolls(page)).toHaveLength(sent)
})

test('a document shorter than the position ends at its own end', async ({ page, context }) => {
  const { errors } = await open(page, context, tall(3000))
  const next = await switchTo(page, '<!doctype html><body style="margin:0"><div style="height:1000px"></div>')
  await restore(page, 500, 10_000_000)

  // The frame is 600 px high.
  await expect.poll(() => offset(next)).toEqual({ x: 0, y: 400 })
  await expect.poll(() => lastKept(page)).toEqual({ x: 0, y: 400 })
  expect(errors).toEqual([])
})

test('a pin is still on its element after a restored scroll', async ({ page, context }) => {
  await open(page, context, tall(3000))
  const next = await switchTo(page, tall(3000))
  await placed(page, [pinAt(1, { selector: PINNED })])
  await restore(page, 0, 700)

  await expect.poll(() => offset(next)).toEqual({ x: 0, y: 700 })
  await expectMarkerOn(page, next, 1, 'p', 0.5, 0.5)
})

test('restores once per document, only for its parent, and only with numbers', async ({ page, context }) => {
  // The mock asks for itself to be scrolled: that message is not from the parent.
  const forged = `<script>addEventListener('load', () => setTimeout(() => {
    postMessage({ koda: 1, type: 'restoreScroll', x: 0, y: 900 }, '*')
    setTimeout(() => { window.tried = true }, 50)
  }, 0))</script>`
  const { frame, errors } = await open(page, context, tall(3000) + forged)
  await frame.waitForFunction(() => (window as unknown as { tried?: boolean }).tried)
  expect(await offset(frame)).toEqual({ x: 0, y: 0 })

  await send(page, { koda: 1, type: 'restoreScroll', x: '0', y: 800 })
  await send(page, { koda: 1, type: 'restoreScroll', x: 0, y: 1.5 })
  await restore(page, -50, 300)
  await expect.poll(() => offset(frame), 'clamped to the range').toEqual({ x: 0, y: 300 })

  await restore(page, 0, 800)
  // Messages arrive in order: once the pins are answered, the second restore has been handled.
  await placed(page, [pinAt(1)])
  expect(await offset(frame)).toEqual({ x: 0, y: 300 })
  expect(errors).toEqual([])
})
