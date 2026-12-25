import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { nextTick } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { buildMockSrcdoc } from '~/lib/mock-frame'

const frameFile = webFile('components', 'fleet', 'mocks', 'MockFrame.vue')
const html = '<!doctype html><section id="inner" onclick="steal()"><h2>Inside the mock</h2></section>'

const mountFrame = (width: number | 'fit' = 'fit') =>
  mountSfc(frameFile, { props: { html, width, title: 'Inbox row' }, globals: { useI18n: enI18n }, components: { ...uiStubs } })

/** The props of the first node matching `selector`; empty when there is none, so assertions fail loudly. */
const propsOf = (app: Mounted, selector: string): Record<string, unknown> => app.one(selector)?.props ?? {}
const WRAPPER = '[data-testid="mock-frame"]'

describe('MockFrame', () => {
  test('renders an iframe with sandbox exactly "allow-scripts" and the built srcdoc', () => {
    const app = mountFrame()
    const frame = propsOf(app, 'iframe')
    expect(frame.sandbox).toBe('allow-scripts')
    expect(frame.srcdoc).toBe(buildMockSrcdoc(html))
    expect(frame.referrerpolicy).toBe('no-referrer')
    for (const forbidden of ['src', 'allow', 'allowfullscreen']) expect(frame).not.toHaveProperty(forbidden)
    app.unmount()
  })

  test('never renders the mock with v-html', () => {
    const app = mountFrame()
    expect(app.find('section')).toHaveLength(0)
    expect(app.find('h2')).toHaveLength(0)
    const walk = (node: typeof app.root): boolean =>
      'innerHTML' in node.props || node.children.some(walk)
    expect(walk(app.root)).toBe(false)
    app.unmount()
  })

  test('applies the chosen width and labels the frame', () => {
    const app = mountFrame(390)
    expect(propsOf(app, WRAPPER).style).toEqual({ maxWidth: '390px' })
    expect(app.text()).toContain('Locked frame: cannot reach koda or load outside content')
    expect(propsOf(app, 'iframe').title).toBe('Inbox row')
    app.unmount()
  })

  test('says so when there is no room for the chosen width', async () => {
    const g = globalThis as Record<string, unknown>
    let resized: () => void = () => undefined
    const disconnect = jest.fn()
    g.ResizeObserver = class { constructor(run: () => void) { resized = run } observe = (): void => undefined; disconnect = disconnect }
    try {
      const app = mountFrame(1280)
      const at = async (clientWidth: number): Promise<string | undefined> => {
        Object.assign(app.one(WRAPPER) ?? {}, { clientWidth })
        resized()
        await nextTick()
        const note = app.one('[data-testid="mock-frame-narrowed"]')
        return note && app.textOf(note)
      }
      expect(await at(832)).toBe('Shown at 832 px. There is no room for 1280 px in this window.')
      expect(await at(1280)).toBeUndefined()
      app.unmount()
      expect(disconnect).toHaveBeenCalledTimes(1)
    } finally {
      delete g.ResizeObserver
    }
  })

  test('uses the full width for "fit"', () => {
    const app = mountFrame('fit')
    expect(propsOf(app, WRAPPER).style).toEqual({ maxWidth: '100%' })
    app.unmount()
  })
})

describe('MockFrame conversation with the frame', () => {
  const g = globalThis as Record<string, unknown>
  let listeners: ((event: unknown) => void)[] = []
  let app: Mounted | null = null

  beforeEach(() => {
    jest.useFakeTimers()
    listeners = []
    g.window = {
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        if (type === 'message') listeners = [...listeners, listener]
      },
      removeEventListener: (_type: string, listener: (event: unknown) => void) => {
        listeners = listeners.filter(entry => entry !== listener)
      },
    }
  })
  afterEach(() => {
    app?.unmount()
    app = null
    delete g.window
    jest.useRealTimers()
  })

  const pins = [{ n: 1, selector: 'body', x: 0.1, y: 0.2, hot: false }]

  function open(props: Record<string, unknown> = {}) {
    const mounted = mountSfc(frameFile, {
      props: { html, width: 'fit', title: 'Inbox row', commenting: false, pins, ...props },
      globals: { useI18n: enI18n },
      components: { ...uiStubs },
    })
    app = mounted
    const postMessage = jest.fn()
    const contentWindow = { postMessage }
    const attach = (): void => { Object.assign(mounted.one('iframe') ?? {}, { contentWindow }) }
    attach()
    const say = async (data: unknown, source: unknown = contentWindow): Promise<void> => {
      for (const listener of listeners) listener({ data, source })
      await nextTick()
    }
    const load = async (): Promise<void> => {
      (mounted.one('iframe')?.props.onLoad as () => void)()
      await nextTick()
    }
    const posted = (): unknown[] => postMessage.mock.calls.map(call => call[0])
    return { mounted, say, load, postMessage, posted, attach }
  }

  const ready = { koda: 1, type: 'ready' }
  const picked = { koda: 1, type: 'pick', anchor: { selector: 'body', text: 'Hi', x: 0.5, y: 0.5, frameWidth: 800 } }

  test('adds one message listener and removes it on unmount', () => {
    const { mounted } = open()
    expect(listeners).toHaveLength(1)
    mounted.unmount()
    app = null
    expect(listeners).toHaveLength(0)
  })

  test('posts nothing before ready, then mode and pins with target origin "*" after every ready', async () => {
    const { say, postMessage, posted, mounted } = open()
    mounted.setProps({ commenting: true })
    await nextTick()
    expect(postMessage).not.toHaveBeenCalled()
    await say(ready)
    const expected = [{ koda: 1, type: 'mode', commenting: true }, { koda: 1, type: 'pins', pins }]
    expect(posted()).toEqual(expected)
    expect(postMessage.mock.calls.every(call => call[1] === '*')).toBe(true)
    jest.advanceTimersByTime(500)
    await say(ready)
    expect(posted()).toEqual([...expected, ...expected])
    expect(mounted.emitted('ready')).toHaveLength(2)
  })

  const pinPosts = (posted: unknown[]): number =>
    posted.filter(message => (message as { type: string }).type === 'pins').length

  test('answers a burst of 1,000 ready messages with at most two posts of the pins', async () => {
    const { say, posted } = open()
    for (let i = 0; i < 1000; i += 1) await say(ready)
    expect(pinPosts(posted())).toBe(1)
    jest.advanceTimersByTime(500)
    expect(pinPosts(posted())).toBe(2)
    jest.advanceTimersByTime(5000)
    expect(pinPosts(posted())).toBe(2)
  })

  test('answers a ready inside the window once, at its end, with what the page has then', async () => {
    const { say, posted, mounted } = open()
    await say(ready)
    jest.advanceTimersByTime(100)
    await say(ready)
    mounted.setProps({ commenting: true })
    await nextTick()
    const before = posted().length
    jest.advanceTimersByTime(399)
    expect(posted()).toHaveLength(before)
    jest.advanceTimersByTime(1)
    expect(posted().slice(before)).toEqual([{ koda: 1, type: 'mode', commenting: true }, { koda: 1, type: 'pins', pins }])
    jest.advanceTimersByTime(500)
    await say(ready)
    expect(posted()).toHaveLength(before + 4)
  })

  test('answers the first ready of a new document at once, and posts nothing after unmount', async () => {
    const { say, posted, mounted, attach } = open()
    await say(ready)
    await say(ready)
    mounted.setProps({ html: '<p>next</p>' })
    await nextTick()
    attach()
    await say(ready)
    expect(pinPosts(posted())).toBe(2)
    await say(ready)
    mounted.unmount()
    app = null
    jest.advanceTimersByTime(5000)
    expect(pinPosts(posted())).toBe(2)
  })

  test('posts a change of mode or pins, with only the protocol keys', async () => {
    const { say, posted, mounted } = open()
    await say(ready)
    mounted.setProps({ commenting: true, pins: [{ ...pins[0], hot: true, body: 'secret', author: 'Mei' }] })
    await nextTick()
    const messages = posted() as Record<string, unknown>[]
    expect(messages).toHaveLength(4)
    for (const message of messages) {
      const allowed = message.type === 'mode' ? ['commenting', 'koda', 'type'] : ['koda', 'pins', 'type']
      expect(Object.keys(message).sort()).toEqual(allowed)
      for (const pin of (message.pins ?? []) as Record<string, unknown>[]) {
        expect(Object.keys(pin).every(key => ['n', 'mockElementId', 'selector', 'x', 'y', 'hot'].includes(key))).toBe(true)
      }
    }
  })

  test('emits pick, pin and placed from its own frame only', async () => {
    const { say, mounted } = open()
    await say(picked, {})
    await say(picked, null)
    expect(mounted.emitted()).toEqual([])
    await say({ koda: 1, type: 'pick' })
    await say('hello')
    expect(mounted.emitted()).toEqual([])
    await say(picked)
    await say({ koda: 1, type: 'pin', n: 1 })
    await say({ koda: 1, type: 'placed', missing: [1] })
    expect(mounted.emitted('pick')).toEqual([[picked.anchor]])
    expect(mounted.emitted('pin')).toEqual([[1]])
    expect(mounted.emitted('placed')).toEqual([[[1]]])
  })

  const notice = (mounted: Mounted): boolean => mounted.text().includes('The mock did not start. Reload.')

  test('says the mock did not start when no ready arrives within 3 seconds of loading', async () => {
    const { mounted, load, say } = open()
    await load()
    jest.advanceTimersByTime(2999)
    await nextTick()
    expect(notice(mounted)).toBe(false)
    jest.advanceTimersByTime(1)
    await nextTick()
    expect(notice(mounted)).toBe(true)
    await say(ready)
    expect(notice(mounted)).toBe(false)
  })

  test('shows no notice when ready came before the load event', async () => {
    const { mounted, load, say } = open()
    await say(ready)
    await load()
    jest.advanceTimersByTime(5000)
    await nextTick()
    expect(notice(mounted)).toBe(false)
  })

  test('the notice button reloads the frame and waits for a new ready', async () => {
    const { mounted, load, say, postMessage, attach } = open()
    await load()
    jest.advanceTimersByTime(3000)
    await nextTick()
    const before = mounted.one('iframe')
    ;(mounted.one('[data-testid="mock-frame-reload"]')?.props.onClick as () => void)()
    await nextTick()
    expect(mounted.one('iframe')).not.toBe(before)
    expect(notice(mounted)).toBe(false)
    attach()
    await say(ready)
    expect(postMessage).toHaveBeenCalled()
  })

  const scroll = (y: unknown) => ({ koda: 1, type: 'scroll', x: 0, y })
  const restores = (posted: unknown[]): unknown[] =>
    posted.filter(message => (message as { type: string }).type === 'restoreScroll')
  const restore = { x: 3, y: 400 }
  const restoreMessage = { koda: 1, type: 'restoreScroll', x: 3, y: 400 }

  test('reports each valid scroll position of its own frame, and nothing for an invalid one', async () => {
    const { say, mounted, posted } = open()
    await say(scroll(10), {})
    await say(scroll(-1))
    await say(scroll(1.5))
    await say(scroll('7'))
    await say({ ...scroll(1), extra: 1 })
    expect(mounted.emitted()).toEqual([])
    await say(scroll(20))
    await say(scroll(-5))
    expect(mounted.emitted('scrolled')).toEqual([[{ x: 0, y: 20 }]])
    expect(posted()).toEqual([])
  })

  test('drops scroll messages beyond ten a second, queueing none', async () => {
    const { say, mounted } = open()
    for (let i = 0; i < 200; i += 1) await say(scroll(i))
    const kept = () => (mounted.emitted('scrolled') ?? []).map(args => (args as { y: number }[])[0]?.y)
    expect(kept()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(jest.getTimerCount()).toBe(0)
    jest.advanceTimersByTime(1000)
    expect(kept()).toHaveLength(10)
    await say(scroll(500))
    expect(kept()).toHaveLength(11)
    expect(kept().at(-1)).toBe(500)
  })

  test('starts the count again for a new document', async () => {
    const { say, mounted, attach } = open()
    for (let i = 0; i < 20; i += 1) await say(scroll(i))
    mounted.setProps({ html: '<p>next</p>' })
    await nextTick()
    attach()
    await say(scroll(77))
    expect(mounted.emitted('scrolled')).toHaveLength(11)
  })

  test('sends the restore once, after the first ready, with only its numbers', async () => {
    const { say, posted } = open({ restoreScroll: { ...restore, body: 'secret' } })
    expect(posted()).toEqual([])
    await say(ready)
    expect(restores(posted())).toEqual([restoreMessage])
    expect((posted().at(-1) as { type: string }).type).toBe('restoreScroll')
    for (let i = 0; i < 50; i += 1) await say(ready)
    jest.advanceTimersByTime(5000)
    await say(ready)
    expect(restores(posted())).toHaveLength(1)
  })

  test('sends no restore when the prop is null, nor when it is set after the ready', async () => {
    const { say, posted, mounted } = open({ restoreScroll: null })
    await say(ready)
    mounted.setProps({ restoreScroll: restore })
    await nextTick()
    jest.advanceTimersByTime(500)
    await say(ready)
    expect(restores(posted())).toEqual([])
  })

  test('sends the restore again only for a new document', async () => {
    const { say, posted, mounted, attach } = open({ restoreScroll: restore })
    await say(ready)
    mounted.setProps({ html: '<p>next</p>', restoreScroll: { x: 0, y: 9 } })
    await nextTick()
    attach()
    await say(ready)
    expect(restores(posted())).toEqual([restoreMessage, { koda: 1, type: 'restoreScroll', x: 0, y: 9 }])
  })

  test('starts at the top after the reload button', async () => {
    const { mounted, load, say, posted, attach } = open({ restoreScroll: restore })
    await load()
    jest.advanceTimersByTime(3000)
    await nextTick()
    ;(mounted.one('[data-testid="mock-frame-reload"]')?.props.onClick as () => void)()
    await nextTick()
    attach()
    await say(ready)
    expect(restores(posted())).toEqual([])
  })
})
