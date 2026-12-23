import { describe, expect, test } from '@jest/globals'
import { loadSfc, mountSfc, textOf, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { mockDto, mockVersion } from '../helpers/mock-fixtures'
import type { MockDto } from '~/lib/mock-types'
import type { ChatMessageDto, ToolSummaryEntry } from '~/lib/thread-types'

const messageFile = webFile('components', 'fleet', 'threads', 'ThreadMessage.vue')
const timelineFile = webFile('components', 'fleet', 'threads', 'ThreadTimeline.vue')

const entry = (over: Partial<ToolSummaryEntry> = {}): ToolSummaryEntry =>
  ({ callId: 'call-1', name: 'koda_publish_mock', isError: false, preview: '', ...over }) as ToolSummaryEntry

/** The timeline and message children these tests do not look into; Vue warns about any it cannot resolve. */
const unused = Object.fromEntries(
  ['i18n-t', 'FleetThreadsThreadActionCard', 'FleetThreadsThreadJobCard', 'FleetThreadsThreadQuestionCard', 'FleetThreadsThreadWriteMarker']
    .map(name => [name, { template: '<span />' }]),
)

const message = (toolSummary: ToolSummaryEntry[]): ChatMessageDto => ({
  id: 'm1', seq: 1, jobId: 'j1', turnId: 't1', role: 'assistant', authorUserId: null, clientMessageId: null,
  content: '', toolSummary, status: 'complete', errorReason: null, usage: null, costUsd: null, costSource: null,
  createdAt: '2026-10-14T00:00:00.000Z',
})

function mountMessage(toolSummary: ToolSummaryEntry[], props: { slug?: string; mocks?: MockDto[] } = {}): Mounted {
  return mountSfc(messageFile, {
    props: { message: message(toolSummary), slug: 'web', mocks: [mockDto()], ...props },
    components: { ...uiStubs, ...unused, FleetThreadsThreadToolChip: { template: '<span />' } },
    alias: {
      '~/lib/thread-markdown': { renderThreadMarkdown: (content: string) => content },
      '~/components/fleet/threads/ThreadToolChip.vue': {
        __esModule: true, default: { template: '<span data-testid="tool-chip" />' },
      },
    },
    globals: { useI18n: enI18n },
  })
}

const cards = (app: Mounted): FakeNode[] => app.find('[data-testid="thread-mock-card"]')
const inside = (node: FakeNode, tag: string): boolean => {
  for (let parent = node.parent; parent; parent = parent.parent) if (parent.tag === tag) return true
  return false
}

describe('ThreadMessage mock cards', () => {
  test('shows a card outside the folded activity for a successful koda_publish_mock entry', () => {
    const app = mountMessage([entry()])
    const [card] = cards(app)
    expect(cards(app)).toHaveLength(1)
    expect(inside(card, 'details')).toBe(false)
    expect(card.props['data-stub']).toBe('nuxt-link')
    expect(card.props.to).toBe('/web/mocks/mk1?v=1')
    expect(card.props['aria-label']).toBe('Mock: Inbox row, v1')
    expect(textOf(card)).toContain('Inbox row')
    expect(textOf(card)).toContain('v1')
    expect(textOf(card)).toContain('note 1')
    // The entry stays in the activity list as well.
    expect(app.find('[data-testid="tool-chip"]')).toHaveLength(1)
    app.unmount()
  })

  test("shows the card for koda_edit_mock with that call's version, not the latest", () => {
    const mocks = [mockDto({ latestVersion: 3, versions: [mockVersion(3), mockVersion(2), mockVersion(1)] })]
    const app = mountMessage([entry({ callId: 'call-2', name: 'koda__koda_edit_mock' })], { mocks })
    expect(cards(app).map(card => card.props.to)).toEqual(['/web/mocks/mk1?v=2'])
    app.unmount()
  })

  test("shows the card from the result line when the call ids differ, with that call's version", () => {
    const mocks = [mockDto({ latestVersion: 2, versions: [mockVersion(2), mockVersion(1)] })]
    const preview = 'mock mk1 v2: inbox-row (120 bytes)'
    const app = mountMessage([entry({ callId: 'toolu_9', name: 'Tool: koda', preview })], { mocks })
    expect(cards(app).map(card => card.props.to)).toEqual(['/web/mocks/mk1?v=2'])
    app.unmount()
  })

  test.each([
    ['a koda_get_mock header', 'mock mk1 v1: chars 0-5000 of 20000'],
    ['a mock that is not in this thread', 'mock other v1: inbox-row (120 bytes)'],
  ])('shows no card when the preview holds %s', (_label, preview) => {
    const app = mountMessage([entry({ callId: 'toolu_9', preview })])
    expect(cards(app)).toHaveLength(0)
    app.unmount()
  })

  test.each([
    ['an error', entry({ isError: true })],
    ['still running', entry({ isError: null })],
    ['without a matching version', entry({ callId: 'other' })],
    ['for another tool', entry({ name: 'koda_get_mock' })],
  ])('keeps only the plain tool chip when the entry is %s', (_label, value) => {
    const app = mountMessage([value])
    expect(cards(app)).toHaveLength(0)
    expect(app.find('[data-testid="tool-chip"]')).toHaveLength(1)
    app.unmount()
  })

  test('says a version the card points at was removed', () => {
    const mocks = [mockDto({ versions: [mockVersion(2), mockVersion(1, { expired: true })] })]
    const app = mountMessage([entry()], { mocks })
    expect(textOf(cards(app)[0])).toContain('removed')
    app.unmount()
  })

  test('keeps its short name and describes the note and the removal to a screen reader', () => {
    const mocks = [mockDto({ versions: [mockVersion(2), mockVersion(1, { expired: true })] })]
    const app = mountMessage([entry()], { mocks })
    const [card] = cards(app)
    expect(card.props['aria-label']).toBe('Mock: Inbox row, v1')
    const ids = String(card.props['aria-describedby']).split(' ')
    const described = ids.map(id => textOf(app.find(`[id="${id}"]`)[0]))
    expect(described).toEqual(['note 1', 'removed'])
    app.unmount()
  })

  test.each([[1, '1 open comment'], [2, '2 open comments']])('shows and describes the open count %i', (openComments, words) => {
    const app = mountMessage([entry()], { mocks: [mockDto({ openComments })] })
    const [card] = cards(app)
    expect(card.props['aria-label']).toBe('Mock: Inbox row, v1')
    expect(textOf(card)).toContain(words)
    const ids = String(card.props['aria-describedby']).split(' ')
    const described = ids.map(id => textOf(app.find(`[id="${id}"]`)[0]))
    expect(described).toEqual(['note 1', words])
    app.unmount()
  })

  test('says nothing about comments when none is open', () => {
    const app = mountMessage([entry()], { mocks: [mockDto({ openComments: 0 })] })
    expect(textOf(cards(app)[0])).not.toContain('open comment')
    app.unmount()
  })

  test('has no description when there is neither a note nor a removal', () => {
    const app = mountMessage([entry()], { mocks: [mockDto({ versions: [mockVersion(1, { note: '' })] })] })
    expect(cards(app)[0].props['aria-describedby']).toBeUndefined()
    app.unmount()
  })

  test('shows no card without a project slug, as in a workspace thread', () => {
    const app = mountMessage([entry()], { slug: '' })
    expect(cards(app)).toHaveLength(0)
    app.unmount()
  })

  test('the timeline hands its mocks to the message, and a workspace thread has none', () => {
    const threadMessage = loadSfc(messageFile, { useI18n: enI18n }, {
      '~/lib/thread-markdown': { renderThreadMarkdown: (content: string) => content },
    })
    const mount = (mocks?: MockDto[]): Mounted => mountSfc(timelineFile, {
      props: {
        thread: { id: 'th1', pendingQuestion: null, session: null, handoff: { plan: null, run: null }, worktrees: [] },
        messages: [message([entry()])],
        isCreator: false,
        canAnswer: false,
        slug: 'web',
        ...(mocks ? { mocks } : {}),
      },
      components: {
        ...uiStubs,
        ...unused,
        FleetThreadsThreadMessage: threadMessage,
        FleetThreadsThreadToolChip: { template: '<span />' },
      },
      globals: { useI18n: enI18n, useAppToast: () => ({}) },
      alias: { '~/composables/useApprovalCountdown': { useApprovalCountdown: () => ({ now: 0 }) } },
    })
    const withMocks = mount([mockDto()])
    expect(cards(withMocks)).toHaveLength(1)
    withMocks.unmount()
    const without = mount()
    expect(cards(without)).toHaveLength(0)
    without.unmount()
  })
})
