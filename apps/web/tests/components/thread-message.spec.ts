import { describe, expect, test } from '@jest/globals'
import { createRequire } from 'node:module'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode } from '../helpers/mount-sfc'
import { enI18n, i18nStub, uiStubs } from '../helpers/fleet-harness'
import type { ChatMessageDto } from '~/lib/thread-types'

const requireFromVue = createRequire(require.resolve('vue'))
const compilerDom = requireFromVue('@vue/compiler-dom') as { parse: (html: string) => { children: HtmlNode[] } }

interface HtmlNode { type: number; tag?: string; children?: HtmlNode[]; content?: string }

const componentFile = webFile('components', 'fleet', 'threads', 'ThreadMessage.vue')
const message = (overrides: Partial<ChatMessageDto>): ChatMessageDto => ({
  id: 'm1', seq: 1, jobId: null, turnId: null, role: 'assistant', authorUserId: null,
  clientMessageId: null, content: '', toolSummary: null, status: 'complete', errorReason: null,
  usage: null, costUsd: null, costSource: null, createdAt: '2026-10-14T00:00:00.000Z', ...overrides,
})

function mountMessage(
  value: ChatMessageDto,
  i18n: () => { t: (key: string, named?: Record<string, unknown>) => string; te?: (key: string) => boolean } = () => i18nStub(),
  /** branch fix B5: what the page resolved about this viewer; absent, the standalone mount shows the control. */
  authority: { canDiscard?: boolean; steered?: boolean } = {},
) {
  return mountSfc(componentFile, {
    props: { message: value, ...authority }, components: uiStubs,
    alias: {
      '~/lib/thread-markdown': {
        renderThreadMarkdown: (content: string) => {
          const code = /^```(?:[a-zA-Z]*)\n([\s\S]*?)\n```$/.exec(content)
          return code ? `<pre><code>${code[1]}</code></pre>` : content
        },
      },
    },
    globals: { useI18n: i18n },
  })
}

function descendants(node: HtmlNode): HtmlNode[] {
  return (node.children ?? []).flatMap(child => [child, ...descendants(child)])
}

function htmlElements(app: { root: FakeNode }): HtmlNode[] {
  const strings: string[] = []
  const visit = (node: FakeNode): void => {
    if (typeof node.props.innerHTML === 'string') strings.push(node.props.innerHTML)
    node.children.forEach(visit)
  }
  visit(app.root)
  return strings.flatMap(html => compilerDom.parse(html).children.flatMap(node => [node, ...descendants(node)]))
}

describe('US-002 turn timing', () => {
  test('AC-5: both timings render the localized timing sentence', () => {
    const app = mountMessage(message({ firstTextAt: '2026-10-14T00:00:03.200Z', turnEndedAt: '2026-10-14T00:00:41.000Z' }), () => enI18n())
    expect(app.text()).toContain('First text 3.2 s · done in 41 s')
    expect(app.one('[data-testid="thread-turn-timing"]')).toBeDefined()
    app.unmount()
  })
  test('AC-6: one available timestamp selects its own localized variant, including failure without turn_end', () => {
    const total = mountMessage(message({ turnEndedAt: '2026-10-14T00:00:41.000Z' }), () => enI18n())
    expect(total.text()).toContain('Done in 41 s')
    total.unmount()
    const first = mountMessage(message({ status: 'errored', firstTextAt: '2026-10-14T00:00:03.200Z', turnEndedAt: null }), () => enI18n())
    expect(first.text()).toContain('First text 3.2 s')
    first.unmount()
  })
  test('AC-7: no timing line for historical assistant or user rows', () => {
    for (const value of [message({ firstTextAt: null, turnEndedAt: null }), message({ role: 'user', firstTextAt: '2026-10-14T00:00:03.200Z' })]) {
      const app = mountMessage(value, () => enI18n())
      expect(app.one('[data-testid="thread-turn-timing"]')).toBeUndefined()
      app.unmount()
    }
  })
})

describe('a thread that could not get its secrets', () => {
  test.each([
    ['secret_store_unavailable', 'The secret store cannot be reached, so the thread did not start. Send the message again.'],
    ['variables_limit', 'This thread has more secrets, or larger ones, than it can receive. Someone who manages the secrets must remove some.'],
    ['variables_timeout', 'The secrets of this thread did not arrive in time, so it did not start. Send the message again.'],
  ])('words %s', (errorReason, text) => {
    const app = mountMessage(message({ role: 'user', status: 'errored', errorReason }), () => enI18n())
    expect(app.text()).toContain(text)
    expect(app.text()).not.toContain(errorReason)
    app.unmount()
  })
})

describe('US-020 expansion notes', () => {
  test('AC-4/5: user input expansion renders prompt and mention ref with note as text', () => {
    const app = mountMessage(message({ role: 'user', inputExpansion: { prompt: { serverId: 'docs', name: 'review' }, mentions: [{ ref: 'docs:docs://guide/intro', status: 'attached', note: '12 lines' }] } }))
    expect(app.text()).toContain('/docs:review')
    expect(app.text()).toContain('docs:docs://guide/intro')
    expect(app.text()).toContain('12 lines')
    expect(app.one('[data-testid="thread-message-expansion"]')).toBeDefined()
    app.unmount()
  })
  test('AC-6: null expansion renders no expansion block', () => {
    const app = mountMessage(message({ role: 'user', inputExpansion: null }))
    expect(app.one('[data-testid="thread-message-expansion"]')).toBeUndefined()
    app.unmount()
  })
})

describe('US-016 refusal translations', () => {
  test('model catalog errors show a recovery suggestion', () => {
    const app = mountMessage(message({ role: 'assistant', status: 'errored', errorReason: 'model_not_found' }), () => enI18n())
    expect(app.text()).toContain('Choose another model')
    app.unmount()
  })
  test('AC-1: cost-cap error reason renders refusal copy', () => {
    const app = mountMessage(message({ role: 'user', status: 'errored', errorReason: 'threads.costCap' }), () => enI18n())
    expect(app.text()).toContain('The cost cap has been reached.')
    app.unmount()
  })

  test('AC-2: permissions error reason renders refusal copy', () => {
    const app = mountMessage(message({ role: 'user', status: 'errored', errorReason: 'permissions' }), () => enI18n())
    expect(app.text()).toContain('You do not have permission to send this message.')
    app.unmount()
  })

  test.each(['foo.bar', 'constructor', 'toString'])('AC-3: unknown error reason %s renders generic copy but not the raw key', (reason) => {
    const app = mountMessage(message({ role: 'user', status: 'errored', errorReason: reason }), () => enI18n())
    expect(app.text()).toContain('This message could not be sent.')
    expect(app.text()).not.toContain(reason)
    app.unmount()
  })
})

describe('US-003 ThreadMessage overflow and interpolation', () => {
  test('AC-1: assistant code block scrolls inside a constrained message root', () => {
    const line = 'x'.repeat(300)
    const app = mountMessage(message({ content: ['```ts', line, '```'].join('\n') }))
    const body = app.find('[data-testid="thread-message"]')[0]
    expect(body).toBeDefined()
    expect(String(body?.props.class)).toContain('min-w-0')
    expect(String(body?.props.class)).toContain('max-w-full')
    const assistantBody = app.root.children.flatMap(node => node.children).find(node => node.props.innerHTML !== undefined)
    expect(String(assistantBody?.props.class)).toContain('overflow-x-auto')
    expect(htmlElements(app).some(node => node.tag === 'pre')).toBe(true)
    app.unmount()
  })

  test('AC-2: user markup-looking content stays literal and constrained', () => {
    const app = mountMessage(message({ role: 'user', content: '<b>literal</b>' }))
    const body = app.find('[data-testid="thread-message"]')[0]
    expect(app.text()).toContain('<b>literal</b>')
    expect(app.find('b')).toHaveLength(0)
    expect(body?.props.class).toContain('min-w-0')
    expect(body?.props.class).toContain('max-w-full')
    app.unmount()
  })
})

describe('US-008 wake message author', () => {
  test('AC-1: wake user messages use the automatic Koda author label', () => {
    const app = mountMessage(message({ role: 'user', origin: 'wake' }), () => enI18n())
    expect(app.textOf(app.one('[data-testid="thread-message-author"]'))).toBe('Koda (automatic)')
    app.unmount()
  })

  test.each([null, undefined, 'external'] as const)('AC-2/5/6: origin %s keeps the You author label', (origin) => {
    const app = mountMessage(message({ role: 'user', origin }), () => enI18n())
    expect(app.textOf(app.one('[data-testid="thread-message-author"]'))).toBe('You')
    app.unmount()
  })

  test('AC-3: both locale bundles contain the exact wake label', () => {
    const en = require('../../i18n/locales/en.json') as { fleet: { threads: { message: { wake: string } } } }
    const zh = require('../../i18n/locales/zh.json') as { fleet: { threads: { message: { wake: string } } } }
    expect(en.fleet.threads.message.wake).toBe('Koda (automatic)')
    expect(zh.fleet.threads.message.wake).toBe('Koda（自动）')
  })
})

describe('R3-25: message author, time and alignment', () => {
  test('a user message is labelled You, carries its time and sits right-aligned in a tinted bubble', () => {
    const app = mountMessage(message({ role: 'user', content: 'hello there', createdAt: '2026-11-30T09:15:00.000Z' }))
    const author = app.find('[data-testid="thread-message-author"]')[0]
    expect(app.textOf(author)).toBe('fleet.threads.message.you')
    const time = app.find('time')[0]
    expect(time).toBeDefined()
    expect(time.props.datetime).toBe('2026-11-30T09:15:00.000Z')
    const body = app.find('[data-testid="thread-message"]')[0]
    expect(String(body.props.class)).toContain('ml-auto')
    expect(String(body.props.class)).toContain('bg-primary/10')
    app.unmount()
  })

  test('an assistant message is labelled Assistant, carries its time and stays left-aligned on the card tint', () => {
    const app = mountMessage(message({ role: 'assistant', content: 'plain reply', createdAt: '2026-11-30T09:16:00.000Z' }))
    const author = app.find('[data-testid="thread-message-author"]')[0]
    expect(app.textOf(author)).toBe('fleet.threads.message.assistant')
    expect(app.find('time')[0].props.datetime).toBe('2026-11-30T09:16:00.000Z')
    const body = app.find('[data-testid="thread-message"]')[0]
    expect(String(body.props.class)).not.toContain('ml-auto')
    expect(String(body.props.class)).not.toContain('bg-primary/10')
    app.unmount()
  })

  test('a system note keeps its own label and gets no author line', () => {
    const app = mountMessage(message({ role: 'system', content: 'note' }))
    expect(app.find('[data-testid="thread-message-author"]')).toHaveLength(0)
    app.unmount()
  })
})

/**
 * thread-steer US-007 AC-6/AC-7: the four new user-message states. A `waiting` message is the one the person can still
 * take back, so it is the only one that offers Discard; `steering` may already have reached the turn, so it does not.
 * The copy is asserted through the real English bundle.
 */
describe('US-007 thread-steer: message states', () => {
  const stateOf = (app: ReturnType<typeof mountMessage>): string => {
    const state = app.one('[data-testid="thread-message-state-label"]')
    return state === undefined ? '<no state>' : app.textOf(state)
  }

  test('US-007 AC-6: a waiting user message says it waits for the turn to end and offers Discard', () => {
    const app = mountMessage(message({ role: 'user', content: 'also fix the tests', status: 'waiting' }), () => enI18n())

    expect(stateOf(app)).toBe('Waiting for this turn to end')
    expect(app.one('[data-testid="thread-message-discard"]')).toBeDefined()
    app.unmount()
  })

  test('US-007 AC-6: clicking Discard emits the message id', () => {
    const app = mountMessage(message({ id: 'm2', role: 'user', status: 'waiting' }), () => enI18n())

    const discard = app.one('[data-testid="thread-message-discard"]')
    if (typeof discard?.props.onClick !== 'function') throw new Error('the Discard control has no click handler')
    ;(discard.props.onClick as () => void)()

    expect(app.emitted('discard')).toEqual([['m2']])
    app.unmount()
  })

  test('US-007 AC-7: a steered user message says it steered the turn and offers no Discard', () => {
    const app = mountMessage(message({ role: 'user', status: 'steered' }), () => enI18n())

    expect(stateOf(app)).toBe('Steered the turn')
    expect(app.one('[data-testid="thread-message-discard"]')).toBeUndefined()
    app.unmount()
  })

  test('US-007: a steering message says it is steering and offers no Discard', () => {
    const app = mountMessage(message({ role: 'user', status: 'steering' }), () => enI18n())

    expect(stateOf(app)).toBe('Steering…')
    expect(app.one('[data-testid="thread-message-discard"]')).toBeUndefined()
    app.unmount()
  })

  test('US-007: a discarded message says it was discarded and offers no Discard', () => {
    const app = mountMessage(message({ role: 'user', status: 'discarded' }), () => enI18n())

    expect(stateOf(app)).toBe('Discarded')
    expect(app.one('[data-testid="thread-message-discard"]')).toBeUndefined()
    app.unmount()
  })

  test('B5: a viewer the page resolved no discard for sees the state but no control', () => {
    const app = mountMessage(message({ role: 'user', status: 'waiting' }), () => enI18n(), { canDiscard: false })

    expect(stateOf(app)).toBe('Waiting for this turn to end')
    expect(app.one('[data-testid="thread-message-discard"]')).toBeUndefined()
    app.unmount()
  })

  test('US-007: a settled message renders no state line', () => {
    const app = mountMessage(message({ role: 'user', status: 'complete' }), () => enI18n())

    expect(app.one('[data-testid="thread-message-state"]')).toBeUndefined()
    app.unmount()
  })
})

/**
 * pr-commands US-016 (STEER-BUG-3): the transcript marks a steered message that the timeline placed inside the turn it
 * changed. The mark's copy comes from the real English bundle — a literal key lookup the used-keys-exist spec sees, so
 * the assertion here is the rendered text, not just the element.
 */
describe('US-016 steered placement mark', () => {
  test('US-016 AC-6: the mark renders the translated Steered text', () => {
    const app = mountMessage(message({ role: 'user', status: 'steered' }), () => enI18n(), { steered: true })

    const mark = app.one('[data-testid="thread-steered-mark"]')
    expect(mark).toBeDefined()
    expect(mark === undefined ? '<no mark>' : app.textOf(mark)).toBe('Steered')
    app.unmount()
  })

  test('US-016 AC-6: a message the timeline did not place in a turn carries no mark', () => {
    const app = mountMessage(message({ role: 'user', status: 'steered' }), () => enI18n())

    expect(app.one('[data-testid="thread-steered-mark"]')).toBeUndefined()
    app.unmount()
  })
})
