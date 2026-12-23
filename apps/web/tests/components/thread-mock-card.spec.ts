import { describe, expect, jest, test } from '@jest/globals'
import { nextTick } from 'vue'
import { mountSfc, textOf, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { mockDto, mockVersion } from '../helpers/mock-fixtures'
import type { MockDto } from '~/lib/mock-types'

const panelFile = webFile('components', 'fleet', 'threads', 'ThreadSpecPanel.vue')

function mountPanel(mocks: MockDto[], tab = 'mocks'): Mounted {
  return mountSfc(panelFile, {
    props: { slug: 'web', thread: { id: 'th1', worktrees: [] }, mocks, tab },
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
    const app = mountPanel([mockDto(), other])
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
})
