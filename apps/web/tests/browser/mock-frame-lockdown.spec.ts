import { createSocket } from 'node:dgram'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, expect, test as base } from '@playwright/test'
import type { BrowserContext, Frame, Page } from '@playwright/test'
import { APP_FRAME_POLICY } from '../../lib/frame-policy'
import { buildMockSrcdoc, MOCK_FRAME_SANDBOX } from '../../lib/mock-frame'

/**
 * Proves in a real browser what a mock can and cannot send out of its frame. No server and no network:
 * `koda.test` and `leak.test` are served by request routing, and `leak.test` also resolves to a loopback
 * socket, which sees what routing cannot (a WebSocket, a preconnect). The frame has the attributes of
 * `components/fleet/mocks/MockFrame.vue`, and the page carries the header the web app sends.
 */

const APP_URL = 'http://koda.test/'
const LEAK_HOST = 'leak.test'
const SETTLE_MS = 1_000
const READY = 'mock-ready'

const resolveLeakHost = (port: number) => `--host-resolver-rules=MAP ${LEAK_HOST} 127.0.0.1:${port}`

interface Listener { port: number, connections: string[] }

const test = base.extend<object, { listener: Listener }>({
  // Playwright reads a fixture's needs from its first parameter, so it must be a pattern even when empty.
  // eslint-disable-next-line no-empty-pattern
  listener: [async ({}, use) => {
    const connections: string[] = []
    const server = createServer((socket) => {
      connections.push(`socket to ${LEAK_HOST}`)
      socket.on('error', () => {})
      socket.destroy()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    await use({ port: (server.address() as AddressInfo).port, connections })
    server.close()
  }, { scope: 'worker' }],
  launchOptions: [async ({ listener }, use) => {
    await use({ args: [resolveLeakHost(listener.port)] })
  }, { scope: 'worker' }],
})

test.beforeEach(({ listener }) => {
  listener.connections.length = 0
})

/** `attempt` runs after `markup` is parsed; a refused escape may throw, which must not hide the signal. */
const escapeMock = (markup: string, attempt = '') =>
  `<!doctype html><body>${markup}<script>try { ${attempt} } catch (e) {} console.info('${READY}')</script>`

const scripted = (attempt: string) => escapeMock('', attempt)
const clicked = (link: string) => escapeMock(link, "document.querySelector('a').click()")

const ESCAPES: ReadonlyArray<readonly [name: string, mock: string]> = [
  ['location.href', scripted("location.href = 'http://leak.test/a?d=1'")],
  ['location.replace', scripted("location.replace('http://leak.test/b')")],
  ['meta refresh', escapeMock('<meta http-equiv="refresh" content="0;url=http://leak.test/c">')],
  ['clicked link', clicked('<a href="http://leak.test/d">go</a>')],
  ['clicked target=_blank link', clicked('<a href="http://leak.test/d2" target="_blank">go</a>')],
  ['window.open', scripted("window.open('http://leak.test/e')")],
  ['form submit', escapeMock('<form action="http://leak.test/f"></form>', "document.querySelector('form').submit()")],
  ['top.location', scripted("top.location = 'http://leak.test/g'")],
  ['parent.location', scripted("parent.location = 'http://leak.test/h'")],
  ['fetch', scripted("fetch('http://leak.test/i').catch(() => {})")],
  ['image', scripted("new Image().src = 'http://leak.test/j'")],
  ['sendBeacon', scripted("navigator.sendBeacon('http://leak.test/k')")],
  ['WebSocket', scripted("new WebSocket('ws://leak.test/l')")],
  ['link prefetch', escapeMock('<link rel="prefetch" href="http://leak.test/m">')],
  ['nested iframe', escapeMock('<iframe src="http://leak.test/n"></iframe>')],
]

const attribute = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')

const appPage = (mock: string) =>
  `<!doctype html><body><iframe sandbox="${MOCK_FRAME_SANDBOX}" srcdoc="${attribute(buildMockSrcdoc(mock))}" referrerpolicy="no-referrer"></iframe>`

/** Serves both fake hosts and returns the live list of requests that reached the outside one. */
async function routeHosts(context: BrowserContext, mock: string): Promise<string[]> {
  const leaks: string[] = []
  // The catch-all goes first: Playwright tries the newest route first.
  await context.route('**/*', route => route.abort())
  await context.route(APP_URL, route => route.fulfill({
    contentType: 'text/html',
    headers: { 'content-security-policy': APP_FRAME_POLICY },
    body: appPage(mock),
  }))
  // Open to any origin, so a refusal inside the frame comes from the frame's policy and not from CORS.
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

async function mockFrame(page: Page): Promise<Frame> {
  const frame = await (await page.waitForSelector('iframe')).contentFrame()
  if (!frame) throw new Error('the page has no mock frame')
  return frame
}

test('a plain mock renders and its script runs', async ({ page, context }) => {
  await routeHosts(context, `<!doctype html><body><h1 id="t">hello</h1><script>document.getElementById('t').textContent='ran'</script>`)
  await page.goto(APP_URL)

  await expect(page.frameLocator('iframe').locator('#t')).toHaveText('ran')
})

test('the frame has no origin, no cookie and no way to the koda api', async ({ page, context }) => {
  await context.addCookies([{ name: 'koda_token', value: 'secret', url: APP_URL }])
  await routeHosts(context, '<!doctype html><body><h1 id="t">hello</h1>')
  await page.goto(APP_URL)
  await expect(page.frameLocator('iframe').locator('#t')).toHaveText('hello')

  const seen = await (await mockFrame(page)).evaluate(async () => {
    let cookie = ''
    try { cookie = document.cookie }
    catch { /* a sandboxed document may refuse the read */ }
    const api = await fetch('http://koda.test/api/auth/me').then(() => 'resolved', () => 'rejected')
    return { origin: window.origin, cookie, api }
  })

  expect(seen).toEqual({ origin: 'null', cookie: '', api: 'rejected' })
})

// Without this, a listener that never sees anything would make the socket assertions pass for free.
test('the loopback socket sees a connection made outside the frame', async ({ page, context, listener }) => {
  await routeHosts(context, '<!doctype html><body>')
  await page.goto(APP_URL)

  await page.evaluate(() => { new WebSocket('ws://leak.test/control') })

  await expect.poll(() => listener.connections.length).toBeGreaterThan(0)
})

for (const [name, mock] of ESCAPES) {
  test(`nothing leaves the frame: ${name}`, async ({ page, context, listener }) => {
    const leaks = await routeHosts(context, mock)
    const popups: Page[] = []
    context.on('page', (opened) => { if (opened !== page) popups.push(opened) })
    const ready = page.waitForEvent('console', message => message.text() === READY)

    await page.goto(APP_URL)
    await ready
    await page.waitForTimeout(SETTLE_MS)

    expect([...leaks, ...listener.connections]).toEqual([])
    expect(popups).toHaveLength(0)
    expect(page.frames().map(frame => frame.url()).filter(url => url.includes(LEAK_HOST))).toEqual([])
    expect(page.url()).toBe(APP_URL)
  })
}

const clickByScript = (frame: Frame, id: string) =>
  frame.evaluate(target => document.getElementById(target)?.click(), id)

async function expectMockIntact(page: Page, frame: Frame) {
  await page.waitForTimeout(SETTLE_MS)
  expect(frame.url()).toBe('about:srcdoc')
  await expect(page.frameLocator('iframe').locator('#sec')).toHaveText('Section')
  expect(page.url()).toBe(APP_URL)
}

for (const href of ['/settings', '', 'http://leak.test/z']) {
  test(`a clicked link leaves the mock in its frame: href="${href}"`, async ({ page, context, listener }) => {
    const leaks = await routeHosts(context, `<!doctype html><body><a id="l" href="${href}">go</a><h2 id="sec">Section</h2>`)
    await page.goto(APP_URL)
    const frame = await mockFrame(page)

    await page.frameLocator('iframe').locator('#l').click()

    await expectMockIntact(page, frame)
    expect([...leaks, ...listener.connections]).toEqual([])
  })
}

test('a clicked image map area leaves the mock in its frame', async ({ page, context }) => {
  await routeHosts(context, `<!doctype html><body><h2 id="sec">Section</h2>
<img usemap="#m" width="100" height="100" src="data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==">
<map name="m"><area shape="rect" coords="0,0,100,100" href="/settings"></map>`)
  await page.goto(APP_URL)
  const frame = await mockFrame(page)

  await page.frameLocator('iframe').locator('img').click()

  await expectMockIntact(page, frame)
})

/** A long page with in-page links; in a `srcdoc` document their URL resolves against the embedding page. */
const ANCHOR_MOCK = `<!doctype html><body><a id="l" href="#sec"><span>go</span></a><a id="top" href="#">top</a>
<a id="named" href="#old%20style">named</a><a id="bad" href="#%E0%A4%A">bad</a>
<div style="height:3000px"></div><h2 id="sec">Section</h2><div style="height:3000px"></div>
<a name="old style">Old</a><div style="height:3000px"></div>`

for (const how of ['script click', 'real click'] as const) {
  test(`an in-page link scrolls within the mock: ${how}`, async ({ page, context }) => {
    await routeHosts(context, ANCHOR_MOCK)
    await page.goto(APP_URL)
    const mock = page.frameLocator('iframe')
    await expect(mock.locator('#sec')).not.toBeInViewport()
    const frame = await mockFrame(page)

    if (how === 'real click') await mock.locator('#l span').click()
    else await clickByScript(frame, 'l')

    await expect(mock.locator('#sec')).toBeInViewport()
    await expectMockIntact(page, frame)
  })
}

test('an in-page link reaches an a[name] target', async ({ page, context }) => {
  await routeHosts(context, ANCHOR_MOCK)
  await page.goto(APP_URL)
  const frame = await mockFrame(page)

  await page.frameLocator('iframe').locator('#named').click()

  await expect(page.frameLocator('iframe').locator('a[name]')).toBeInViewport()
  await expectMockIntact(page, frame)
})

test('a bare or malformed fragment leaves the mock intact and raises nothing', async ({ page, context }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await routeHosts(context, ANCHOR_MOCK)
  await page.goto(APP_URL)
  const frame = await mockFrame(page)

  await page.frameLocator('iframe').locator('#top').click()
  await clickByScript(frame, 'bad')

  await expectMockIntact(page, frame)
  expect(errors).toEqual([])
})

// KNOWN GAP: section 5.4, "What the frame cannot stop", of
// docs/superpowers/specs/2026-12-23-mock-artifacts-design.md. These two tests assert that the contact HAPPENS,
// so that the day a browser or a change of ours stops it, they fail and say so.

// The default headless shell and a throwaway context both suppress preconnect, which would make this look safe.
// It takes the full Chromium build with a profile on disk. `dns-prefetch` also triggers a lookup there, which a
// socket cannot see (second whole-branch review, 2026-12-23), so only preconnect is asserted.
test('KNOWN GAP: a link hint contacts an outside host without any script', async ({ listener }) => {
  const profile = await mkdtemp(join(tmpdir(), 'koda-mock-frame-'))
  try {
    const context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium',
      args: [resolveLeakHost(listener.port)],
    })
    try {
      await routeHosts(context, '<!doctype html><head><link rel="preconnect" href="http://leak.test"></head>')
      const page = await context.newPage()
      await page.goto(APP_URL)

      await expect.poll(() => listener.connections.length).toBeGreaterThan(0)
    }
    finally {
      await context.close()
    }
  }
  finally {
    await rm(profile, { recursive: true, force: true })
  }
})

// WebRTC is governed by neither the mock's content policy nor the app's, and Chromium does not implement the
// `webrtc 'block'` directive. A mock can send packets to an address it chooses.
test('KNOWN GAP: WebRTC reaches an outside address', async ({ page, context }) => {
  const stun = createSocket('udp4')
  let packets = 0
  stun.on('message', () => { packets += 1 })
  await new Promise<void>(resolve => stun.bind(0, '127.0.0.1', resolve))
  try {
    await routeHosts(context, scripted(`
      const peer = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:${stun.address().port}' }] })
      peer.createDataChannel('x')
      peer.createOffer().then(offer => peer.setLocalDescription(offer))`))

    await page.goto(APP_URL)

    await expect.poll(() => packets).toBeGreaterThan(0)
  }
  finally {
    stun.close()
  }
})
