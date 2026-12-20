import { describe, test, expect, jest } from '@jest/globals'
import { defineComponent, h } from 'vue'
import { mountSfc, webFile, loadSfc } from '../helpers/mount-sfc'
import type { Mounted, FakeNode } from '../helpers/mount-sfc'
import { uiStubs, i18nStub } from '../helpers/fleet-harness'
import type { ChatMessageDto } from '~/lib/thread-types'

const enLocale = require('../../i18n/locales/en.json') as Record<string, unknown>
const zhLocale = require('../../i18n/locales/zh.json') as Record<string, unknown>

jest.mock('marked', () => {
  function renderMarkdown(input: string): string {
    const md = String(input ?? '')
    return md
      .replace(/^### (.*)$/gm, '<h3>$1</h3>')
      .replace(/^## (.*)$/gm, '<h2>$1</h2>')
      .replace(/^# (.*)$/gm, '<h1>$1</h1>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*]+)\*([^*]|$)/g, '$1<em>$2</em>$3')
      .replace(/!\[([^\]]+)\]\(([^)]+)\)/g, '<img src="$2" alt="$1">')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>')
      .replace(/^- (.*)$/gm, '<li>$1</li>')
      .replace(/(<li>[^<]*<\/li>\n?)+/g, '<ul>$&</ul>')
      .replace(/^(?!<[a-z])(.*\S.*)$/gm, '<p>$1</p>')
  }
  return { __esModule: true, marked: { parse: (input: string) => renderMarkdown(input) } }
})

jest.mock('isomorphic-dompurify', () => {
  const FORBID_TAGS = new Set(['script', 'style', 'iframe', 'object', 'embed', 'form', 'input', 'button'])
  const ALLOWED_URI_REGEXP = /^(?:(?:https?|mailto):|#|\/)/i
  const stripAttrs = ['onerror', 'onload', 'onclick', 'onmouseover', 'style']

  function sanitizeHtml(dirty: string): string {
    let result = String(dirty ?? '')
    for (const tag of FORBID_TAGS) {
      result = result.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, 'gi'), '')
      result = result.replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, 'gi'), '')
    }
    for (const attr of stripAttrs) {
      result = result.replace(new RegExp(`\\s+${attr}\\s*=\\s*"[^"]*"`, 'gi'), '')
      result = result.replace(new RegExp(`\\s+${attr}\\s*=\\s*'[^']*'`, 'gi'), '')
    }
    result = result.replace(/(href|src)\s*=\s*"([^"]*)"/gi, (_m, attr: string, val: string) => {
      const safe = ALLOWED_URI_REGEXP.test(val) ? val : ''
      return `${attr}="${safe}"`
    })
    result = result.replace(/(href|src)\s*=\s*'([^']*)'/gi, (_m, attr: string, val: string) => {
      const safe = ALLOWED_URI_REGEXP.test(val) ? val : ''
      return `${attr}='${safe}'`
    })
    return result
  }

  return { __esModule: true, default: { sanitize: (dirty: string) => sanitizeHtml(dirty), addHook: jest.fn() } }
})

const messageFile = webFile('components', 'fleet', 'threads', 'ThreadMessage.vue')

const message = (over: Record<string, unknown> = {}): ChatMessageDto => ({
  id: 'm1',
  seq: 1,
  jobId: 'j1',
  turnId: 't1',
  role: 'assistant',
  authorUserId: null,
  clientMessageId: null,
  content: '',
  toolSummary: null,
  status: 'complete',
  errorReason: null,
  usage: null,
  costUsd: null,
  costSource: null,
  createdAt: '2026-10-14T00:00:00.000Z',
  ...over,
})

function tagsIn(app: { root: FakeNode }, tag: string): FakeNode[] {
  const found: FakeNode[] = []
  const walk = (node: FakeNode): void => {
    if (node.tag === tag) found.push(node)
    node.children.forEach(walk)
  }
  walk(app.root)
  return found
}

function systemNoteText(app: Mounted): string {
  const note = app.find('[data-testid="thread-system-note"]')[0]
  return note ? app.textOf(note) : ''
}

function mountMessage(msg: ChatMessageDto, slug = 'acme'): Mounted {
  const realMessage = loadSfc(messageFile, { useI18n: () => i18nStub() })
  return mountSfc(messageFile, {
    props: { message: msg, slug },
    components: {
      ...uiStubs,
      I18nT: defineComponent({
        name: 'I18nT',
        setup(_props, { slots }) {
          return () => h('span', Object.values(slots).flatMap(slot => slot?.() ?? []))
        },
      }),
      ThreadMessage: realMessage,
      FleetThreadsThreadMessage: realMessage,
    },
    globals: { useI18n: () => i18nStub() },
  })
}

describe('ThreadMessage readable system notes (US-008)', () => {
  const stepNote = 'Flow f1 (feat-a): step SPEC_REVIEW started, job j1.'

  test('AC-1 and AC-2: links the flow and job using the project slug', () => {
    const app = mountMessage(message({ role: 'system', content: stepNote }))
    const links = app.find('[data-stub="nuxt-link"]')
    expect(links.map(link => link.props.to)).toEqual(['/acme/flows/f1', '/acme/fleet/jobs/j1'])
    expect(links.map(link => app.textOf(link))).toEqual(['fleet.threads.systemNote.flow', 'fleet.threads.systemNote.job'])
  })

  test('AC-3: puts the original raw note in the title', () => {
    const app = mountMessage(message({ role: 'system', content: stepNote }))
    expect(app.find('[data-testid="thread-system-note"]')[0]?.props.title).toBe(stepNote)
  })

  test('AC-4: does not show the job id as visible text', () => {
    const app = mountMessage(message({ role: 'system', content: stepNote }))
    expect(systemNoteText(app)).not.toContain('j1')
  })

  test('AC-5: interpolates parsed feature text rather than rendering HTML', () => {
    const app = mountMessage(message({ role: 'system', content: 'Flow f1 (<b>x</b>): step SPEC_REVIEW started, job j1.' }))
    expect(tagsIn(app, 'b')).toHaveLength(0)
    expect(systemNoteText(app)).toContain('<b>x</b>')
    expect(app.find('[data-stub="nuxt-link"]')).toHaveLength(2)
  })

  test('AC-6: translates stopped reasons through the fleet flow reason key', () => {
    const app = mountMessage(message({ role: 'system', content: 'Flow f1 (feat-a) stopped: step_failed' }))
    expect(systemNoteText(app)).toContain('fleet.flows.stopReason.step_failed')
  })

  test('AC-7: keeps unparsed system content unchanged', () => {
    const app = mountMessage(message({ role: 'system', content: 'My system message' }))
    expect(systemNoteText(app)).toContain('My system message')
    expect(app.find('[data-testid="thread-system-note"]')[0]?.props.title).toBeUndefined()
  })

  test('AC-9: malformed stopped detail falls back to the exact raw note', () => {
    const raw = 'Flow f1 (feat-a) stopped: step_failed, detail "unterminated'
    const app = mountMessage(message({ role: 'system', content: raw }))
    expect(systemNoteText(app)).toContain(raw)
    expect(app.find('[data-stub="nuxt-link"]')).toHaveLength(0)
    expect(app.find('[data-testid="thread-system-note"]')[0]?.props.title).toBeUndefined()
  })
})

describe('US-008 locale parity', () => {
  test('AC-8: every systemNote key has a non-empty Chinese translation', () => {
    const enNotes = (enLocale.fleet as Record<string, unknown>).threads as Record<string, unknown>
    const zhNotes = (zhLocale.fleet as Record<string, unknown>).threads as Record<string, unknown>
    const enSystemNote = enNotes.systemNote as Record<string, unknown>
    const zhSystemNote = zhNotes.systemNote as Record<string, unknown>
    expect(Object.keys(enSystemNote).length).toBeGreaterThan(0)
    for (const key of Object.keys(enSystemNote)) {
      expect(typeof zhSystemNote[key]).toBe('string')
      expect(String(zhSystemNote[key]).trim()).not.toBe('')
    }
  })
})

describe('ThreadMessage with role system (US-006 AC-1 to AC-5)', () => {
  test('AC-1: renders a thread-system-note element', () => {
    const app = mountMessage(message({ role: 'system', content: 'System note content' }))

    const systemNotes = app.find('[data-testid="thread-system-note"]')
    expect(systemNotes.length).toBe(1)
  })

  test('AC-2: renders the fleet.threads.message.system label inside thread-system-note', () => {
    const app = mountMessage(message({ role: 'system', content: 'System note content' }))

    const systemNotes = app.find('[data-testid="thread-system-note"]')
    expect(systemNotes.length).toBe(1)

    const noteText = app.textOf(systemNotes[0])
    expect(noteText).toContain('fleet.threads.message.system')
  })

  test('AC-3: renders the message content inside thread-system-note', () => {
    const app = mountMessage(message({ role: 'system', content: 'My system message' }))

    const systemNotes = app.find('[data-testid="thread-system-note"]')
    expect(systemNotes.length).toBe(1)

    const noteText = app.textOf(systemNotes[0])
    expect(noteText).toContain('My system message')
  })

  test('AC-4: with HTML content like "<b>x</b>" renders literal text, with no b element', () => {
    const app = mountMessage(message({ role: 'system', content: '<b>x</b>' }))

    const systemNotes = app.find('[data-testid="thread-system-note"]')
    expect(systemNotes.length).toBe(1)

    const noteText = app.textOf(systemNotes[0])
    expect(noteText).toContain('<b>x</b>')

    const bElements = tagsIn(app, 'b')
    expect(bElements.length).toBe(0)
  })

  test('AC-5: with role user renders no thread-system-note element', () => {
    const app = mountMessage(message({ role: 'user', content: 'User message' }))

    const systemNotes = app.find('[data-testid="thread-system-note"]')
    expect(systemNotes.length).toBe(0)
  })
})
