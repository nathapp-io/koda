import { expect, test } from '@playwright/test'
import type { Frame } from '@playwright/test'
import { expectMarkerOn, marker, ofType, open, pinAt, placed } from './mock-frame-harness'

/** The helper keeps working when the mock cancels frames or timers, and does not re-resolve pins on every frame. */

const MOCK = `<!doctype html><body style="margin:0"><div id="space" style="height:0"></div>
<p style="margin:0;height:40px;width:200px">pinned</p><div style="height:3000px"></div>`
const PINNED = 'body > p:nth-of-type(1)'

/** Changes the page so the helper asks for a frame, then, in a later microtask, runs the mock's "reset". */
const changeThenReset = (frame: Frame, reset: 'frames' | 'frames and timers') =>
  frame.evaluate((what) => {
    (document.getElementById('space') as HTMLElement).style.height = '100px'
    queueMicrotask(() => {
      for (let handle = 0; handle < 1e5; handle += 1) {
        cancelAnimationFrame(handle)
        if (what === 'frames and timers') clearTimeout(handle)
      }
    })
  }, reset)

const markerTop = async (frame: Frame) => (await frame.locator('button').boundingBox())?.y ?? Number.NaN

test('a mock that cancels every animation frame does not freeze the markers', async ({ page, context }) => {
  const { frame } = await open(page, context, MOCK)
  await placed(page, [pinAt(1, { selector: PINNED })])
  const before = await markerTop(frame)

  await changeThenReset(frame, 'frames')

  // Nothing else happens in the frame: the captured timer has to draw.
  await expect.poll(() => markerTop(frame), { timeout: 500 }).toBeCloseTo(before + 100, 0)
  await frame.evaluate(() => window.scrollTo(0, 60))
  await expect.poll(() => markerTop(frame), { timeout: 500 }).toBeCloseTo(before + 40, 0)
})

test('after a mock cancels frames and timers together, scrolling still moves the marker', async ({ page, context }) => {
  const { frame } = await open(page, context, MOCK)
  await placed(page, [pinAt(1, { selector: PINNED })])

  await changeThenReset(frame, 'frames and timers')
  await page.waitForTimeout(400)
  await frame.evaluate(() => window.scrollTo(0, 60))

  await expect(marker(page, 1)).toBeVisible()
  await expectMarkerOn(page, frame, 1, 'p', 0.5, 0.5)
})

const clearTimers = (frame: Frame) => frame.evaluate(() => {
  for (let handle = 0; handle < 1e5; handle += 1) clearTimeout(handle)
})

for (const [when, wait] of [['at once', 0], ['after a pause', 400]] as const) {
  test(`after a mock clears all timers, a removed element is still reported: ${when}`, async ({ page, context }) => {
    const { frame } = await open(page, context, MOCK)
    await placed(page, [pinAt(1, { selector: PINNED })])

    await clearTimers(frame)
    await page.waitForTimeout(wait)
    await frame.evaluate(() => document.querySelector('p')?.remove())

    await expect.poll(async () => (await ofType(page, 'placed')).at(-1)?.parsed, { timeout: 1_000 })
      .toEqual({ koda: 1, type: 'placed', missing: [1] })
  })
}

/** Counts the helper's full resolutions: each one asks for every `data-mock-id` element exactly once. */
const COUNT_RESOLUTIONS = `<script>
window.resolutions = 0
const queryAll = Document.prototype.querySelectorAll
Document.prototype.querySelectorAll = function (selector) {
  if (selector === '[data-mock-id]') window.resolutions += 1
  return queryAll.call(this, selector)
}
</script>`

test('re-resolves at most once in 250 ms while the page changes every frame', async ({ page, context }) => {
  const rows = Array.from({ length: 200 }, (_, index) => `<p data-mock-id="p${index}">row ${index}</p>`).join('')
  const { frame } = await open(page, context, `<body>${rows}<ul></ul>`, COUNT_RESOLUTIONS)
  await placed(page, Array.from({ length: 200 }, (_, index) =>
    pinAt(index + 1, { selector: `body > p:nth-of-type(${index + 1})` })))
  await page.waitForTimeout(300)

  const { elapsed, frames } = await frame.evaluate(() => new Promise<{ elapsed: number, frames: number }>((resolve) => {
    (window as unknown as { resolutions: number }).resolutions = 0
    const started = performance.now()
    let count = 0
    const grow = () => {
      count += 1
      document.querySelector('ul')?.append(document.createElement('li'))
      const since = performance.now() - started
      if (since < 1_000) requestAnimationFrame(grow)
      else resolve({ elapsed: since, frames: count })
    }
    requestAnimationFrame(grow)
  }))
  await page.waitForTimeout(400)
  const resolutions = await frame.evaluate(() => (window as unknown as { resolutions: number }).resolutions)

  expect(frames).toBeGreaterThan(10)
  expect(resolutions).toBeGreaterThanOrEqual(2)
  // Six for one second: one for each 250 ms begun, and one for where the page ended.
  expect(resolutions).toBeLessThanOrEqual(Math.floor(elapsed / 250) + 2)
})

/** Makes each full resolution take over 300 ms, and records when it starts and when its one pin has been found. */
const SLOW_RESOLUTIONS = `<script>
window.spans = []
const queryAll = Document.prototype.querySelectorAll
const queryOne = Document.prototype.querySelector
Document.prototype.querySelectorAll = function (selector) {
  if (selector === '[data-mock-id]') window.spans.push({ start: performance.now(), end: 0 })
  return queryAll.call(this, selector)
}
Document.prototype.querySelector = function (selector) {
  const found = queryOne.call(this, selector)
  if (selector === 'body > p:nth-of-type(1)') {
    const until = performance.now() + 300
    while (performance.now() < until) {}
    window.spans[window.spans.length - 1].end = performance.now()
  }
  return found
}
</script>`

test('leaves 250 ms after a resolution that itself took longer than that', async ({ page, context }) => {
  const { frame } = await open(page, context, MOCK, SLOW_RESOLUTIONS)
  await placed(page, [pinAt(1, { selector: PINNED })])

  const spans = await frame.evaluate(() => new Promise<{ start: number, end: number }[]>((resolve) => {
    const started = performance.now()
    const grow = () => {
      document.body.append(document.createElement('i'))
      if (performance.now() - started < 2_000) requestAnimationFrame(grow)
      else resolve((window as unknown as { spans: { start: number, end: number }[] }).spans)
    }
    requestAnimationFrame(grow)
  }))

  // Without this, instrumentation that stops matching leaves every end at 0 and every gap huge.
  expect(spans.filter(span => span.end > 0).length).toBeGreaterThanOrEqual(2)
  const gaps = spans.slice(1).map((span, index) => span.start - (spans[index]?.end ?? 0))
  expect(gaps.length).toBeGreaterThanOrEqual(2)
  // Half a millisecond of slack for the clock's coarsening.
  expect(Math.min(...gaps)).toBeGreaterThanOrEqual(249.5)
})
