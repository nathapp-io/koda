import { describe, expect, jest, test } from '@jest/globals'
import { nextTick } from 'vue'
import { mountSfc, textOf, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { mockDto, mockVersion } from '../helpers/mock-fixtures'
import { projectMockLinks } from '~/lib/mock-api'
import type { MockDto } from '~/lib/mock-types'

const panelFile = webFile('components', 'fleet', 'threads', 'ThreadSpecPanel.vue')

const specWorktree = { repoId: 'r1', latestSpecVersion: 1 }

function mountPanel(mocks: MockDto[], over: { tab?: string; worktrees?: unknown[] } = {}): Mounted {
  return mountSfc(panelFile, {
    props: { slug: 'web', thread: { id: 'th1', worktrees: over.worktrees ?? [] }, mocks, ...(over.tab ? { tab: over.tab } : {}) },
    components: { ...uiStubs, FleetThreadsThreadFlowsPanel: { template: '<div />' } },
    globals: {
      useI18n: enI18n,
      useApi: () => ({ $api: { get: jest.fn(async () => []) } }),
    },
    alias: { '~/lib/thread-markdown': { renderThreadMarkdown: (content: string) => content } },
  })
}

function one(app: Mounted, selector: string): FakeNode {
  const found = app.one(selector)
  if (!found) throw new Error(`not rendered: ${selector}`)
  return found
}

describe('spec panel Mocks tab', () => {
  test('adds a Mocks tab with a count, listing title, latest version and last change', async () => {
    const other = mockDto({ id: 'mk2', title: 'Empty inbox', latestVersion: 1, versions: [mockVersion(1)] })
    const app = mountPanel([mockDto(), other], { tab: 'mocks' })
    await nextTick()
    const tab = one(app, '[data-testid="spec-tab-mocks"]')
    expect(textOf(tab)).toBe('Mocks (2)')
    expect(tab.props['aria-selected']).toBe('true')
    const rows = app.find('[data-testid="thread-mock-row"]')
    expect(rows.map(row => row.props.to)).toEqual(['/web/mocks/mk1?v=2', '/web/mocks/mk2?v=1'])
    expect(textOf(rows[0])).toContain('Inbox row')
    expect(textOf(rows[0])).toContain('v2')
    expect(textOf(rows[0])).toContain('2026')
    app.unmount()
  })

  test('shows the open count on each row that has one, and nothing at zero', async () => {
    const mocks = [mockDto({ openComments: 2 }), mockDto({ id: 'mk2', openComments: 1 }), mockDto({ id: 'mk3', openComments: 0 })]
    const app = mountPanel(mocks, { tab: 'mocks' })
    await nextTick()
    const [two, single, none] = app.find('[data-testid="thread-mock-row"]').map(row => textOf(row))
    expect(two).toContain('2 open comments')
    expect(single).toContain('1 open comment')
    expect(single).not.toContain('1 open comments')
    expect(none).not.toContain('open comment')
    app.unmount()
  })

  test('shows "No mocks yet. Ask the agent to show you." when the thread has none', () => {
    const app = mountSfc(panelFile, {
      props: {
        slug: 'web', tab: 'mocks',
        thread: { id: 'th1', worktrees: [{ repoId: 'r1', latestSpecVersion: 1 }] },
      },
      components: { ...uiStubs, FleetThreadsThreadFlowsPanel: { template: '<div />' } },
      globals: { useI18n: enI18n, useApi: () => ({ $api: { get: jest.fn(async () => []) } }) },
      alias: { '~/lib/thread-markdown': { renderThreadMarkdown: (content: string) => content } },
    })
    expect(textOf(one(app, '[data-testid="spec-tab-mocks"]'))).toBe('Mocks')
    expect(app.text()).toContain('No mocks yet. Ask the agent to show you.')
    app.unmount()
  })

  test('is not rendered for a thread with neither a spec nor a mock', () => {
    const app = mountPanel([])
    expect(app.one('[data-testid="thread-spec-panel"]')).toBeUndefined()
    app.unmount()
  })

  const selected = (app: Mounted, name: string): unknown => one(app, `[data-testid="spec-tab-${name}"]`).props['aria-selected']
  const heading = (app: Mounted): string => textOf(one(app, 'h2'))

  test('opens on Mocks, titled Mocks, for a thread with mocks and no spec', () => {
    const app = mountPanel([mockDto()])
    expect(selected(app, 'mocks')).toBe('true')
    expect(app.one('[data-testid="spec-pane-mocks"]')).toBeDefined()
    expect(heading(app)).toBe('Mocks')
    expect(one(app, '[data-testid="thread-spec-panel"]').props['aria-label']).toBe('Mocks')
    app.unmount()
  })

  test('opens on Spec, titled Spec, for a thread with a spec and mocks', () => {
    const app = mountPanel([mockDto()], { worktrees: [specWorktree] })
    expect(selected(app, 'spec')).toBe('true')
    expect(heading(app)).toBe('Spec')
    expect(one(app, '[data-testid="thread-spec-panel"]').props['aria-label']).toBe('Spec')
    app.unmount()
  })

  test("keeps the person's tab choice when the mocks are read again", async () => {
    const app = mountPanel([mockDto()])
    ;(one(app, '[data-testid="spec-tab-spec"]').props.onClick as () => void)()
    await nextTick()
    app.setProps({ mocks: [mockDto(), mockDto({ id: 'mk2' })] })
    await nextTick()
    expect(selected(app, 'spec')).toBe('true')
    app.unmount()
  })

  test('starts on the tab the page hands it, over the mocks default', () => {
    const app = mountPanel([mockDto()], { tab: 'flow' })
    expect(selected(app, 'flow')).toBe('true')
    app.unmount()
  })
})

describe('approved chip', () => {
  const approved = () => mockDto({ approvedVersion: 1 })

  const mountCard = (mock: MockDto): Mounted => mountSfc(webFile('components', 'fleet', 'threads', 'ThreadMockCard.vue'), {
    props: { to: '/web/mocks/mk1?v=2', approval: true, mock, version: mockVersion(2) },
    components: uiStubs,
    globals: { useI18n: enI18n },
  })

  test('is on the card, and part of its description', () => {
    const app = mountCard(approved())
    const card = one(app, '[data-testid="thread-mock-card"]')
    const chip = one(app, '[data-testid="mock-approved-chip"]')
    expect(textOf(chip)).toBe('Approved v1')
    expect(String(card.props['aria-describedby']).split(' ')).toContain(chip.props.id)
    app.unmount()
  })

  test('is not on the card of a mock with no approval', () => {
    const app = mountCard(mockDto())
    expect(app.one('[data-testid="mock-approved-chip"]')).toBeUndefined()
    app.unmount()
  })

  test('is on the list row of an approved mock only', () => {
    const app = mountSfc(webFile('components', 'fleet', 'threads', 'ThreadMocksList.vue'), {
      props: { viewer: projectMockLinks('web').viewer, approval: true, mocks: [approved(), mockDto({ id: 'mk2' })] },
      components: uiStubs,
      globals: { useI18n: enI18n },
      alias: { '~/lib/local-dates': { useLocalDates: () => ({ dateTime: (value: string) => value }) } },
    })
    const [first, second] = app.find('[data-testid="thread-mock-row"]').map(row => textOf(row))
    expect(first).toContain('Approved v1')
    expect(second).not.toContain('Approved')
    app.unmount()
  })
})

describe('a door with no approval', () => {
  const approved = mockDto({ approvedVersion: 1 })
  const globals = { useI18n: enI18n }

  test('shows no chip on the card, and does not describe the card with one', () => {
    const app = mountSfc(webFile('components', 'fleet', 'threads', 'ThreadMockCard.vue'), {
      props: { to: '/threads/th1/mocks/mk1?v=2', approval: false, mock: approved, version: mockVersion(2) },
      components: uiStubs,
      globals,
    })
    expect(app.one('[data-testid="mock-approved-chip"]')).toBeUndefined()
    const described = String(one(app, '[data-testid="thread-mock-card"]').props['aria-describedby'] ?? '')
    // The note only.
    expect(described.split(' ').filter(Boolean)).toHaveLength(1)
    app.unmount()
  })

  test('shows no chip on the list row', () => {
    const app = mountSfc(webFile('components', 'fleet', 'threads', 'ThreadMocksList.vue'), {
      props: { viewer: (id: string) => `/x/${id}`, approval: false, mocks: [approved] },
      components: uiStubs,
      globals,
      alias: { '~/lib/local-dates': { useLocalDates: () => ({ dateTime: (value: string) => value }) } },
    })
    expect(textOf(one(app, '[data-testid="thread-mock-row"]'))).not.toContain('Approved')
    app.unmount()
  })
})
