import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import {
  APP_URL, comment, expectMarkerOn, marker, ofType, open, picks, pinAt, placed, send,
} from './mock-frame-harness'
import type { Anchor } from './mock-frame-harness'

/**
 * Proves comment mode and pins in a real browser, with `mock-frame-harness.ts` playing the embedding page. What the
 * helper withstands from a hostile mock is in `mock-frame-hostile.spec.ts`.
 */

/** Records every gesture event that reaches the mock, from the earliest place a mock can listen. */
const COUNTER = `<script>
window.seen = []
for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'touchend']) {
  window.addEventListener(type, () => window.seen.push(type), true)
  document.addEventListener(type, () => window.seen.push(type))
}
</script>`

const seen = (frame: Frame) => frame.evaluate(() => (window as unknown as { seen: string[] }).seen)

const BUTTONS = `<!doctype html><body style="margin:0">${COUNTER}
<div data-mock-id="card" style="width:400px;height:200px">
  <button id="save" style="display:block;border:0;width:200px;height:100px">  Save
     changes </button>
</div>
<p data-mock-id="note" style="margin:0;width:300px;height:50px">A note</p>`

const SAVE = 'body > div:nth-of-type(1) > button:nth-of-type(1)'

test('announces ready', async ({ page, context }) => {
  await open(page, context, '<p>x</p>')

  const [ready] = await ofType(page, 'ready')
  expect(ready).toEqual({ fromFrame: true, raw: { koda: 1, type: 'ready' }, parsed: { koda: 1, type: 'ready' } })
})

test('in comment mode a click is not delivered to the mock and yields one pick', async ({ page, context }) => {
  const { frame, errors } = await open(page, context, BUTTONS)
  await comment(page, frame)
  await expect(page.frameLocator('iframe').locator('#save')).toHaveCSS('cursor', 'crosshair')

  await page.frameLocator('iframe').locator('#save').click({ position: { x: 50, y: 25 } })

  const [anchor] = await picks(page, 1)
  expect(anchor).toEqual({ mockElementId: 'card', selector: SAVE, text: 'Save changes', x: 0.25, y: 0.25, frameWidth: 800 })
  expect(await seen(frame)).toEqual([])
  await expect(page.frameLocator('iframe').locator('#save')).not.toHaveCSS('cursor', 'crosshair')
  expect(errors).toEqual([])
})

test('the mode turns itself off after one pick, and a click outside it reaches the mock', async ({ page, context }) => {
  const { frame } = await open(page, context, BUTTONS)
  const save = page.frameLocator('iframe').locator('#save')

  await save.click()
  expect(await seen(frame)).toContain('click')
  expect(await ofType(page, 'pick')).toEqual([])

  await comment(page, frame)
  await save.click()
  await picks(page, 1)
  await frame.evaluate(() => { (window as unknown as { seen: string[] }).seen.length = 0 })
  await save.click()

  expect(await seen(frame)).toContain('click')
  await picks(page, 1)
})

test('mode off leaves clicks alone', async ({ page, context }) => {
  const { frame } = await open(page, context, BUTTONS)
  await comment(page, frame)
  await comment(page, frame, false)

  await page.frameLocator('iframe').locator('#save').click()

  expect(await seen(frame)).toContain('click')
  expect(await ofType(page, 'pick')).toEqual([])
})

test('a click the mock makes itself does not spend the pick', async ({ page, context }) => {
  const { frame } = await open(page, context, BUTTONS)
  await comment(page, frame)

  await frame.evaluate(() => document.getElementById('save')?.click())
  await page.frameLocator('iframe').locator('#save').click()

  await picks(page, 1)
  expect((await seen(frame)).filter(type => type === 'click')).toHaveLength(2)
})

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true })

  test('a tap picks and the mock sees none of the gesture', async ({ page, context }) => {
    const { frame } = await open(page, context, BUTTONS)
    await comment(page, frame)

    await page.frameLocator('iframe').locator('#save').tap()

    const [anchor] = await picks(page, 1)
    expect(anchor?.selector).toBe(SAVE)
    expect(await seen(frame)).toEqual([])
  })
})

test('a click on body or html gives the selector body', async ({ page, context }) => {
  const { frame } = await open(page, context, '<!doctype html><body style="margin:0;height:100px"><i>a</i>')
  await comment(page, frame)

  await page.frameLocator('iframe').locator('html').click({ position: { x: 400, y: 500 } })

  const [anchor] = await picks(page, 1)
  expect(anchor).toEqual({ selector: 'body', text: 'a', x: 0.5, y: 1, frameWidth: 800 })
})

test('a data-mock-id that does not fit the limits is left out', async ({ page, context }) => {
  const { frame } = await open(page, context, `<body><div data-mock-id="ok"><p data-mock-id="has space">x</p></div>`)
  await comment(page, frame)

  await page.frameLocator('iframe').locator('p').click()

  const [anchor] = await picks(page, 1)
  expect(anchor).not.toHaveProperty('mockElementId')
})

test('a pick 40 levels deep anchors to an ancestor and still validates', async ({ page, context }) => {
  const mock = `<body style="margin:0">${'<div>'.repeat(40)}<b data-mock-id="deep">deep</b>${'</div>'.repeat(40)}`
  const { frame } = await open(page, context, mock)
  await comment(page, frame)

  await page.frameLocator('iframe').locator('b').click()

  const [anchor] = await picks(page, 1)
  expect(anchor?.mockElementId).toBe('deep')
  expect(anchor?.selector).toMatch(/^body( > div:nth-of-type\(1\))+$/)
  expect(anchor?.selector.length).toBeLessThanOrEqual(500)
  expect(anchor?.selector.length).toBeGreaterThan(450)
})

test('a step whose tag does not fit the grammar anchors to the parent', async ({ page, context }) => {
  const { frame } = await open(page, context, '<body><section><x_y style="display:block">odd <b>one</b></x_y></section>')
  await comment(page, frame)

  await page.frameLocator('iframe').locator('b').click()

  const [anchor] = await picks(page, 1)
  expect(anchor?.selector).toBe('body > section:nth-of-type(1)')
})

test('text keeps an emoji, drops what cannot be seen and is cut without splitting a pair', async ({ page, context }) => {
  const mock = `<body><p id="a">a\u202Eb\u200Bc\u0085d \u{1F44D}\u{FE0F} \u{1F468}\u200D\u{1F469}</p>
<p id="b">${'x'.repeat(79)}\u{1F600}tail</p>`
  const { frame } = await open(page, context, `${mock}`)

  await comment(page, frame)
  await page.frameLocator('iframe').locator('#a').click()
  await picks(page, 1)
  await comment(page, frame)
  await page.frameLocator('iframe').locator('#b').click()

  const [first, second] = await picks(page, 2)
  expect(first?.text).toBe('abcd \u{1F44D}\u{FE0F} \u{1F468}\u200D\u{1F469}')
  expect(second?.text).toBe('x'.repeat(79))
})

test('draws one marker per pin, on the element its fractions were measured against', async ({ page, context }) => {
  const { frame } = await open(page, context, BUTTONS)

  const missing = await placed(page, [
    pinAt(1, { mockElementId: 'card', selector: SAVE, x: 0.1, y: 0.2 }),
    pinAt(2, { selector: SAVE, x: 1, y: 1, hot: true }),
    pinAt(3, { mockElementId: 'note', selector: 'body > p:nth-of-type(1)', x: 0, y: 0 }),
  ])

  expect(missing).toEqual([])
  await expect(page.frameLocator('iframe').getByRole('button', { name: /^\d+$/ })).toHaveCount(3)
  await expectMarkerOn(page, frame, 1, '#save', 0.1, 0.2)
  await expectMarkerOn(page, frame, 2, '#save', 1, 1)
  await expectMarkerOn(page, frame, 3, 'p', 0, 0)
  const colour = (n: number) => marker(page, n).evaluate(button => getComputedStyle(button).backgroundColor)
  expect(await colour(2)).not.toBe(await colour(1))
  expect(await colour(3)).toBe(await colour(1))
})

test('a pin whose selector no longer points inside its element sits at that element\'s centre', async ({ page, context }) => {
  // The card of BUTTONS in a later version: the button is now wrapped, and a paragraph stands where the path led.
  const { frame } = await open(page, context, `<body style="margin:0">
<div data-mock-id="card" style="width:400px;height:200px"><span><button>Save</button></span></div>
<div><button style="width:200px;height:100px">other</button></div>`)

  const missing = await placed(page, [
    pinAt(1, { mockElementId: 'card', selector: SAVE, x: 0.1, y: 0.2 }),
    pinAt(2, { mockElementId: 'card', selector: 'body > div:nth-of-type(2) > button:nth-of-type(1)', x: 0.9, y: 0.9 }),
    pinAt(3, { mockElementId: 'card', selector: 'body', x: 0, y: 0 }),
  ])

  expect(missing).toEqual([])
  for (const n of [1, 2, 3]) await expectMarkerOn(page, frame, n, '[data-mock-id="card"]', 0.5, 0.5)
})

/** List rows as a mock writes them: every one carries the same id. */
const row = (name: string) =>
  `<li data-mock-id="row" style="display:block;width:400px;height:80px"><button id="${name}" style="border:0;width:100px;height:40px">${name}</button></li>`
const list = (...names: string[]) => `<body style="margin:0"><ul style="margin:0;padding:0">${names.map(row).join('')}</ul>`
const inRow = (n: number) => `body > ul:nth-of-type(1) > li:nth-of-type(${n})`

test('a pick in one of several rows with the same id is pinned in that row', async ({ page, context }) => {
  const { frame } = await open(page, context, list('a', 'b', 'c'))
  await comment(page, frame)
  await page.frameLocator('iframe').locator('#c').click({ position: { x: 25, y: 10 } })
  await comment(page, frame)
  // The wrapper itself, beside its button.
  await page.frameLocator('iframe').locator('li').nth(1).click({ position: { x: 300, y: 60 } })
  const [onButton, onRow] = await picks(page, 2)
  expect(onButton).toMatchObject({ mockElementId: 'row', selector: `${inRow(3)} > button:nth-of-type(1)` })
  expect(onRow).toMatchObject({ mockElementId: 'row', selector: inRow(2) })

  const pins = [onButton, onRow].map((anchor, index) => {
    const { mockElementId, selector, x, y } = anchor as Anchor
    return pinAt(index + 1, { mockElementId, selector, x, y })
  })
  expect(await placed(page, pins)).toEqual([])

  await expectMarkerOn(page, frame, 1, '#c', 0.25, 0.25)
  await expectMarkerOn(page, frame, 2, 'li:nth-of-type(2)', 0.75, 0.75)
})

test('when the picked row is gone, the pin sits at the centre of the first row with that id', async ({ page, context }) => {
  const { frame } = await open(page, context, list('a', 'b'))

  const gone = `${inRow(3)} > button:nth-of-type(1)`
  expect(await placed(page, [pinAt(1, { mockElementId: 'row', selector: gone, x: 0.25, y: 0.25 })])).toEqual([])

  await expectMarkerOn(page, frame, 1, 'li:nth-of-type(1)', 0.5, 0.5)
})

test('looks at no more than 200 elements with the same id', async ({ page, context }) => {
  const names = Array.from({ length: 201 }, (_, index) => `r${index + 1}`)
  const { frame } = await open(page, context, list(...names))

  expect(await placed(page, [
    pinAt(1, { mockElementId: 'row', selector: inRow(200), x: 0, y: 0 }),
    pinAt(2, { mockElementId: 'row', selector: inRow(201), x: 0, y: 0 }),
  ])).toEqual([])

  await expectMarkerOn(page, frame, 1, 'li:nth-of-type(200)', 0, 0)
  await expectMarkerOn(page, frame, 2, 'li:nth-of-type(1)', 0.5, 0.5)
})

test('a pin whose id no longer exists is missing, even when its selector resolves', async ({ page, context }) => {
  await open(page, context, BUTTONS)

  expect(await placed(page, [pinAt(1, { mockElementId: 'gone', selector: SAVE })])).toEqual([1])
  await expect(marker(page, 1)).toBeHidden()
})

const missingLists = async (page: Page) => (await ofType(page, 'placed')).map((entry) => {
  expect(entry.parsed, JSON.stringify(entry.raw)).not.toBeNull()
  return entry.raw.missing
})

test('reports again when the pinned elements found change', async ({ page, context }) => {
  const { frame } = await open(page, context, `${BUTTONS}<script>
window.addEventListener('message', (event) => {
  if (event.data.type === 'pins') setTimeout(() => document.getElementById('save').remove(), 50)
})</script>`)

  await placed(page, [pinAt(1, { selector: SAVE }), pinAt(2, { mockElementId: 'note' })])
  await expect.poll(() => missingLists(page)).toEqual([[], [1]])
  await expect(marker(page, 1)).toBeHidden()

  await frame.evaluate(() => { document.querySelector('p')?.removeAttribute('data-mock-id') })
  await expect.poll(() => missingLists(page)).toEqual([[], [1], [1, 2]])

  await frame.evaluate(() => {
    document.querySelector('[data-mock-id="card"]')?.append(document.createElement('button'))
    document.querySelector('p')?.setAttribute('data-mock-id', 'note')
  })
  await expect.poll(() => missingLists(page)).toEqual([[], [1], [1, 2], []])
  await expectMarkerOn(page, frame, 1, '[data-mock-id="card"] button', 0.5, 0.5)
})

test('stays quiet while the page changes without changing which pins are found', async ({ page, context }) => {
  const { frame } = await open(page, context, `${BUTTONS}<ul></ul><script>
let turn = 0
const churn = () => {
  turn += 1
  document.querySelector('ul').replaceChildren(document.createElement('li'))
  document.querySelector('p').textContent = 'A note ' + turn
  document.getElementById('save').style.width = (200 + turn % 20) + 'px'
  requestAnimationFrame(churn)
}
churn()</script>`)

  await placed(page, [pinAt(1, { selector: SAVE }), pinAt(2, { mockElementId: 'gone' })])
  await page.waitForTimeout(800)

  expect(await missingLists(page)).toEqual([[2]])
  await expectMarkerOn(page, frame, 1, '#save', 0.5, 0.5)
})

test('reports a flapping element at most once in 250 ms, and ends on the truth', async ({ page, context }) => {
  const { frame } = await open(page, context, BUTTONS)
  await placed(page, [pinAt(1, { selector: SAVE })])

  const elapsed = await frame.evaluate(() => new Promise<number>((resolve) => {
    const button = document.getElementById('save') as HTMLElement
    const card = button.parentElement as HTMLElement
    const started = performance.now()
    const flap = () => {
      if (button.isConnected) button.remove()
      else card.append(button)
      if (performance.now() - started < 1_000) { setTimeout(flap, 40); return }
      button.remove()
      resolve(performance.now() - started)
    }
    flap()
  }))
  await expect.poll(async () => (await missingLists(page)).at(-1)).toEqual([1])

  const lists = await missingLists(page)
  // The element is looked for again only every 250 ms, so which of its states are seen in between is chance.
  expect(lists.length).toBeGreaterThanOrEqual(2)
  // The answer to `pins`, then no more than one for each 250 ms of flapping and one for where it ended.
  expect(lists.length).toBeLessThanOrEqual(Math.floor(elapsed / 250) + 3)
})

test('a new pins message replaces the markers, and reports the ones it cannot find', async ({ page, context }) => {
  await open(page, context, BUTTONS)
  await placed(page, [pinAt(1), pinAt(2)])

  const missing = await placed(page, [
    pinAt(3),
    pinAt(4, { selector: 'body > table:nth-of-type(9)' }),
    pinAt(5, { mockElementId: 'gone', selector: 'body > ul:nth-of-type(1)' }),
  ])

  expect(missing).toEqual([4, 5])
  await expect(page.frameLocator('iframe').getByRole('button', { name: /^\d+$/ })).toHaveCount(1)
  await expect(marker(page, 3)).toBeVisible()
})

test('mock styles cannot hide or move the markers', async ({ page, context }) => {
  const { frame } = await open(page, context, `<style>button, div { display: none !important; position: static !important }
p { margin: 0; height: 50px }</style><body><p>x</p>`)

  await placed(page, [pinAt(1, { selector: 'body > p:nth-of-type(1)' })])

  await expect(marker(page, 1)).toBeVisible()
  await expectMarkerOn(page, frame, 1, 'p', 0.5, 0.5)
})

test('a marker click posts its number and is neither a pick nor delivered to the mock', async ({ page, context }) => {
  const { frame } = await open(page, context, BUTTONS)
  await placed(page, [pinAt(7, { selector: SAVE })])
  await comment(page, frame)

  await marker(page, 7).click()

  await expect.poll(async () => (await ofType(page, 'pin')).length).toBe(1)
  const [pin] = await ofType(page, 'pin')
  expect(pin?.parsed).toEqual({ koda: 1, type: 'pin', n: 7 })
  expect(await seen(frame)).toEqual([])
  expect(await ofType(page, 'pick')).toEqual([])
})

test('markers follow their element on scroll, nested scroll, resize and a change of the page', async ({ page, context }) => {
  const mock = `<body style="margin:0"><div id="box" style="height:200px;overflow:auto">
<div style="height:100px"></div><p style="margin:0;height:40px;width:50%">in the box</p><div style="height:600px"></div></div>
<h2 style="margin:0;height:40px">below</h2><div style="height:3000px"></div>`
  const { frame } = await open(page, context, mock)
  const inBox = 'body > div:nth-of-type(1) > p:nth-of-type(1)'
  await placed(page, [pinAt(1, { selector: inBox }), pinAt(2, { selector: 'body > h2:nth-of-type(1)' })])
  await expectMarkerOn(page, frame, 2, 'h2', 0.5, 0.5)

  await frame.evaluate(() => { (document.getElementById('box') as HTMLElement).scrollTop = 60 })
  await expectMarkerOn(page, frame, 1, 'p', 0.5, 0.5)
  await frame.evaluate(() => window.scrollTo(0, 120))
  await expectMarkerOn(page, frame, 2, 'h2', 0.5, 0.5)
  await page.evaluate(() => { (document.querySelector('iframe') as HTMLIFrameElement).style.width = '500px' })
  await expectMarkerOn(page, frame, 1, 'p', 0.5, 0.5)
  await frame.evaluate(() => { (document.getElementById('box') as HTMLElement).style.height = '300px' })
  await expectMarkerOn(page, frame, 2, 'h2', 0.5, 0.5)
  await frame.evaluate(() => {
    const old = document.querySelector('h2') as HTMLElement
    old.replaceWith(Object.assign(old.cloneNode(true) as HTMLElement, { textContent: 'new' }))
  })
  await frame.evaluate(() => window.scrollTo(0, 10))
  await expectMarkerOn(page, frame, 2, 'h2', 0.5, 0.5)
})

test('ignores a message from a child frame, its own window and one without koda: 1', async ({ page, context }) => {
  const forged = `{ koda: 1, type: 'mode', commenting: true }`
  // The child's own script posts, so the message's source is the child's window and not the mock's.
  const { frame, errors } = await open(page, context, `<body><p>x</p><script>
window.addEventListener('message', (event) => {
  const child = document.getElementById('child')
  if (child && event.source === child.contentWindow) window.fromChild = true
})
function forge() {
  window.postMessage(${forged}, '*')
  window.dispatchEvent(new MessageEvent('message', { data: ${forged}, source: window.parent }))
}
</script><iframe id="child" srcdoc="<script>parent.postMessage(${forged}, '*')</script>"></iframe>`)

  await expect.poll(() => frame.evaluate(() => (window as unknown as { fromChild?: boolean }).fromChild)).toBe(true)
  await frame.evaluate(() => (window as unknown as { forge: () => void }).forge())
  await send(page, { type: 'mode', commenting: true })
  await send(page, { koda: 2, type: 'mode', commenting: true })
  await send(page, { koda: 1, type: 'mode', commenting: 'yes' })
  await send(page, null)
  await placed(page, [])

  expect(await frame.evaluate(() => document.documentElement.className)).toBe('')
  expect(errors).toEqual([])
})

const BAD_PINS: ReadonlyArray<readonly [name: string, pins: unknown]> = [
  ['an invalid selector', [pinAt(1), pinAt(2, { selector: 'body, *' })]],
  ['a selector over 500 characters', [pinAt(1, { selector: `body${' > div:nth-of-type(1)'.repeat(30)}` })]],
  ['501 pins', Array.from({ length: 501 }, (_, index) => pinAt((index % 500) + 1))],
  ['a number out of range', [pinAt(501)]],
  ['a repeated number', [pinAt(1), pinAt(1)]],
  ['a fraction out of range', [pinAt(1, { x: 1.5 })]],
  ['a fraction that is not a number', [pinAt(1, { y: Number.NaN })]],
  ['a bad element id', [pinAt(1, { mockElementId: 'a"]' })]],
  ['a hole', new Array(2)],
  ['no list', 'pins'],
]

test('a pins message with anything invalid is ignored whole, without throwing', async ({ page, context }) => {
  const { errors } = await open(page, context, '<body><p>x</p>')
  await placed(page, [pinAt(9)])

  for (const [, pins] of BAD_PINS) await send(page, { koda: 1, type: 'pins', pins })
  // The next good message is answered after all the bad ones have been handled.
  await placed(page, [pinAt(8)])

  expect(await ofType(page, 'placed')).toHaveLength(2)
  expect(errors).toEqual([])
})

test('500 pins are accepted and every missing number is reported', async ({ page, context }) => {
  await open(page, context, '<body>')

  const missing = await placed(page, Array.from({ length: 500 }, (_, index) =>
    pinAt(index + 1, { selector: 'body > p:nth-of-type(1)' })))

  expect(missing).toHaveLength(500)
})

// The mock's script shares the frame, so what it posts has the same source and origin as what the helper posts:
// by content the two cannot be told apart. The defence is on the page: a pick only opens the composer, which the
// person sees and has to submit. A later task tests that.
test('a mock can forge a pick', async ({ page, context }) => {
  const anchor = { selector: 'body', text: 'forged', x: 0, y: 0, frameWidth: 800 }
  await open(page, context, `<body><script>parent.postMessage({ koda: 1, type: 'pick', anchor: ${JSON.stringify(anchor)} }, '*')</script>`)

  expect(await picks(page, 1)).toEqual([anchor])
})

test('a link is still cancelled when the mock stops the click early, and in comment mode it is picked', async ({ page, context }) => {
  const { frame, leaks } = await open(page, context, `<body><a href="http://leak.test/a">go</a><script>
window.addEventListener('click', event => event.stopImmediatePropagation(), true)</script>`)
  const link = page.frameLocator('iframe').locator('a')

  await link.click()
  await comment(page, frame)
  await link.click()

  const [anchor] = await picks(page, 1)
  expect(anchor?.selector).toBe('body > a:nth-of-type(1)')
  expect(frame.url()).toBe('about:srcdoc')
  expect(leaks).toEqual([])
})

test('the lock-down still holds: origin is null, the api is out of reach, location.href goes nowhere', async ({ page, context }) => {
  const { frame, leaks } = await open(page, context, '<body><p>x</p>')

  const inside = await frame.evaluate(async () => ({
    origin: window.origin,
    api: await fetch('http://koda.test/api/auth/me').then(() => 'resolved', () => 'rejected'),
  }))
  await frame.evaluate(() => { location.href = 'http://leak.test/x' }).catch(() => {})
  await page.waitForTimeout(1_000)

  expect(inside).toEqual({ origin: 'null', api: 'rejected' })
  expect(leaks).toEqual([])
  expect(page.url()).toBe(APP_URL)
})
