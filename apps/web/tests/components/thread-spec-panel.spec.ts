import { describe, expect, jest, test } from '@jest/globals'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as Vue from 'vue'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { useThreadPanelState } from '~/composables/useThreadPanelState'
import { lineDiff } from '~/lib/nax-config-diff'
import type { FleetFlowDto } from '~/lib/fleet-flows'
import type { ThreadDetailDto, ThreadSpecVersionSummary, ThreadWorktreeDto } from '~/lib/thread-types'

/**
 * thread-spec-panel-flow US-009: the read-only spec panel.
 *
 * Every mount drives the real `ThreadSpecPanel.vue` and the real `useThreadSpecVersions` over a fake API client, so
 * what a test observes is what the panel asked the permission-scoped spec-version routes for and what it rendered
 * from their answers. `renderThreadMarkdown` is doubled (the real one reaches the DOM sanitizer, which jest's node
 * environment cannot load) and the double records what it was given; `ThreadFlowsPanel` is registered as a stub,
 * because AC-8 is about the panel placing it for the thread, not about the flows list it then loads.
 */

const panelFile = webFile('components', 'fleet', 'threads', 'ThreadSpecPanel.vue')
const selectFile = webFile('components', 'fleet', 'NativeSelect.vue')

const THREAD_ID = 'th1'
const SLUG = 'web'
const DRAFT_SHA = 'b'.repeat(64)
const PUBLISHED_SHA = 'a'.repeat(64)
const UNSTORED_SHA = 'f'.repeat(64)

const OLD_SPEC = ['# Draft spec', '', '## Goals', '', 'The owner reads the draft.', ''].join('\n')
const NEW_SPEC = [
  '# Draft spec',
  '',
  '## Goals',
  '',
  'The owner reads the draft.',
  'The owner also reads the differences.',
  '',
  '## Open Questions',
  '',
  '- Should the panel be read-only?',
  '',
  '## Acceptance Criteria',
  '',
  '1. [unit] the panel shows the latest version.',
  '2. [unit] the Ask button quotes the line.',
  '',
].join('\n')
const LIB_SPEC = ['# Lib spec', '', '## Goals', '', 'The library draft.', ''].join('\n')

const worktree = (over: Partial<ThreadWorktreeDto> = {}): ThreadWorktreeDto => ({
  id: 'tw1',
  threadId: THREAD_ID,
  repoId: 'r1',
  repo: 'acme/app',
  feature: 'f',
  baseRef: 'main',
  specPath: '.nax/features/f/spec.md',
  writtenPaths: [],
  publishedSha: null, mocksAhead: false, mockSkipReason: null, uiMockGap: null, latestSpecUiImpact: null,
  specPublished: false,
  lastWrite: null,
  stale: false,
  prUrl: null,
  prNumber: null,
  prError: null,
  prReviewJobId: null,
  prReviewError: null,
  handoff: { plan: null, run: null },
  latestSpecVersion: null,
  latestSpecSha256: null,
  publishedSpecSha256: null,
  ...over,
})

const thread = (worktrees: ThreadWorktreeDto[]): ThreadDetailDto => ({
  id: THREAD_ID,
  kind: 'PROJECT',
  mode: 'ask',
  repoId: null,
  baseRef: null,
  feature: null,
  title: 'Draft the spec',
  createdById: 'u1',
  runnerId: 'rn1',
  backend: { kind: 'native', model: 'gpt-5' },
  status: 'ACTIVE',
  archivedAt: null,
  skills: [],
  maxCostUsd: '5',
  costUsd: '0',
  tokens: null,
  specPath: null,
  pendingQuestion: null,
  session: null,
  lastActivityAt: '2026-12-18T00:00:00.000Z',
  createdAt: '2026-12-18T00:00:00.000Z',
  activeJob: null,
  preApproval: null,
  sendRefusal: null,
  handoff: { plan: null, run: null },
  worktrees,
})

/** What one worktree's spec-version routes answer: its stored versions, newest first, and each one's text. */
interface StoredSpec {
  versions: ThreadSpecVersionSummary[]
  contents: Record<number, string>
}

const stored = (versions: Array<{ version: number; sha256: string; content: string }>): StoredSpec => ({
  versions: versions.map(({ version, sha256 }) => ({ version, sha256, bytes: 10, createdAt: '2026-12-18T00:00:00.000Z' })),
  contents: Object.fromEntries(versions.map(({ version, content }) => [version, content])),
})

/** The story's fixture: acme/app has a published baseline (v1) and an unpublished draft (v2). */
const appSpec = (): StoredSpec => stored([
  { version: 2, sha256: DRAFT_SHA, content: NEW_SPEC },
  { version: 1, sha256: PUBLISHED_SHA, content: OLD_SPEC },
])
const libSpec = (): StoredSpec => stored([{ version: 1, sha256: 'c'.repeat(64), content: LIB_SPEC }])

interface FakeApi {
  get: jest.Mock<(_path: string) => Promise<unknown>>
  calls: string[]
}

/** Answers `/projects/web/threads/th1/worktrees/:repoId/spec-versions[/:version]` from `specs`. */
function fakeApi(specs: Record<string, StoredSpec>): FakeApi {
  const calls: string[] = []
  const get = jest.fn(async (path: string): Promise<unknown> => {
    calls.push(path)
    const match = /^\/projects\/web\/threads\/th1\/worktrees\/([^/]+)\/spec-versions(?:\/(\d+))?$/.exec(path)
    if (match === null) throw new Error(`unexpected path ${path}`)
    const spec = specs[match[1]]
    if (spec === undefined) throw new Error(`no stored spec for ${match[1]}`)
    if (match[2] === undefined) return spec.versions
    const row = spec.versions.find(candidate => candidate.version === Number(match[2]))
    if (row === undefined) throw new Error(`no stored version ${match[2]} for ${match[1]}`)
    return { ...row, content: spec.contents[row.version] }
  })
  return { get, calls }
}

/** A markdown renderer that turns the two heading levels of the fixtures into elements, the way `marked` does. */
function fakeMarkdown(content: string): string {
  return content
    .split('\n')
    .filter(line => line.trim() !== '')
    .map((line) => {
      const heading = /^(#{1,6})\s+(.*)$/.exec(line)
      if (heading !== null) return `<h${heading[1].length}>${heading[2]}</h${heading[1].length}>`
      return `<p>${line}</p>`
    })
    .join('')
}

/** AC-8's child: renders its two props so a test reads what the panel handed it. */
const flowsPanelStub = {
  name: 'StubThreadFlowsPanel',
  props: ['slug', 'threadId', 'repoId'],
  setup: (props: { slug?: string; threadId?: string; repoId?: string }) => () =>
    Vue.h('x-stub-flow-panel', { 'data-testid': 'flow-panel-stub', 'data-slug': props.slug ?? '', 'data-thread': props.threadId ?? '', 'data-repo': props.repoId ?? '' }),
}

interface PanelMount {
  app: Mounted
  api: FakeApi
  markdown: Array<{ content: string; slug?: string }>
}

async function mountPanel(options: { thread?: ThreadDetailDto; specs?: Record<string, StoredSpec>; repoId?: string; tab?: string; collapsible?: boolean; collapsed?: boolean; flowAllRepos?: boolean; realFlowsPanel?: boolean; flows?: FleetFlowDto[]; rail?: { needsYou: number; todo: { done: number; total: number } | null; flowKind: 'running' | 'needs' | 'waiting_merge' | 'stopped' | 'done' | null }; shellSlots?: boolean; flowSlot?: boolean; focusSpies?: Map<string, jest.Mock>; noFocus?: boolean } = {}): Promise<PanelMount> {
  const api = fakeApi(options.specs ?? { r1: appSpec(), r2: libSpec() })
  const markdown: Array<{ content: string; slug?: string }> = []
  const realFlowsPanel = options.realFlowsPanel === true
    ? loadSfc(webFile('components', 'fleet', 'threads', 'ThreadFlowsPanel.vue'), {
        useI18n: () => enI18n(),
        useProjectPermissions: () => ({
          permissions: Vue.computed(() => ({ has: (key: string) => key === 'fleet.flow.read', hasOwn: () => false })),
        }),
      }, {
        '~/composables/useThreadFlows': {
          useThreadFlows: () => ({ records: Vue.ref(options.flows ?? []), load: async () => undefined, clear: () => undefined }),
        },
      })
    : flowsPanelStub as unknown
  const app = mountSfc(panelFile, {
    props: {
      slug: SLUG,
      thread: options.thread ?? thread([worktree({ latestSpecVersion: 2, latestSpecSha256: DRAFT_SHA, publishedSpecSha256: PUBLISHED_SHA })]),
      ...(options.repoId === undefined ? {} : { repoId: options.repoId }),
      ...(options.tab === undefined ? {} : { tab: options.tab }),
      ...(options.collapsible === undefined ? {} : { collapsible: options.collapsible }),
      ...(options.collapsed === undefined ? {} : { collapsed: options.collapsed }),
      ...(options.flowAllRepos === undefined ? {} : { flowAllRepos: options.flowAllRepos }),
      ...(options.rail === undefined ? {} : { rail: options.rail }),
    },
    slots: {
      ...(options.shellSlots ? { pinned: () => Vue.h('div', { 'data-testid': 'pinned-content' }, 'Pinned'), bar: () => Vue.h('div', { 'data-testid': 'bar-content' }, 'Bar') } : {}),
      ...(options.flowSlot ? { flow: () => Vue.h('div', { 'data-testid': 'flow-slot-content' }, 'Flow slot') } : {}),
    }, 
    components: {
      ...uiStubs,
      ...(options.focusSpies === undefined ? {} : { Button: Vue.defineComponent({
        inheritAttrs: false,
        setup(_props, { attrs, slots }) {
          Vue.onMounted(() => {
            const id = String(attrs['data-testid'] ?? '')
            if (id !== '' && options.noFocus !== true) {
              const spy = jest.fn()
              options.focusSpies?.set(id, spy)
              const element = (Vue.getCurrentInstance()?.proxy as { $el?: { focus?: () => void } } | null)?.$el
              if (element !== undefined) element.focus = spy
            }
          })
          return () => Vue.h('button', attrs, slots.default?.())
        },
      }) }),
      FleetNativeSelect: loadSfc(selectFile),
      FleetThreadsThreadFlowsPanel: realFlowsPanel,
    },
    alias: {
      '~/lib/thread-markdown': {
        renderThreadMarkdown: (content: string, slug?: string): string => {
          markdown.push({ content, slug })
          return fakeMarkdown(content)
        },
      },
    },
    globals: { useI18n: () => enI18n(), useApi: () => ({ $api: { get: api.get } }) },
  })
  await settle()
  return { app, api, markdown }
}

const settle = async (): Promise<void> => {
  for (let index = 0; index < 8; index += 1) {
    await new Promise((resolve) => { setImmediate(resolve) })
    await Vue.nextTick()
  }
}

/** Fires the element's click handler and lets the re-render settle. */
async function click(node: FakeNode | undefined): Promise<void> {
  if (typeof node?.props.onClick !== 'function') throw new Error('the element has no click handler')
  ;(node.props.onClick as () => void)()
  await settle()
}

/** Every HTML string the panel handed to `v-html`. */
function htmlStrings(app: Mounted): string[] {
  const out: string[] = []
  const visit = (node: FakeNode): void => {
    if (typeof node.props.innerHTML === 'string') out.push(node.props.innerHTML)
    node.children.forEach(visit)
  }
  visit(app.root)
  return out
}

/** Every `data-testid` in the tree, in document order. */
function testIds(app: Mounted): string[] {
  const out: string[] = []
  const visit = (node: FakeNode): void => {
    const id = node.props['data-testid']
    if (typeof id === 'string') out.push(id)
    node.children.forEach(visit)
  }
  visit(app.root)
  return out
}

const diffRows = (app: Mounted): string[] =>
  app.find('[data-testid="spec-diff-line"]').map(node => `${String(node.props['data-kind'])}:${app.textOf(node)}`)

const markerOf = (kind: string): string => (kind === 'add' ? '+' : kind === 'del' ? '-' : '')

describe('US-009 ThreadSpecPanel', () => {
  test('AC-1: a failed spec-version load still renders the Flow pane when selected', async () => {
    const { app } = await mountPanel({ specs: {} })
    await click(app.one('[data-testid="spec-tab-flow"]'))
    expect(app.one('[data-testid="spec-pane-flow"]')).toBeDefined()
    app.unmount()
  })

  test('AC-2: a failed spec-version load does not show the failure note in the Flow pane', async () => {
    const { app } = await mountPanel({ specs: {} })
    await click(app.one('[data-testid="spec-tab-flow"]'))
    expect(app.one('[data-testid="spec-load-failed"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-3: a failed spec-version load shows the failure note in the Spec pane', async () => {
    const { app } = await mountPanel({ specs: {} })
    expect(app.one('[data-testid="spec-load-failed"]')).toBeDefined()
    app.unmount()
  })
  test('AC-5: renders the Spec tab with the latest version rendered as markdown', async () => {
    const { app, markdown } = await mountPanel()

    expect(app.one('[data-testid="spec-tab-spec"]')?.props['aria-selected']).toBe('true')
    expect(markdown).toContainEqual({ content: NEW_SPEC, slug: SLUG })
    // The published baseline is a different draft: the Spec tab never renders it.
    expect(markdown).not.toContainEqual({ content: OLD_SPEC, slug: SLUG })
    const html = htmlStrings(app).join('')
    expect(html).toContain('<h2>Goals</h2>')
    expect(html).toContain('<p>The owner also reads the differences.</p>')
    app.unmount()
  })

  test('AC-6: selecting the Source tab renders the latest version raw text', async () => {
    const { app } = await mountPanel()

    await click(app.one('[data-testid="spec-tab-source"]'))

    const pane = app.one('[data-testid="spec-pane-source"]')
    expect(pane).toBeDefined()
    expect(app.textOf(pane as FakeNode)).toContain('## Goals')
    expect(app.textOf(pane as FakeNode)).toContain('The owner also reads the differences.')
    app.unmount()
  })

  test('AC-7: selecting the Changes tab renders the diff of the published stored version against the latest', async () => {
    const { app, markdown } = await mountPanel()

    await click(app.one('[data-testid="spec-tab-changes"]'))

    const expected = lineDiff(OLD_SPEC, NEW_SPEC).lines
      .map(line => `${line.kind}:${`${markerOf(line.kind)}${line.text}`.replace(/\s+/g, ' ').trim()}`)
    expect(diffRows(app)).toEqual(expected)
    expect(diffRows(app)).toContain('add:+The owner also reads the differences.')
    // The baseline is compared as text, never rendered as the draft.
    expect(markdown).not.toContainEqual({ content: OLD_SPEC, slug: SLUG })
    app.unmount()
  })

  test('AC-8: the Flow tab renders ThreadFlowsPanel for the thread', async () => {
    const { app } = await mountPanel()

    await click(app.one('[data-testid="spec-tab-flow"]'))

    const flows = app.one('[data-testid="flow-panel-stub"]')
    expect(flows?.props['data-slug']).toBe(SLUG)
    expect(flows?.props['data-thread']).toBe(THREAD_ID)
    app.unmount()
  })

  test('US-013 AC-15: changing a mounted panel\'s tab prop from spec to flow renders the flow pane', async () => {
    const { app } = await mountPanel({ tab: 'spec' })
    expect(app.one('[data-testid="spec-pane-spec"]')).toBeDefined()
    expect(app.one('[data-testid="spec-pane-flow"]')).toBeUndefined()

    app.setProps({ tab: 'flow' })
    await settle()

    expect(app.one('[data-testid="spec-pane-flow"]')).toBeDefined()
    expect(app.one('[data-testid="spec-pane-spec"]')).toBeUndefined()
    app.unmount()
  })

  test('US-013: the flow slot renders inside the Flow pane above ThreadFlowsPanel', async () => {
    const { app } = await mountPanel({ flowSlot: true })

    await click(app.one('[data-testid="spec-tab-flow"]'))

    const pane = app.one('[data-testid="spec-pane-flow"]') as FakeNode
    const slotContent = app.one('[data-testid="flow-slot-content"]')
    const flows = app.one('[data-testid="flow-panel-stub"]')
    expect(slotContent).toBeDefined()
    expect(flows).toBeDefined()
    expect(pane.children.indexOf(slotContent as FakeNode)).toBeLessThan(pane.children.indexOf(flows as FakeNode))
    app.unmount()
  })

  test('#682: the Flow tab is scoped to the selected worktree repository', async () => {
    const { app } = await mountPanel({
      thread: thread([
        worktree({ id: 'tw1', repoId: 'r1', repo: 'acme/app', latestSpecVersion: 2, latestSpecSha256: DRAFT_SHA, publishedSpecSha256: PUBLISHED_SHA }),
        worktree({ id: 'tw2', repoId: 'r2', repo: 'acme/lib', feature: 'g', latestSpecVersion: 1, latestSpecSha256: 'c'.repeat(64) }),
      ]),
    })
    await click(app.one('[data-testid="spec-tab-flow"]'))
    expect(app.one('[data-testid="flow-panel-stub"]')?.props['data-repo']).toBe('r1')

    ;(app.one('[data-testid="spec-worktree"]')?.props.onChange as (event: unknown) => void)({ target: { value: 'r2' } })
    await settle()

    expect(app.one('[data-testid="flow-panel-stub"]')?.props['data-repo']).toBe('r2')
    app.unmount()
  })

  test('AC-9: a thread with two worktrees offers a switcher, and choosing acme/lib loads the drafts of that worktree', async () => {
    const { app, api, markdown } = await mountPanel({
      thread: thread([
        worktree({ id: 'tw1', repoId: 'r1', repo: 'acme/app', latestSpecVersion: 2, latestSpecSha256: DRAFT_SHA, publishedSpecSha256: PUBLISHED_SHA }),
        worktree({ id: 'tw2', repoId: 'r2', repo: 'acme/lib', feature: 'g', latestSpecVersion: 1, latestSpecSha256: 'c'.repeat(64) }),
      ]),
    })
    const select = app.one('[data-testid="spec-worktree"]')
    expect(select).toBeDefined()
    expect(app.find('option').map(option => option.props.value)).toEqual(['r1', 'r2'])

    ;(select?.props.onChange as (event: unknown) => void)({ target: { value: 'r2' } })
    await settle()

    expect(api.calls).toContain('/projects/web/threads/th1/worktrees/r2/spec-versions')
    expect(api.calls).toContain('/projects/web/threads/th1/worktrees/r2/spec-versions/1')
    expect(markdown[markdown.length - 1]).toEqual({ content: LIB_SPEC, slug: SLUG })
    expect(htmlStrings(app).join('')).toContain('<h1>Lib spec</h1>')
    app.unmount()
  })

  test('AC-15: every English panel key has a non-empty Chinese value', () => {
    const locales = (['en', 'zh'] as const).map(locale => JSON.parse(readFileSync(join(__dirname, '../../i18n/locales', `${locale}.json`), 'utf8')) as { fleet: { threads: { panel: Record<string, string> } } })
    const english = locales[0].fleet.threads.panel
    const chinese = locales[1].fleet.threads.panel
    for (const key of Object.keys(english)) expect(chinese[key]?.trim()).not.toBe('')
  })

  test('US-003 AC-1: expanded toggle uses visible text as its accessible name', async () => {
    const { app } = await mountPanel({ collapsible: true })
    const toggle = app.one('[data-testid="thread-panel-toggle"]')
    expect(toggle?.props['aria-label']).toBeUndefined()
    expect(toggle?.props['aria-expanded']).toBe(true)
    expect(app.textOf(toggle as FakeNode)).toBe('Collapse')
    app.unmount()
  })

  test('US-003 AC-2: collapsed panel uses the wider rail', async () => {
    const { app } = await mountPanel({ collapsible: true, collapsed: true })
    const panel = app.one('[data-testid="thread-spec-panel"]')
    expect(String(panel?.props.class)).toContain('w-24')
    expect(String(panel?.props.class)).not.toContain('w-11')
    app.unmount()
  })

  test('US-003 AC-3: all rail buttons wrap within full rail width', async () => {
    const { app } = await mountPanel({ collapsible: true, collapsed: true, rail: { needsYou: 2, todo: { done: 1, total: 3 }, flowKind: 'stopped' } })
    const rail = app.one('[data-testid="thread-panel-rail"]') as FakeNode
    expect(rail).toBeDefined()
    const controls = app.find('[data-testid="thread-panel-rail-expand"]')
      .concat(app.find('[data-testid="thread-panel-needs-you"]'))
      .concat(app.find(`[aria-label="${enI18n().t('fleet.threads.panel.todo')}"]`))
      .concat(app.find(`[aria-label="${enI18n().t('fleet.threads.panel.flow')}"]`))
    expect(controls).toHaveLength(4)
    for (const control of controls) {
      expect(String(control.props.class)).toContain('whitespace-normal')
      expect(String(control.props.class)).toContain('w-full')
    }
    app.unmount()
  })

  test('US-003 AC-4: collapsing from the header focuses the rail expand control', async () => {
    const focusSpies = new Map<string, jest.Mock>()
    const { app } = await mountPanel({ collapsible: true, focusSpies })
    const toggle = app.one('[data-testid="thread-panel-toggle"]')
    ;(toggle?.props.onClick as () => void)()
    app.setProps({ collapsed: true })
    await settle()
    expect(focusSpies.get('thread-panel-rail-expand')).toHaveBeenCalledTimes(1)
    app.unmount()
  })

  test('US-003 AC-5: expanding from the rail focuses the header toggle', async () => {
    const focusSpies = new Map<string, jest.Mock>()
    const { app } = await mountPanel({ collapsible: true, collapsed: true, focusSpies })
    ;(app.one('[data-testid="thread-panel-rail-expand"]')?.props.onClick as () => void)()
    app.setProps({ collapsed: false })
    await settle()
    expect(focusSpies.get('thread-panel-toggle')).toHaveBeenCalledTimes(1)
    app.unmount()
  })

  test('US-003 AC-6: expanding from needs-you focuses the header toggle', async () => {
    const focusSpies = new Map<string, jest.Mock>()
    const { app } = await mountPanel({ collapsible: true, collapsed: true, focusSpies, rail: { needsYou: 2, todo: null, flowKind: null } })
    ;(app.one('[data-testid="thread-panel-needs-you"]')?.props.onClick as () => void)()
    app.setProps({ collapsed: false })
    await settle()
    expect(focusSpies.get('thread-panel-toggle')).toHaveBeenCalledTimes(1)
    app.unmount()
  })

  test('US-003 AC-7: external collapsed changes do not move focus', async () => {
    const focusSpies = new Map<string, jest.Mock>()
    const { app } = await mountPanel({ collapsible: true, focusSpies })
    app.setProps({ collapsed: true })
    await settle()
    expect(focusSpies.get('thread-panel-rail-expand')).not.toHaveBeenCalled()
    expect(focusSpies.get('thread-panel-toggle')).not.toHaveBeenCalled()
    app.unmount()
  })

  test('US-003 AC-8: a refused collapse cannot hand off focus on a later change', async () => {
    const focusSpies = new Map<string, jest.Mock>()
    const { app } = await mountPanel({ collapsible: true, focusSpies })
    ;(app.one('[data-testid="thread-panel-toggle"]')?.props.onClick as () => void)()
    await settle()
    app.setProps({ collapsed: true })
    await settle()
    for (const spy of focusSpies.values()) expect(spy).not.toHaveBeenCalled()
    app.unmount()
  })

  test('US-003 AC-9: a rail element without focus is safely ignored', async () => {
    const { app } = await mountPanel({ collapsible: true, noFocus: true })
    ;(app.one('[data-testid="thread-panel-toggle"]')?.props.onClick as () => void)()
    app.setProps({ collapsed: true })
    await expect(settle()).resolves.toBeUndefined()
    expect(app.one('[data-testid="thread-panel-rail"]')).toBeDefined()
    app.unmount()
  })

  test('AC-5: collapsible panel has an expanded toggle and AC-6 clicking collapses it', async () => {
    const { app } = await mountPanel({ collapsible: true, collapsed: false })
    const toggle = app.one('[data-testid="thread-panel-toggle"]')
    expect(toggle?.props['aria-expanded']).toBe(true)
    await click(toggle)
    expect(app.emitted('update:collapsed')).toEqual([[true]])
    app.unmount()
  })

  test('AC-7: non-collapsible panel has no toggle', async () => {
    const { app } = await mountPanel()
    expect(app.one('[data-testid="thread-panel-toggle"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-8 and AC-9: collapsed panel displays rail while keeping bar content mounted', async () => {
    const { app } = await mountPanel({ collapsible: true, collapsed: true, shellSlots: true })
    expect(app.one('[data-testid="thread-panel-rail"]')).toBeDefined()
    expect(app.one('[data-testid="bar-content"]')).toBeDefined()
    app.unmount()
  })

  test('AC-10 and AC-11: rail badge shows needs-you count and expands on activation', async () => {
    const { app } = await mountPanel({ collapsible: true, collapsed: true, rail: { needsYou: 3, todo: null, flowKind: null } })
    const badge = app.one('[data-testid="thread-panel-needs-you"]')
    expect(app.textOf(badge as FakeNode)).toBe('3')
    await click(badge)
    expect(app.emitted('update:collapsed')).toEqual([[false]])
    app.unmount()
  })

  test('AC-12, AC-13 and AC-14: sticky tabs and pinned/bar slots straddle scroll region', async () => {
    const { app } = await mountPanel({ collapsible: true, shellSlots: true })
    const tabs = app.one('[data-testid="spec-tabs"]')
    expect(String(tabs?.props.class)).toContain('sticky top-0')
    const pinned = app.one('[data-testid="pinned-content"]')
    const scroll = app.one('[data-testid="thread-panel-scroll"]')
    const bar = app.one('[data-testid="bar-content"]')
    expect(pinned).toBeDefined()
    expect(scroll).toBeDefined()
    expect(bar).toBeDefined()
    const panel = app.one('[data-testid="thread-spec-panel"]') as FakeNode
    const pinnedWrapper = (pinned as FakeNode).parent as FakeNode
    const barWrapper = app.one('[data-testid="spec-bar"]') as FakeNode
    expect(panel.children.indexOf(pinnedWrapper)).toBeLessThan(panel.children.indexOf(scroll as FakeNode))
    expect(panel.children.indexOf(barWrapper)).toBeGreaterThan(panel.children.indexOf(scroll as FakeNode))
    app.unmount()
  })

  test('a single-worktree thread offers no switcher', async () => {
    const { app } = await mountPanel()

    expect(app.one('[data-testid="spec-worktree"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-10: the open-questions block renders before the tab list', async () => {
    const { app } = await mountPanel()

    const block = app.one('[data-testid="spec-open-questions"]')
    expect(block).toBeDefined()
    expect(app.textOf(block as FakeNode)).toContain('- Should the panel be read-only?')
    const order = testIds(app)
    expect(order.indexOf('spec-open-questions')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('spec-tabs')).toBeGreaterThan(order.indexOf('spec-open-questions'))
    app.unmount()
  })

  test('a draft with no open-questions section renders no amber block', async () => {
    const { app } = await mountPanel({
      thread: thread([worktree({ latestSpecVersion: 1, latestSpecSha256: 'c'.repeat(64) })]),
      specs: { r1: stored([{ version: 1, sha256: 'c'.repeat(64), content: OLD_SPEC }]) },
    })

    expect(app.one('[data-testid="spec-open-questions"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-10: a spec whose open-questions section is present but empty still renders the block', async () => {
    const empty = ['# Draft spec', '', '## Open Questions', '', '## Goals', '', 'The owner reads the draft.', ''].join('\n')
    const { app } = await mountPanel({
      thread: thread([worktree({ latestSpecVersion: 1, latestSpecSha256: 'c'.repeat(64) })]),
      specs: { r1: stored([{ version: 1, sha256: 'c'.repeat(64), content: empty }]) },
    })

    const block = app.one('[data-testid="spec-open-questions"]')
    expect(block).toBeDefined()
    expect(app.textOf(block as FakeNode)).toContain(enI18n().t('fleet.threads.specPanel.openQuestions'))
    // The heading of the next section is not part of the block, and no empty body line leaks in.
    expect(app.textOf(block as FakeNode)).not.toContain('The owner reads the draft.')
    app.unmount()
  })

  test('AC-11: clicking Ask on an acceptance-criterion line emits ask with that line quote', async () => {
    const { app } = await mountPanel()

    const rows = app.find('[data-testid="spec-ask-target"]')
    const criterion = rows.find(row => app.textOf(row).includes('the Ask button quotes the line'))
    expect(criterion).toBeDefined()
    await click(app.one('[data-testid="spec-ask"]', criterion))

    expect(app.emitted('ask')).toEqual([['> 2. [unit] the Ask button quotes the line.']])
    app.unmount()
  })

  test('a heading target quotes its own heading line', async () => {
    const { app } = await mountPanel()

    const rows = app.find('[data-testid="spec-ask-target"]')
    const heading = rows.find(row => row.props['data-kind'] === 'heading' && app.textOf(row).includes('Goals'))
    await click(app.one('[data-testid="spec-ask"]', heading))

    expect(app.emitted('ask')).toEqual([['> ## Goals']])
    app.unmount()
  })

  test('AC-12: an unpublished latest draft renders the not-published note', async () => {
    const { app } = await mountPanel()

    const note = app.one('[data-testid="spec-draft-ahead"]')
    expect(note).toBeDefined()
    expect(app.textOf(note as FakeNode)).toBe(enI18n().t('fleet.threads.specPanel.draftAhead'))
    app.unmount()
  })

  test('a worktree whose published spec is the latest draft is not ahead', async () => {
    const { app } = await mountPanel({
      thread: thread([worktree({ latestSpecVersion: 1, latestSpecSha256: PUBLISHED_SHA, publishedSpecSha256: PUBLISHED_SHA })]),
      specs: { r1: stored([{ version: 1, sha256: PUBLISHED_SHA, content: OLD_SPEC }]) },
    })

    expect(app.one('[data-testid="spec-draft-ahead"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-13: a published hash matching no stored version renders the missing-baseline note instead of a diff', async () => {
    const { app } = await mountPanel({
      thread: thread([worktree({ latestSpecVersion: 2, latestSpecSha256: DRAFT_SHA, publishedSpecSha256: UNSTORED_SHA })]),
    })

    await click(app.one('[data-testid="spec-tab-changes"]'))

    const note = app.one('[data-testid="spec-missing-baseline"]')
    expect(note).toBeDefined()
    expect(app.textOf(note as FakeNode)).toBe(enI18n().t('fleet.threads.specPanel.missingBaseline'))
    expect(app.find('[data-testid="spec-diff-line"]')).toHaveLength(0)
    app.unmount()
  })

  test('#702 W-L5: while a newer draft loads, the shown draft stays and an Updating line says it is being replaced', async () => {
    const { app, api } = await mountPanel()
    expect(app.one('[data-testid="spec-refreshing"]')).toBeUndefined()
    api.get.mockImplementation(() => new Promise<unknown>(() => undefined))

    app.setProps({ thread: thread([worktree({ latestSpecVersion: 3, latestSpecSha256: 'c'.repeat(64), publishedSpecSha256: PUBLISHED_SHA })]) })
    await settle()

    const line = app.one('[data-testid="spec-refreshing"]')
    expect(line).toBeDefined()
    expect(line?.props.role).toBe('status')
    expect(app.textOf(line as FakeNode)).toBe('Updating…')
    expect(app.one('[data-testid="spec-pane-empty"]')).toBeUndefined()
    app.unmount()
  })

  test('#702 W-M2: a panel mounted again starts on the tab and worktree the page kept, and reports changes to them', async () => {
    const { app } = await mountPanel({ tab: 'source' })
    expect(app.one('[data-testid="spec-pane-source"]')).toBeDefined()

    const changes = app.one('[data-testid="spec-tab-changes"]')
    ;(changes?.props.onClick as (() => void) | undefined)?.()
    await settle()
    expect(app.emitted('update:tab')).toEqual([['changes']])
    app.unmount()
  })

  test('#702 W-M2: a panel mounted again starts on the worktree the page kept, and reports a new choice', async () => {
    const two = thread([
      worktree({ id: 'tw1', repoId: 'r1', repo: 'acme/app', latestSpecVersion: 2, latestSpecSha256: DRAFT_SHA, publishedSpecSha256: PUBLISHED_SHA }),
      worktree({ id: 'tw2', repoId: 'r2', repo: 'acme/lib', feature: 'g', latestSpecVersion: 1, latestSpecSha256: 'c'.repeat(64) }),
    ])
    const { app, api } = await mountPanel({ thread: two, repoId: 'r2' })
    expect(api.calls[0]).toContain('/worktrees/r2/spec-versions')

    ;(app.one('[data-testid="spec-worktree"]')?.props.onChange as (event: unknown) => void)({ target: { value: 'r1' } })
    await settle()
    expect(app.emitted('update:repoId')).toEqual([['r1']])
    app.unmount()
  })

  test('the bar slot is rendered for the page to fill, and stays empty by itself', async () => {
    const { app } = await mountPanel()

    const bar = app.one('[data-testid="spec-bar"]')
    expect(bar).toBeDefined()
    expect(app.textOf(bar as FakeNode)).toBe('')
    app.unmount()
  })

  test('AC-8: selected worktree refusal renders an unreadable notice independently of draft loading', async () => {
    const { app } = await mountPanel({
      thread: thread([worktree({
        latestSpecVersion: 2,
        latestSpecSha256: DRAFT_SHA,
        specRefusal: { reason: 'unreadable', bytes: null, at: '2026-12-19T08:00:00.000Z' },
      })]),
    })
    const notice = app.one('[data-testid="spec-upload-refused"]')
    expect(notice).toBeDefined()
    expect(app.textOf(notice as FakeNode)).toBe('The spec file cannot be read (a symlink or not a regular file).')
    // #702 W-L4: announced to assistive technology like the other status lines.
    expect(notice?.props.role).toBe('status')
    // Existing content remains visible while the note explains the most recent refused upload.
    expect(app.one('[data-testid="spec-pane-spec"]')).toBeDefined()
    app.unmount()
  })

  test('AC-9: switching to the selected worktree without a refusal removes the refusal note', async () => {
    const { app } = await mountPanel({
      thread: thread([
        worktree({ latestSpecVersion: 2, latestSpecSha256: DRAFT_SHA, specRefusal: { reason: 'unreadable', bytes: null, at: '2026-12-19T08:00:00.000Z' } }),
        worktree({ id: 'tw2', repoId: 'r2', repo: 'acme/lib', latestSpecVersion: 1, latestSpecSha256: 'c'.repeat(64) }),
      ]),
    })
    expect(app.one('[data-testid="spec-upload-refused"]')).toBeDefined()
    ;(app.one('[data-testid="spec-worktree"]')?.props.onChange as (event: unknown) => void)({ target: { value: 'r2' } })
    await settle()
    expect(app.one('[data-testid="spec-upload-refused"]')).toBeUndefined()
    app.unmount()
  })

  test('#697: a refusal-only worktree (first upload refused) renders the panel and its refusal note', async () => {
    const { app } = await mountPanel({
      thread: thread([worktree({
        latestSpecVersion: null,
        specRefusal: { reason: 'too_large', bytes: 300000, at: '2026-12-19T08:00:00.000Z' },
      })]),
      specs: { r1: stored([]) },
    })

    expect(app.one('[data-testid="thread-spec-panel"]')).toBeDefined()
    const notice = app.one('[data-testid="spec-upload-refused"]')
    expect(notice).toBeDefined()
    expect(app.textOf(notice as FakeNode)).toBe('The spec file is too large to show (293 KiB, limit 256 KiB).')
    app.unmount()
  })

  test('#697: a mixed draft/refusal-only thread lists both repositories in the switcher and shows each one\'s note', async () => {
    const { app, api } = await mountPanel({
      thread: thread([
        worktree({ id: 'tw1', repoId: 'r1', repo: 'acme/app', latestSpecVersion: 2, latestSpecSha256: DRAFT_SHA, publishedSpecSha256: PUBLISHED_SHA }),
        worktree({
          id: 'tw2', repoId: 'r2', repo: 'acme/lib', feature: 'g', latestSpecVersion: null,
          specRefusal: { reason: 'unreadable', bytes: null, at: '2026-12-19T08:00:00.000Z' },
        }),
      ]),
      specs: { r1: appSpec(), r2: stored([]) },
    })

    const select = app.one('[data-testid="spec-worktree"]')
    expect(select).toBeDefined()
    expect(app.find('option').map(option => option.props.value)).toEqual(['r1', 'r2'])
    expect(app.one('[data-testid="spec-upload-refused"]')).toBeUndefined()

    ;(select?.props.onChange as (event: unknown) => void)({ target: { value: 'r2' } })
    await settle()

    const notice = app.one('[data-testid="spec-upload-refused"]')
    expect(notice).toBeDefined()
    expect(app.textOf(notice as FakeNode)).toBe('The spec file cannot be read (a symlink or not a regular file).')
    expect(api.calls).toContain('/projects/web/threads/th1/worktrees/r2/spec-versions')

    ;(select?.props.onChange as (event: unknown) => void)({ target: { value: 'r1' } })
    await settle()
    expect(app.one('[data-testid="spec-upload-refused"]')).toBeUndefined()
    app.unmount()
  })

  test('a worktree with no stored draft renders no panel at all', async () => {
    const { app, api } = await mountPanel({ thread: thread([worktree()]) })

    expect(app.one('[data-testid="thread-spec-panel"]')).toBeUndefined()
    expect(api.calls).toEqual([])
    app.unmount()
  })

  test('B2: a collapsed panel with no rail badges still offers an accessible expand control', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: { getItem: jest.fn(() => 'collapsed'), setItem: jest.fn() },
    })
    try {
      const restored = Vue.effectScope().run(() => useThreadPanelState('t-b2'))
      expect(restored?.collapsed.value).toBe(true)
      const { app } = await mountPanel({ collapsible: true, collapsed: restored?.collapsed.value })
      expect(app.one('[data-testid="thread-panel-rail"]')).toBeDefined()
      expect(app.one('[data-testid="thread-panel-needs-you"]')).toBeUndefined()
      expect(app.one('[data-testid="thread-panel-todo"]')).toBeUndefined()
      expect(app.one('[data-testid="thread-panel-flow"]')).toBeUndefined()

      const expand = app.one('[data-testid="thread-panel-rail-expand"]')
      expect(expand).toBeDefined()
      expect(expand?.props['aria-label']).toBe(enI18n().t('fleet.threads.panel.expand'))
      expect(app.textOf(expand as FakeNode)).toBe(enI18n().t('fleet.threads.panel.expand'))

      await click(expand)
      expect(app.emitted('update:collapsed')).toEqual([[false]])
      app.setProps({ collapsed: false })
      await settle()
      expect(app.one('[data-testid="thread-panel-toggle"]')?.props['aria-expanded']).toBe(true)
      app.unmount()
    } finally {
      if (descriptor === undefined) Reflect.deleteProperty(globalThis, 'localStorage')
      else Object.defineProperty(globalThis, 'localStorage', descriptor)
    }
  })

  test('B5: flowAllRepos lists every flow of a multi-repository thread while the default scopes to the worktree', async () => {
    const flowRecord = (id: string, repoId: string): FleetFlowDto => ({
      id, projectId: 'p1', repoId, threadId: THREAD_ID, entry: 'THREAD', createdBy: { type: 'USER', id: 'u1' },
      branch: 'main', specSha: 'sha', pinnedRunnerId: null, roles: { reviewer: 'r', supervisor: 's' }, costCapUsd: '10',
      spentUsd: '0', state: 'RUNNING', approval: null, uiMockGap: null, uiMockGapAcked: false, stopReason: null, stopDetail: null, endedAt: null,
      createdAt: '2026-12-18T00:00:00.000Z', features: [], url: '',
    })
    const two = thread([
      worktree({ id: 'tw1', repoId: 'r1', repo: 'acme/app', latestSpecVersion: 2, latestSpecSha256: DRAFT_SHA, publishedSpecSha256: PUBLISHED_SHA }),
      worktree({ id: 'tw2', repoId: 'r2', repo: 'acme/lib', feature: 'g', latestSpecVersion: 1, latestSpecSha256: 'c'.repeat(64) }),
    ])
    const { app } = await mountPanel({
      thread: two, tab: 'flow', realFlowsPanel: true, flows: [flowRecord('f1', 'r1'), flowRecord('f2', 'r2')],
    })
    const links = (): unknown[] => app.find('[data-stub="nuxt-link"]').map(node => node.props.to)
    expect(links()).toEqual(['/web/flows/f1'])

    app.setProps({ flowAllRepos: true })
    await settle()
    expect(links()).toEqual(['/web/flows/f1', '/web/flows/f2'])

    app.setProps({ flowAllRepos: false })
    await settle()
    expect(links()).toEqual(['/web/flows/f1'])
    app.unmount()
  })
})
