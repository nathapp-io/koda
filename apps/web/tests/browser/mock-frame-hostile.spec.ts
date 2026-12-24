import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import { keptScrolls, marker, ofType, open, picks, pinAt, placed, send, switchTo } from './mock-frame-harness'

/**
 * A mock that overwrites the DOM after the helper has started. Every step below runs after the sabotage and uses
 * something the helper captured, so losing a capture fails the step. Only locators and input touch the frame here:
 * Playwright runs those outside the mock's own JavaScript realm.
 */

/** Everything a mock can overwrite that the helper uses, or could be tempted to use. The mock keeps its own copies. */
const SABOTAGE = `<script>window.addEventListener('mousedown', () => {
  if (window.listening) console.info('reached the mock')
}, true)
window.addEventListener('load', () => setTimeout(() => {
const apply = Reflect.apply
const later = window.setTimeout
const remove = Element.prototype.remove
const first = document.getElementById('first')
const second = document.getElementById('second')
document.getElementById('drop').addEventListener('click', () => {
  apply(remove, first, [])
  apply(later, window, [() => apply(remove, second, []), 60])
})
const boom = () => { throw new Error('sabotaged') }
const define = Object.defineProperty
for (const [target, names] of [
  [EventTarget.prototype, ['addEventListener']],
  [Element.prototype, ['getBoundingClientRect', 'closest', 'getAttribute', 'setAttribute', 'querySelector',
    'querySelectorAll', 'remove', 'scrollIntoView']],
  [Document.prototype, ['querySelector', 'querySelectorAll', 'createElement', 'getElementById', 'getElementsByName']],
  [NodeList.prototype, ['item']],
  [DOMTokenList.prototype, ['add', 'remove']],
  [Array.prototype, ['map', 'push', 'forEach', 'find', 'filter', 'indexOf', 'some']],
  [String.prototype, ['slice', 'charAt', 'charCodeAt', 'replace', 'trim']],
  [RegExp.prototype, ['exec', 'test']],
  [Function.prototype, ['call', 'apply', 'bind']],
  [Node.prototype, ['appendChild', 'removeChild', 'contains']],
  [Event.prototype, ['preventDefault', 'stopPropagation', 'stopImmediatePropagation']],
  [MutationObserver.prototype, ['observe', 'takeRecords']],
  [ResizeObserver.prototype, ['observe', 'disconnect']],
  [Performance.prototype, ['now']],
  [Date, ['now']],
  [JSON, ['stringify']],
  [Math, ['round', 'min', 'max']],
  [Array, ['isArray']],
  [Number, ['isInteger']],
  [Object.prototype, ['hasOwnProperty']],
  [Object, ['keys', 'getPrototypeOf', 'getOwnPropertyDescriptor', 'defineProperty']],
  [window, ['postMessage', 'requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout',
    'ResizeObserver', 'MutationObserver', 'decodeURIComponent']],
]) for (const name of names) target[name] = boom
document.querySelector = boom
for (const [prototype, names] of [
  [Node.prototype, ['parentNode', 'parentElement', 'nodeType', 'textContent', 'isConnected']],
  [Element.prototype, ['localName', 'namespaceURI', 'previousElementSibling', 'classList']],
  [Document.prototype, ['documentElement', 'body']],
  [NodeList.prototype, ['length']],
  [HTMLElement.prototype, ['innerText']],
  [Event.prototype, ['target', 'type']],
  [MessageEvent.prototype, ['data', 'source']],
  [MouseEvent.prototype, ['clientX', 'clientY']],
  [DOMRectReadOnly.prototype, ['left', 'top', 'width', 'height']],
  // DOMRect has its own accessors over some of these, and they are what a live read of a rectangle finds.
  [DOMRect.prototype, ['x', 'y', 'width', 'height']],
]) for (const name of names) define(prototype, name, { get: boom, set: boom, configurable: true })
define(window, 'innerWidth', { get: boom })
define(window, 'parent', { value: null })
for (const key of ['0', 'mockElementId', 'koda']) {
  define(Object.prototype, key, { get: () => 'polluted', set: boom, configurable: true })
}
Element = Math = Array = Object.create(null)
window.listening = true
console.info('sabotaged')
}, 0))</script>`

const MOCK = `<!doctype html><style>
#grow { height: 40px; width: 200px; margin: 0 }
#grow:hover { height: 120px }
</style><body style="margin:0">
<div data-mock-id="card" style="width:400px;height:100px"><button style="border:0;width:100px;height:100px">No</button><button id="save" style="border:0;width:200px;height:100px">Save</button></div>
<p id="grow">grows</p>
<p id="first" data-mock-id="first" style="margin:0;height:30px">first</p>
<p id="second" data-mock-id="second" style="margin:0;height:30px">second</p>
<svg width="200" height="30" style="display:block"><text x="0" y="20">vector</text></svg>
<nav style="height:40px"><a id="go" href="#sec"><span>go</span></a> <a id="named" href="#old%20style">named</a> <button id="drop">drop</button></nav>
<div style="height:2000px"></div><h2 id="sec">Section</h2><div style="height:2000px"></div>
<a name="old style">Old</a><div style="height:2000px"></div>${SABOTAGE}`

const SAVE = 'body > div:nth-of-type(1) > button:nth-of-type(2)'

/** Waits until the marker is centred on the point (fx, fy) of the element, both measured by the browser itself. */
async function expectOn(step: string, pin: Locator, target: Locator, fx: number, fy: number) {
  await expect.poll(async () => {
    const [at, box] = await Promise.all([pin.boundingBox({ timeout: 500 }), target.boundingBox()]).catch(() => [])
    if (!at || !box) return 'not drawn'
    const dx = at.x + at.width / 2 - (box.x + box.width * fx)
    const dy = at.y + at.height / 2 - (box.y + box.height * fy)
    return Math.abs(dx) < 1.5 && Math.abs(dy) < 1.5 ? 'on' : `off by ${Math.round(dx)},${Math.round(dy)}`
  }, { message: step }).toBe('on')
}

const lastMissing = async (page: Page) => (await ofType(page, 'placed')).at(-1)?.parsed?.missing

test('a mock that overwrites the DOM after load cannot stop any of the helper\'s work', async ({ page, context }) => {
  const sabotaged = page.waitForEvent('console', message => message.text() === 'sabotaged')
  const reached: string[] = []
  page.on('console', (message) => { if (message.text() === 'reached the mock') reached.push(message.text()) })
  const { frame, errors, leaks } = await open(page, context, MOCK)
  await sabotaged
  const inside = page.frameLocator('iframe')
  const save = inside.locator('#save')
  const markers = inside.getByRole('button', { name: /^\d+$/ })

  await send(page, { koda: 1, type: 'mode', commenting: true })
  await expect(save, 'comment mode shows its cursor').toHaveCSS('cursor', 'crosshair')
  await save.click({ position: { x: 50, y: 25 } })
  const [anchor] = await picks(page, 1)
  expect(anchor, 'the pick').toEqual(
    { mockElementId: 'card', selector: SAVE, text: 'Save', x: 0.25, y: 0.25, frameWidth: 800 })
  await expect(save, 'the pick ends comment mode').not.toHaveCSS('cursor', 'crosshair')
  expect(reached, 'the mock sees nothing of the pick').toEqual([])

  // An element that is not HTML has no innerText: its text is read another way.
  await send(page, { koda: 1, type: 'mode', commenting: true })
  await expect(save).toHaveCSS('cursor', 'crosshair')
  await inside.locator('text').click()
  const [, drawing] = await picks(page, 2)
  expect(drawing, 'the pick in a drawing').toMatchObject(
    { selector: 'body > svg:nth-of-type(1) > text:nth-of-type(1)', text: 'vector' })

  expect(await placed(page, [pinAt(9)]), 'the first pins').toEqual([])
  expect(await placed(page, [
    pinAt(1, { mockElementId: 'card', selector: SAVE, x: 0.25, y: 0.25 }),
    pinAt(2, { mockElementId: 'card', selector: 'body > p:nth-of-type(1)' }),
    pinAt(3, { selector: 'body > p:nth-of-type(1)', x: 0.5, y: 1 }),
    pinAt(4, { mockElementId: 'first' }),
    pinAt(5, { mockElementId: 'second' }),
    pinAt(6, { selector: 'body > table:nth-of-type(1)' }),
  ]), 'the second pins').toEqual([6])
  // Pin 6 is missing, so its marker is hidden.
  await expect(markers, 'the second pins replace the first').toHaveCount(5)
  await expectOn('on the picked element', marker(page, 1), save, 0.25, 0.25)
  await expectOn('at the centre of the id', marker(page, 2), inside.locator('[data-mock-id="card"]'), 0.5, 0.5)
  await expectOn('by selector alone', marker(page, 3), inside.locator('#grow'), 0.5, 1)

  // A size change with no change to the document: only the ResizeObserver can tell.
  await inside.locator('#grow').hover({ position: { x: 10, y: 10 } })
  await expectOn('after its element grew', marker(page, 3), inside.locator('#grow'), 0.5, 1)

  const top = (await save.boundingBox())?.y ?? 0
  await page.mouse.move(600, 300)
  await page.mouse.wheel(0, 50)
  await expect.poll(async () => (await save.boundingBox())?.y).toBe(top - 50)
  await expectOn('after a scroll', marker(page, 1), save, 0.25, 0.25)
  await page.mouse.wheel(0, -50)
  await expect.poll(async () => (await save.boundingBox())?.y).toBe(top)

  await marker(page, 3).click()
  await expect.poll(async () => (await ofType(page, 'pin')).map(entry => entry.parsed), { message: 'marker click' })
    .toEqual([{ koda: 1, type: 'pin', n: 3 }])

  // Two removals 60 ms apart: the second report has to wait its turn on a captured timer.
  await inside.locator('#drop').click()
  await expect.poll(() => lastMissing(page), { message: 'the removed elements are reported' }).toEqual([4, 5, 6])

  await inside.locator('#go span').click()
  await expect(inside.locator('#sec'), 'an in-page link scrolls to its target').toBeInViewport()
  await page.mouse.wheel(0, -10_000)
  await expect(inside.locator('#named')).toBeInViewport()
  await inside.locator('#named').click()
  await expect(inside.locator('a[name]'), 'an in-page link reaches a[name]').toBeInViewport()

  expect(errors).toEqual([])
  expect(leaks).toEqual([])
  expect(frame.url()).toBe('about:srcdoc')
  expect(page.frames().map(open => open.url()), 'no link navigated the frame').toContain('about:srcdoc')
})

/** Posts 50 forged `scroll` messages, most of them invalid, every 10 ms for a second. The valid ones count up. */
const FLOOD = `<!doctype html><body style="margin:0"><p style="margin:0;height:40px;width:200px">pinned</p>
<div style="height:3000px"></div><script>
window.sent = 0
window.startFlood = () => {
  const started = performance.now()
  const post = data => window.parent.postMessage(data, '*')
  const timer = setInterval(() => {
    for (let i = 0; i < 10; i += 1) {
      window.sent += 1
      post({ koda: 1, type: 'scroll', x: 0, y: window.sent })
      post({ koda: 1, type: 'scroll', x: -1, y: 'far' })
      post({ koda: 1, type: 'scroll', x: 0, y: 1e12 })
      post({ koda: 1, type: 'scroll', x: NaN, y: 0, extra: { deep: [null] } })
      post('scroll')
    }
    if (performance.now() - started > 1000) {
      clearInterval(timer)
      window.flooded = true
    }
  }, 10)
}
</script>`

test('a flood of forged scroll messages neither stops the page nor gets past the rate limit', async ({ page, context }) => {
  const { frame, errors } = await open(page, context, FLOOD)
  await placed(page, [pinAt(1, { selector: 'body > p:nth-of-type(1)' })])

  await frame.evaluate(() => (window as unknown as { startFlood: () => void }).startFlood())
  await marker(page, 1).click({ timeout: 1_000 })
  await expect.poll(async () => (await ofType(page, 'pin')).length, { timeout: 1_000 }).toBe(1)
  await frame.waitForFunction(() => (window as unknown as { flooded?: boolean }).flooded)

  const sent = await frame.evaluate(() => (window as unknown as { sent: number }).sent)
  const kept = await keptScrolls(page)
  expect(sent).toBeGreaterThan(100)
  expect(kept.length).toBeGreaterThanOrEqual(10)
  // About one second of flood: at most two windows of ten.
  expect(kept.length).toBeLessThanOrEqual(20)
  // Ten in any second: no eleventh sits within a second of the first of the ten before it.
  const spans = kept.slice(10).map((entry, index) => entry.at - (kept[index]?.at ?? 0))
  expect(spans.every(span => span >= 1000)).toBe(true)
  expect(kept.every(({ x, y }) => x === 0 && y >= 1 && y <= sent)).toBe(true)

  const last = kept.at(-1) ?? { x: 0, y: 0 }
  const next = await switchTo(page, '<!doctype html><body style="margin:0"><div style="height:20000px"></div>')
  await send(page, { koda: 1, type: 'restoreScroll', x: last.x, y: last.y })
  await expect.poll(() => next.evaluate(() => window.scrollY)).toBe(last.y)
  expect(errors).toEqual([])
})
