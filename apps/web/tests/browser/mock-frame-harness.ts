import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import type { BrowserContext, Frame, Page } from '@playwright/test'
import ts from 'typescript'
import { APP_FRAME_POLICY } from '../../lib/frame-policy'
import { buildMockSrcdoc, MOCK_FRAME_SANDBOX } from '../../lib/mock-frame'
import type { PagePin } from '../../lib/mock-frame-protocol'

/**
 * The embedding page of the mock frame browser specs: it posts the protocol's messages to the frame and puts every
 * message it gets back through the real `parseFrameMessage`. The frame has the attributes of
 * `components/fleet/mocks/MockFrame.vue` and the page carries the header the web app sends.
 */

export const APP_URL = 'http://koda.test/'
const LEAK_HOST = 'leak.test'

const protocolScript = ts.transpileModule(
  readFileSync(join(__dirname, '../../lib/mock-frame-protocol.ts'), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText

export interface Received { fromFrame: boolean, raw: Record<string, unknown>, parsed: Record<string, unknown> | null }
export interface Anchor {
  mockElementId?: string
  selector: string
  text: string
  x: number
  y: number
  frameWidth: number
}

const attribute = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')

/** `prelude` runs in the frame before the helper, to instrument what it captures. Only tests can do this. */
const frameDocument = (mock: string, prelude: string) =>
  buildMockSrcdoc(mock).replace('<script>', () => `${prelude}<script>`)

const appPage = (mock: string, prelude: string) => `<!doctype html><body style="margin:0"><script>
const exports = {}
${protocolScript}
window.received = []
// The scroll positions the page would keep: the same parser and the same gate as MockFrame.
window.scrolls = []
let scrollTimes = []
window.addEventListener('message', (event) => {
  const frame = document.querySelector('iframe')
  window.received.push({
    fromFrame: !!frame && event.source === frame.contentWindow,
    raw: event.data,
    parsed: exports.parseFrameMessage(event.data),
  })
  const { fromFrame, parsed } = window.received.at(-1)
  if (!fromFrame || parsed?.type !== 'scroll') return
  const at = performance.now()
  const next = exports.admitScroll(scrollTimes, at)
  if (!next) return
  scrollTimes = next
  window.scrolls.push({ x: parsed.x, y: parsed.y, at })
})
</script><iframe style="width:800px;height:600px;border:0" sandbox="${MOCK_FRAME_SANDBOX}" srcdoc="${attribute(frameDocument(mock, prelude))}" referrerpolicy="no-referrer"></iframe>`

async function routeHosts(context: BrowserContext, mock: string, prelude: string): Promise<string[]> {
  const leaks: string[] = []
  // The catch-all goes first: Playwright tries the newest route first.
  await context.route('**/*', route => route.abort())
  await context.route(APP_URL, route => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    headers: { 'content-security-policy': APP_FRAME_POLICY },
    body: appPage(mock, prelude),
  }))
  await context.route(`${APP_URL}api/auth/me`, route => route.fulfill({
    headers: { 'access-control-allow-origin': '*' },
    json: { id: 'u1' },
  }))
  await context.route(`http://${LEAK_HOST}/**`, (route) => {
    leaks.push(route.request().url())
    return route.fulfill({ contentType: 'text/html', body: '<title>LEAKED</title>' })
  })
  return leaks
}

export const received = (page: Page) => page.evaluate(() => (window as unknown as { received: Received[] }).received)
export const ofType = async (page: Page, type: string) => (await received(page)).filter(entry => entry.raw.type === type)

export interface Position { x: number, y: number }
export const keptScrolls = (page: Page) =>
  page.evaluate(() => (window as unknown as { scrolls: (Position & { at: number })[] }).scrolls)

/**
 * Shows another document in a new iframe, as a version switch does in `MockFrame`'s page, and waits until its helper
 * is ready. The list of kept positions is left as it was.
 */
export async function switchTo(page: Page, mock: string): Promise<Frame> {
  const before = (await ofType(page, 'ready')).length
  await page.evaluate((srcdoc) => {
    const old = document.querySelector('iframe')
    const next = old?.cloneNode() as HTMLIFrameElement
    next.srcdoc = srcdoc
    old?.replaceWith(next)
  }, buildMockSrcdoc(mock))
  await expect.poll(async () => (await ofType(page, 'ready')).length).toBe(before + 1)
  const frame = await (await page.waitForSelector('iframe')).contentFrame()
  if (!frame) throw new Error('the page has no mock frame')
  return frame
}

export interface Opened { frame: Frame, errors: string[], leaks: string[] }

/** Opens a mock and waits until the helper has said it is ready. */
export async function open(page: Page, context: BrowserContext, mock: string, prelude = ''): Promise<Opened> {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const leaks = await routeHosts(context, mock, prelude)
  await page.goto(APP_URL)
  await expect.poll(async () => (await ofType(page, 'ready')).length).toBe(1)
  const frame = await (await page.waitForSelector('iframe')).contentFrame()
  if (!frame) throw new Error('the page has no mock frame')
  return { frame, errors, leaks }
}

export const send = (page: Page, message: unknown) =>
  page.evaluate(data => document.querySelector('iframe')?.contentWindow?.postMessage(data, '*'), message)

/** Messages arrive in order: once this one has had its effect, everything sent before it has been handled. */
export async function comment(page: Page, frame: Frame, commenting = true) {
  await send(page, { koda: 1, type: 'mode', commenting })
  await expect.poll(() => frame.evaluate(() => document.documentElement.className.includes('koda-commenting')))
    .toBe(commenting)
}

export async function picks(page: Page, count: number): Promise<Anchor[]> {
  await expect.poll(async () => (await ofType(page, 'pick')).length, { message: 'the pick is reported' })
    .toBe(count)
  return (await ofType(page, 'pick')).map((entry) => {
    expect(entry.fromFrame).toBe(true)
    expect(entry.parsed, JSON.stringify(entry.raw)).not.toBeNull()
    return entry.raw.anchor as Anchor
  })
}

export const pinAt = (n: number, over: Partial<PagePin> = {}): PagePin =>
  ({ n, selector: 'body', x: 0.5, y: 0.5, hot: false, ...over })

export async function placed(page: Page, pins: PagePin[]): Promise<number[]> {
  const before = (await ofType(page, 'placed')).length
  await send(page, { koda: 1, type: 'pins', pins })
  await expect.poll(async () => (await ofType(page, 'placed')).length, { message: 'the pins are answered' })
    .toBe(before + 1)
  const last = (await ofType(page, 'placed')).at(-1)
  expect(last?.parsed, JSON.stringify(last?.raw)).not.toBeNull()
  return last?.raw.missing as number[]
}

export const marker = (page: Page, n: number) => page.frameLocator('iframe').getByRole('button', { name: String(n), exact: true })

/** Waits until marker `n` is centred on the point (fx, fy) of the element. */
export async function expectMarkerOn(page: Page, frame: Frame, n: number, css: string, fx: number, fy: number) {
  await expect.poll(async () => {
    const at = await frame.evaluate(([selector, label]) => {
      const button = Array.from(document.querySelectorAll('button')).find(found => found.textContent === label)
      const target = document.querySelector(selector ?? '')
      if (!button || !target) return null
      const b = button.getBoundingClientRect()
      const t = target.getBoundingClientRect()
      return { bx: b.left + b.width / 2, by: b.top + b.height / 2, t: { l: t.left, t: t.top, w: t.width, h: t.height } }
    }, [css, String(n)])
    if (!at) return false
    return Math.abs(at.bx - (at.t.l + at.t.w * fx)) < 1.5 && Math.abs(at.by - (at.t.t + at.t.h * fy)) < 1.5
  }).toBe(true)
}
