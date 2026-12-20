import { describe, expect, test } from '@jest/globals'
import { defineComponent, h } from 'vue'
import * as Vue from 'vue'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import type { Mounted } from '../helpers/mount-sfc'
import { enI18n, i18nStub, uiStubs } from '../helpers/fleet-harness'
import { costText } from '~/lib/thread-view'
import type { FleetRunnerSummary } from '~/lib/fleet-types'
import type { ThreadDetailDto } from '~/lib/thread-types'

/**
 * US-006 AC-11 (fleet S5b 1d, 1d2-D12): ThreadHeader.vue — the scope label.
 *
 * A WORKSPACE thread has no repository and no feature branch: where a REPO thread shows
 * `feat/<feature>` and a PROJECT thread shows `fleet.threads.kind.project`, a WORKSPACE thread shows
 * its home project's name (`ThreadListTable` does the same for a WORKSPACE row). A WORKSPACE thread
 * that arrives without a `homeProject` (the API always sends one) falls back to
 * `fleet.threads.kind.workspace` rather than rendering `feat/null`.
 *
 * The REPO and PROJECT assertions of tests/components/thread-timeline.spec.ts are untouched; the
 * REPO case here is the control that pins "where a REPO thread shows feat/<feature>".
 */

const headerFile = webFile('components', 'fleet', 'threads', 'ThreadHeader.vue')

const threadDetail = (over: Record<string, unknown> = {}): ThreadDetailDto => ({
  id: 'th1',
  kind: 'REPO',
  repoId: 'r1',
  baseRef: 'main',
  feature: 'add-auth',
  title: 'Auth spec',
  createdById: 'u1',
  runnerId: null,
  backend: { kind: 'native', model: 'gpt-5' },
  status: 'ACTIVE',
  archivedAt: null,
  skills: [],
  maxCostUsd: '5',
  costUsd: '0',
  tokens: null,
  specPath: '.nax/features/add-auth/prd.json',
  pendingQuestion: null,
  session: null,
  lastActivityAt: '2026-10-14T00:00:00.000Z',
  createdAt: '2026-10-14T00:00:00.000Z',
  activeJob: null,
  sendRefusal: null,
  handoff: { plan: null, run: null },
  ...over,
})

const runner = (over: Record<string, unknown> = {}): FleetRunnerSummary => ({
  id: 'rn1',
  name: 'wk-mac',
  os: 'linux',
  arch: 'x64',
  labels: [],
  enabled: true,
  online: true,
  profiles: [],
  threadBackends: { native: ['m1'], acp: [] },
  projectThreads: true,
  workspaceThreads: true,
  ...over,
})

const dropdownOpen = Symbol('thread-header-dropdown-open')
const dropdownStubs: Record<string, unknown> = {
  DropdownMenu: defineComponent({
    setup(_props, { slots }) {
      const open = Vue.ref(false)
      Vue.provide(dropdownOpen, open)
      return () => Vue.h('x-dropdown-root', slots.default?.())
    },
  }),
  DropdownMenuTrigger: defineComponent({
    setup(_props, { slots }) {
      const open = Vue.inject<{ value: boolean }>(dropdownOpen)
      return () => {
        const trigger = slots.default?.()[0]
        return trigger ? Vue.cloneVNode(trigger, { onClick: () => { if (open) open.value = true } }) : null
      }
    },
  }),
  DropdownMenuContent: defineComponent({
    setup(_props, { slots }) {
      const open = Vue.inject<{ value: boolean }>(dropdownOpen)
      return () => open?.value ? Vue.h('x-dropdown-content', slots.default?.()) : null
    },
  }),
}

const mountHeader = (thread: ThreadDetailDto, runners: FleetRunnerSummary[] = [], projectSlug?: string, actions?: Record<string, unknown>, realControls = false): Mounted =>
  mountSfc(headerFile, {
    props: { thread, runners, ...(projectSlug ? { projectSlug } : {}), ...(actions ? { actions } : {}) },
    components: {
      ...uiStubs,
      ...dropdownStubs,
      FleetThreadsThreadControls: realControls
        ? loadSfc(webFile('components', 'fleet', 'threads', 'ThreadControls.vue'), { useI18n: () => enI18n() })
        : defineComponent({
            props: ['variant', 'isCreator'],
            emits: ['endSession', 'raiseCap', 'archive', 'move'],
            setup(props, { emit }) {
              return () => h('div', { 'data-testid': 'thread-controls', variant: props.variant }, [
                ...(props.isCreator ? [h('button', { 'data-testid': 'thread-end-session', onClick: () => emit('endSession') })] : []),
              ])
            },
          }),
    },
    globals: { useI18n: () => realControls ? enI18n() : i18nStub() },
  })

describe('US-010: ThreadHeader actions', () => {
  test('AC-1, AC-2, AC-3: actions render menu controls and creator live end-session forwarding', async () => {
    const app = mountHeader(threadDetail({ createdById: 'u1', activeJob: { state: 'RUNNING' } }), [], undefined, {
      isCreator: true, canManage: false, canMove: false, archived: false, maxCostUsd: '5', worktrees: [], archiveReopen: 0, flowStatus: null,
    })
    expect(app.one('[data-testid="thread-controls"]')).toBeDefined()
    expect(app.one('[data-testid="thread-controls"]')?.props.variant).toBe('menu')
    expect(app.one('[data-testid="thread-end-session"]')).toBeDefined()
    const endSession = app.one('[data-testid="thread-end-session"]')
    if (endSession?.props.onClick) (endSession.props.onClick as () => void)()
    expect(app.emitted('endSession')).toEqual([[]])
    app.unmount()
  })

  test('AC-4, AC-10: no actions keeps the workspace header without controls or cost menu', () => {
    const app = mountHeader(threadDetail())
    expect(app.one('[data-testid="thread-end-session"]')).toBeUndefined()
    expect(app.one('[data-testid="thread-cost"]')).toBeUndefined()
    expect(app.one('[data-testid="thread-controls"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-5: flow status is appended to the thread cost trigger', () => {
    const app = mountHeader(threadDetail({ costUsd: '1.25' }), [], undefined, {
      isCreator: true, canManage: false, canMove: false, archived: false, maxCostUsd: '5', worktrees: [], archiveReopen: 0,
      flowStatus: { spentUsd: '0.04', costCapUsd: '10' },
    }, true)
    const trigger = app.one('[data-testid="thread-cost"]')
    expect(trigger).toBeDefined()
    expect(trigger ? app.textOf(trigger) : '').toContain('Flow $0.04 / $10')
    app.unmount()
  })

  test('AC-6: actions with null flow status show exactly the metered costText', () => {
    const thread = threadDetail({ costUsd: '1.25', maxCostUsd: '5' })
    const app = mountHeader(thread, [], undefined, {
      isCreator: false, canManage: false, canMove: false, archived: false, maxCostUsd: '5', worktrees: [], archiveReopen: 0, flowStatus: null,
    })
    const trigger = app.one('[data-testid="thread-cost"]')
    expect(trigger ? app.textOf(trigger) : '').toBe(costText(thread))
    app.unmount()
  })

  test('AC-7: an actions-enabled unmetered thread starts the trigger with translated estimated text', () => {
    const app = mountHeader(threadDetail({ backend: { kind: 'acp', agent: 'codex' }, estimatedCostUsd: '0.0424', tokens: { input: 800, output: 76, cacheRead: 0, cacheWrite: 0 } }), [], undefined, {
      isCreator: false, canManage: false, canMove: false, archived: false, maxCostUsd: '5', worktrees: [], archiveReopen: 0, flowStatus: null,
    }, true)
    const trigger = app.one('[data-testid="thread-cost"]')
    expect(trigger ? app.textOf(trigger) : '').toMatch(/^~\$0\.04 estimated/)
    app.unmount()
  })

  test('AC-8: opening thread-cost shows the thread spending cap text row', async () => {
    const app = mountHeader(threadDetail({ maxCostUsd: '5' }), [], undefined, {
      isCreator: false, canManage: false, canMove: false, archived: false, maxCostUsd: '5', worktrees: [], archiveReopen: 0, flowStatus: null,
    }, true)
    const trigger = app.one('[data-testid="thread-cost"]')
    expect(trigger).toBeDefined()
    if (trigger?.props.onClick) (trigger.props.onClick as () => void)()
    await Vue.nextTick()
    expect(app.text()).toContain('Thread spending cap: $5')
    app.unmount()
  })

  test('AC-9: choosing Raise spending cap from cost menu opens the cap dialog', async () => {
    const app = mountHeader(threadDetail({ maxCostUsd: '5' }), [], undefined, {
      isCreator: true, canManage: false, canMove: false, archived: false, maxCostUsd: '5', worktrees: [], archiveReopen: 0, flowStatus: null,
    }, true)
    const trigger = app.one('[data-testid="thread-cost"]')
    expect(trigger).toBeDefined()
    if (trigger?.props.onClick) (trigger.props.onClick as () => void)()
    await Vue.nextTick()
    const raise = app.one('[data-testid="thread-cost-raise-cap"]')
    expect(raise).toBeDefined()
    if (raise?.props.onSelect) (raise.props.onSelect as () => void)()
    await Vue.nextTick()
    expect(app.one('[data-testid="thread-cap-input"]')).toBeDefined()
    app.unmount()
  })
})

describe('US-008: ThreadHeader ticket link', () => {
  test('AC-7 and AC-8: a project header links the ticket ref to its project ticket route', () => {
    const app = mountHeader(threadDetail({ ticket: { id: 't1', ref: 'WEB-3', title: 'Export', status: 'CREATED' } }), [], 'web')
    const link = app.one('[data-testid="thread-ticket-link"]')
    expect(link).toBeDefined()
    expect(app.text()).toContain('WEB-3')
    expect(link?.props.to).toBe('/web/tickets/WEB-3')
    app.unmount()
  })

  test('AC-9: a thread without a ticket has no ticket link', () => {
    const app = mountHeader(threadDetail({ ticket: null }), [], 'web')
    expect(app.one('[data-testid="thread-ticket-link"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-10: a workspace header without projectSlug has no ticket link', () => {
    const app = mountHeader(threadDetail({ ticket: { id: 't1', ref: 'WEB-3', title: 'Export', status: 'CREATED' } }))
    expect(app.one('[data-testid="thread-ticket-link"]')).toBeUndefined()
    app.unmount()
  })
})

describe('US-006 AC-11: ThreadHeader scope label', () => {
  test('AC-11: a WORKSPACE thread whose home project name is Sandbox shows Sandbox and no feat/ text', () => {
    const app = mountHeader(threadDetail({
      kind: 'WORKSPACE',
      repoId: null,
      baseRef: null,
      feature: null,
      specPath: null,
      title: 'Plan the rollout',
      homeProject: { slug: 'acme', name: 'Sandbox' },
    }))

    expect(app.text()).toContain('Sandbox')
    expect(app.text()).not.toContain('feat/')
    app.unmount()
  })

  test('AC-11 (control): a REPO thread renders feat/add-auth in the same place', () => {
    const app = mountHeader(threadDetail())

    expect(app.text()).toContain('feat/add-auth')
    expect(app.text()).not.toContain('Sandbox')
    app.unmount()
  })

  test('AC-11 (edge): a WORKSPACE thread with no home project falls back to the fleet.threads.kind.workspace label, never feat/null', () => {
    const app = mountHeader(threadDetail({
      kind: 'WORKSPACE',
      repoId: null,
      baseRef: null,
      feature: null,
      specPath: null,
      title: 'Plan the rollout',
    }))

    expect(app.text()).toContain('fleet.threads.kind.workspace')
    expect(app.text()).not.toContain('feat/')
    app.unmount()
  })

  test('US-003 AC-6: an unmetered ACP thread shows the label and explanatory title instead of cost', () => {
    const app = mountHeader(threadDetail({
      backend: { kind: 'acp', agent: 'codex' }, costUsd: '0', maxCostUsd: '0.5',
      tokens: { input: 800, output: 76, cacheRead: 0, cacheWrite: 0 },
    }))
    const label = app.find('[title="fleet.threads.detail.unmeteredHint"]')[0]
    expect(app.text()).toContain('fleet.threads.detail.unmetered')
    expect(label).toBeDefined()
    expect(app.text()).not.toContain('$0 / $0.5')
    app.unmount()
  })

  test('US-003 AC-7: a metered native thread keeps its cost and cap text', () => {
    const app = mountHeader(threadDetail({ costUsd: '1.25', maxCostUsd: '5' }))
    expect(app.text()).toContain('$1.25 / $5')
    app.unmount()
  })

  test('AC-11 (edge): a WORKSPACE thread header still shows its runner and cost line', () => {
    const app = mountHeader(
      threadDetail({
        kind: 'WORKSPACE',
        repoId: null,
        baseRef: null,
        feature: null,
        specPath: null,
        title: 'Plan the rollout',
        runnerId: 'rn1',
        homeProject: { slug: 'acme', name: 'Sandbox' },
      }),
      [runner({ id: 'rn1', name: 'wk-mac', online: true })],
    )

    expect(app.text()).toContain('Sandbox')
    expect(app.text()).toContain('wk-mac')
    expect(app.text()).toContain('fleet.common.online')
    expect(app.text()).toContain('$0 / $5')
    app.unmount()
  })
})
