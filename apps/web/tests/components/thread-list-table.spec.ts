import { describe, expect, test } from '@jest/globals'
import { ref, computed, watch, nextTick } from 'vue'
import { formatDateTime } from '~/lib/format-date-time'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { uiStubs, i18nStub } from '../helpers/fleet-harness'
import type { ThreadDto } from '~/lib/thread-types'

const threadListTableFile = webFile('components', 'fleet', 'threads', 'ThreadListTable.vue')

const listItem = (overrides: Record<string, unknown> = {}): ThreadDto => ({
  id: 'th1',
  kind: 'REPO',
  repoId: 'r1',
  baseRef: 'main',
  feature: 'f1',
  title: 'Auth spec',
  createdById: 'u1',
  runnerId: 'rn1',
  backend: { kind: 'native', model: 'gpt-5' },
  status: 'ACTIVE',
  archivedAt: null,
  skills: [],
  maxCostUsd: '5',
  costUsd: '0',
  tokens: null,
  specPath: '.nax/features/f1/prd.json',
  pendingQuestion: null,
  session: null,
  lastActivityAt: '2026-10-14T00:00:00.000Z',
  createdAt: '2026-10-14T00:00:00.000Z',
  activeJob: null,
  ...overrides,
})

/**
 * Mounts the real ThreadListTable with the props the component contract states
 * (threads, status, nameOf, slug). Labels use an i18n stub that returns the key,
 * so an assertion like "shows the fleet.threads.session.live label" pins the
 * exact key the component resolves for a session state.
 */
function mountTable(
  threads: ThreadDto[],
  over: { status?: 'ACTIVE' | 'CLOSED' | 'ARCHIVED'; nameOf?: (userId: string) => string | null } = {},
) {
  return mountSfc(threadListTableFile, {
    props: {
      threads,
      status: over.status ?? 'ACTIVE',
      nameOf: over.nameOf ?? (() => 'Dana'),
      slug: 'web',
    },
    components: uiStubs,
    globals: {
      ref, computed, watch,
      useI18n: () => i18nStub(),
    },
  })
}

/** The first node (component stub or native element) whose `to` or `href` is the given path. */
function linkTo(app: { root: FakeNode }, to: string): FakeNode | undefined {
  const found: FakeNode[] = []
  const walk = (node: FakeNode): void => {
    if (node.props.to === to || node.props.href === to) found.push(node)
    node.children.forEach(walk)
  }
  walk(app.root)
  return found[0]
}

describe('US-002: ThreadListTable local activity dates', () => {
  const activityCell = (app: Mounted): FakeNode => {
    const cell = app.find('time')[0]
    if (!cell) throw new Error('no last-activity cell')
    return cell
  }

  test('AC-2: invalid activity dates render a dash', () => {
    const app = mountTable([listItem({ lastActivityAt: 'not-a-date' })])
    expect(app.textOf(activityCell(app))).toBe('-')
    app.unmount()
  })

  test('AC-3: absent activity dates render a dash', () => {
    const app = mountTable([listItem({ lastActivityAt: null })])
    expect(app.textOf(activityCell(app))).toBe('-')
    app.unmount()
  })

  test('AC-4: valid activity dates use the shared viewer-local format', async () => {
    const at = '2026-11-10T14:07:45.657Z'
    const app = mountTable([listItem({ lastActivityAt: at })])
    await nextTick()
    expect(app.textOf(activityCell(app))).toBe(formatDateTime(at, undefined))
    app.unmount()
  })
})

describe('US-004 AC5-AC10: ThreadListTable row rendering', () => {
  test('AC5: with threads [t] renders a link to /web/threads/th1 whose text is the title Auth spec', () => {
    const app = mountTable([listItem()])

    const link = linkTo(app, '/web/threads/th1')
    expect(link).toBeDefined()
    expect(app.textOf(link as FakeNode)).toBe('Auth spec')
  })

  test('AC5 (boundary): with no threads the table renders no row link', () => {
    const app = mountTable([])

    expect(linkTo(app, '/web/threads/th1')).toBeUndefined()
  })

  test('AC6: with a nameOf returning Dana for u1 the creator shows Dana, not the raw id', () => {
    const app = mountTable([listItem()], { nameOf: () => 'Dana' })

    const text = app.text()
    expect(text).toContain('Dana')
    expect(text).not.toContain('u1')
  })

  test('AC1-4: creator display prefers enriched name, falls back to member name, then safe unknown label', () => {
    const enriched = mountTable([listItem({ createdByName: 'Dana' })], { nameOf: () => null })
    expect(enriched.text()).toContain('Dana')
    const member = mountTable([listItem()], { nameOf: () => 'Eve' })
    expect(member.text()).toContain('Eve')
    const unknown = mountTable([listItem({ createdByName: null })], { nameOf: () => null })
    const creator = unknown.find('[data-testid="thread-list-creator"]')[0]
    expect(unknown.text()).toContain('fleet.threads.list.unknownCreator')
    expect(unknown.text()).not.toContain('u1')
    expect(creator?.props.title).toBe('fleet.threads.list.unknownCreator')
    enriched.unmount(); member.unmount(); unknown.unmount()
  })

  test('US-003 AC-8: unmetered ACP rows show the label while native rows keep costText', () => {
    const app = mountTable([
      listItem({ id: 'acp', backend: { kind: 'acp', agent: 'codex' }, costUsd: '0', maxCostUsd: '0.5',
        tokens: { input: 800, output: 76, cacheRead: 0, cacheWrite: 0 } }),
      listItem({ id: 'native', title: 'Native thread', costUsd: '1.25', maxCostUsd: '5' }),
    ])
    const rows = app.find('li')
    expect(rows).toHaveLength(2)
    expect(app.textOf(app.find('details', rows[0])[0] as FakeNode)).toContain('fleet.threads.detail.unmetered')
    expect(app.textOf(app.find('details', rows[1])[0] as FakeNode)).toContain('$1.25 / $5')
    app.unmount()
  })

  test('AC8: with threads [t] the cost text is $0 / $5', () => {
    const app = mountTable([listItem()])

    expect(app.text()).toContain('$0 / $5')
  })

  test('AC9: a thread whose activeJob.state is RUNNING shows the fleet.threads.session.live label', () => {
    const app = mountTable([listItem({ activeJob: { id: 'j1', state: 'RUNNING' } })])

    expect(app.text()).toContain('fleet.threads.session.live')
  })

  test('AC10: with no threads and status ARCHIVED the empty state is fleet.threads.list.emptyArchived', () => {
    const app = mountTable([], { status: 'ARCHIVED' })

    expect(app.text()).toContain('fleet.threads.list.emptyArchived')
  })

  /**
   * R3-23 (US-010 AC-12): the Closed tab has its own empty copy. An empty Closed list must not claim
   * there are no active threads — that is the other tab's answer.
   */
  test('AC-12: with no threads and status CLOSED the empty state is fleet.threads.list.emptyClosed', () => {
    const app = mountTable([], { status: 'CLOSED' })

    expect(app.text()).toContain('fleet.threads.list.emptyClosed')
    expect(app.text()).not.toContain('fleet.threads.list.emptyActive')
    expect(app.text()).not.toContain('fleet.threads.list.emptyArchived')
    app.unmount()
  })
})

/** The PROJECT thread shape: no repository, base ref, feature or spec path (fleet S5b). */
const projectItem = (overrides: Record<string, unknown> = {}): ThreadDto => listItem({
  kind: 'PROJECT',
  repoId: null,
  baseRef: null,
  feature: null,
  specPath: null,
  title: 'Chat about the project',
  ...overrides,
})

const featureCell = (app: Mounted): FakeNode | undefined => app.find('[data-testid="thread-list-scope"]')[0]

describe('US-007 AC12-AC13: ThreadListTable context by scope', () => {
  test('AC12: a PROJECT thread row shows the fleet.threads.kind.project label in the context', () => {
    const app = mountTable([projectItem()])

    const cell = featureCell(app)
    expect(cell).toBeDefined()
    expect(app.textOf(cell as FakeNode)).toBe('web · fleet.threads.kind.project')
  })

  test('AC13: a PROJECT thread row renders no feat/ text', () => {
    const app = mountTable([projectItem()])

    expect(app.text()).toContain('Chat about the project')
    expect(app.text()).not.toContain('feat/')
  })
})
describe('R3-23: ThreadListTable column fit and cost label', () => {
  test('the creator and backend cells truncate and carry their full text as a title', () => {
    const app = mountTable([listItem({ backend: { kind: 'native', model: 'gpt-5-long-model-name' } })], { nameOf: () => 'Dana Long-Surname' })
    const creator = app.find('[data-testid="thread-list-creator"]')[0]
    const backend = app.find('[data-testid="thread-list-backend"]')[0]
    expect(creator).toBeDefined()
    expect(creator.props.title).toBe('Dana Long-Surname')
    expect(String(creator.props.class)).toContain('truncate')
    expect(backend).toBeDefined()
    expect(backend.props.title).toBe('native · gpt-5-long-model-name')
    expect(String(backend.props.class)).toContain('truncate')
    app.unmount()
  })

  test('cost details name both spend and cap', () => {
    const app = mountTable([listItem()])
    const details = app.find('details')[0]
    expect(app.textOf(details)).toContain('fleet.threads.list.costCap')
    expect(app.textOf(details)).toContain('$0 / $5')
    app.unmount()
  })

  test('actionable approvals and questions take precedence over the running state', () => {
    const app = mountTable([listItem({ pendingApprovals: [{ id: 'p' }], activeJob: { state: 'RUNNING' } }), listItem({ id: 'th2', pendingQuestion: { id: 'q' } })])
    expect(app.text()).toContain('fleet.threads.history.approval')
    expect(app.text()).toContain('fleet.threads.history.question')
    expect(app.text()).not.toContain('fleet.threads.session.live')
    app.unmount()
  })
})
