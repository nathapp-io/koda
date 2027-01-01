/**
 * Mounts a real .vue file in node without a DOM: compiles the SFC with vue/compiler-sfc, transpiles
 * its TypeScript, and renders it through a minimal custom renderer that records element props and
 * event handlers. Enough to fire a native event at an element and observe what the component emits,
 * which is what makes behavioural (not source-grep) page/dialog tests possible.
 *
 * `~/…` imports resolve to real files under apps/web; bare specifiers resolve through node require, so
 * a component keeps exercising its real helpers (zod, vee-validate). Nuxt auto-imports are NOT
 * compiled in: pass them through `globals`, and use `alias` to replace a module node cannot require.
 *
 * Only the compiled source is cached; each mount re-instantiates the module, so per-mount state
 * (and the globals it was given) never leak into the next test.
 */
import { readFileSync } from 'fs'
import { createRequire } from 'module'
import { dirname, join } from 'path'
import * as ts from 'typescript'
import * as Vue from 'vue'
import type { Component } from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'

const webRoot = join(__dirname, '..', '..')
const nodeRequire = createRequire(join(webRoot, 'package.json'))

export interface FakeNode {
  tag: string
  props: Record<string, unknown>
  style: Record<string, string>
  children: FakeNode[]
  text: string
  parent: FakeNode | null
  addEventListener: (type: string, listener: (...args: unknown[]) => void) => void
  removeEventListener: (type: string, listener: (...args: unknown[]) => void) => void
  /** What Vue's built-in `v-model` directive asks a native element for; neither a Document nor a ShadowRoot. */
  getRootNode: () => undefined
  readonly options: FakeNode[]
  value: string
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}

export interface MountOptions {
  props?: Record<string, unknown>
  slots?: Record<string, () => unknown>
  /** Nuxt auto-imports the SFC uses without importing (ref, useI18n, useAppToast, …). */
  globals?: Record<string, unknown>
  /** Component-name stubs, e.g. { Badge: { template: '<i><slot/>' } }. */
  components?: Record<string, unknown>
  /**
   * Real `components/fleet/*.vue` to register under their Nuxt auto-import names, so a test mounts
   * the actual component instead of a stub whose placeholder it then asserts on.
   */
  fleetComponents?: readonly FleetComponentName[]
  /** specifier → module, for packages node cannot require (an ESM-only icon package, say). */
  alias?: Record<string, unknown>
}

export interface Mounted {
  root: FakeNode
  exposed: Record<string, unknown> | null
  /**
   * Every node matching a selector, optionally scoped to `scope`. A selector is a tag name (`tr`), an
   * attribute selector (`[data-stub="tr"]`), or a direct-child chain (`a > b`). Stubs share a single
   * element tag, so tests identify them by attribute.
   */
  find: (selector: string, scope?: FakeNode) => FakeNode[]
  /** First match, or undefined — for single-element assertions. */
  one: (selector: string) => FakeNode | undefined
  /** Concatenated text of the whole tree, comments stripped. */
  text: () => string
  /** All text under one node — how a test identifies a button by its label. */
  textOf: (found: FakeNode) => string
  /** Args of every emit the component fired, in order; filtered by name when given. */
  emitted: (name?: string) => unknown[][]
  /**
   * Update the root component's props. The props are wrapped in a reactive proxy at mount time
   * (see Vue's createApp), so re-assigning keys here triggers any `watch`/`computed` that reads
   * them — this is the path that lets a test simulate "open the dialog" and observe its watcher.
   */
  setProps: (props: Record<string, unknown>) => void
  /** Reach the running component instance, mostly for `defineExpose` handles the test drives. */
  instance: () => { expose?: Record<string, unknown> } | null
  unmount: () => void
}

const node = (tag: string, text = ''): FakeNode => ({
  tag,
  props: {},
  style: {},
  scrollTop: 0,
  scrollHeight: 0,
  clientHeight: 0,
  children: [],
  text,
  parent: null,
  // Native v-model directives attach listeners even though the custom renderer does not dispatch DOM events.
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  /**
   * Vue's built-in `v-model` directive asks a native element for its root node before it writes a new
   * value, and compares that root against `Document` / `ShadowRoot`. This node answers `undefined`,
   * which is neither, so the directive skips its activeElement branch. (The node test environment has
   * no DOM, so a spec that updates a `v-model` on a native control also defines those two
   * constructors — see `tests/components/failed-vs-empty-states.spec.ts`.)
   */
  getRootNode: () => undefined,
  get options() { return this.children.filter((child) => child.tag === 'option') },
  get value() { return String(this.props.value ?? '') },
  set value(value: string) { this.props.value = value },
})

/**
 * All the text under `n`, comments excluded. A node's own `text` is only set by `setText`, so an
 * element's label lives in its descendants — this is what "does this button say Edit?" needs.
 */
export function textOf(n: FakeNode): string {
  const parts: string[] = []
  const visit = (node: FakeNode): void => {
    if (node.tag === '#comment') return
    // Only a text node carries copy; an element's own `text` is empty unless setElementText filled it.
    if (node.tag === '#text') parts.push(node.text)
    node.children.forEach(visit)
  }
  visit(n)
  return parts.join('').replace(/\s+/g, ' ').trim()
}

const renderer = Vue.createRenderer({
  createElement: (tag: string) => node(tag),
  createText: (text: string) => node('#text', text),
  createComment: (text: string) => node('#comment', text),
  setText: (n: FakeNode, text: string) => { n.text = text },
  setElementText: (n: FakeNode, text: string) => { n.children = [node('#text', text)] },
  insert: (child: FakeNode, parent: FakeNode, anchor: FakeNode | null) => {
    child.parent = parent
    const at = anchor ? parent.children.indexOf(anchor) : -1
    parent.children = at < 0 ? [...parent.children, child] : [...parent.children.slice(0, at), child, ...parent.children.slice(at)]
  },
  remove: (child: FakeNode) => {
    if (child.parent) child.parent.children = child.parent.children.filter((c) => c !== child)
  },
  patchProp: (el: FakeNode, key: string, _prev: unknown, next: unknown) => { el.props = { ...el.props, [key]: next } },
  parentNode: (n: FakeNode) => n.parent,
  nextSibling: (n: FakeNode) => {
    if (!n.parent) return null
    return n.parent.children[n.parent.children.indexOf(n) + 1] ?? null
  },
})

/**
 * Vue's reactivity helpers, injected from the real `vue` so a mounted component shares one runtime.
 * The rest are Nuxt auto-imports a test supplies per mount.
 */
const VUE_HELPERS = ['ref', 'computed', 'reactive', 'watch', 'onMounted', 'onBeforeUnmount', 'onUnmounted', 'nextTick', 'useId', 'useAttrs'] as const

/** Nuxt auto-import names injected as undefined unless the test supplies them (see MountOptions.globals). */
const NUXT_AUTO_IMPORTS = [
  'useI18n', 'useAppToast', 'useState', 'useHead', 'navigateTo', 'clearError', 'useApi', 'useColorMode', 'useRuntimeConfig', 'definePageMeta', 'useRegistrationStatus',
  'defineNuxtRouteMiddleware', 'abortNavigation', 'createError',
  'useAsyncData', 'useVisiblePolling', 'useFleetRunners', 'useFleetRepos', 'useRoute', 'useRouter',
  'useFleetDispatchOptions', 'useFleetJobs', 'useFleetMissions', 'useApprovalInbox', 'useHeldRequests', 'useProjectMembers', 'useThreadFlowStatus', 'useThreadFlowStatusDriver', 'useFlowRetry', 'useThreadPanelState', 'useThreadMocks',
  // The ticket page reads the live comment list through useNuxtData (US-007 mounts it for real).
  'useNuxtData',
  'useAdminUsers', 'useProjectEvents', 'useAuth', 'useProjectMemberNames', 'useTimelineEvents', 'useFleetJobLogs',
  'useFleetRepoConfig', 'useSkillCatalog', 'useProjectSkills', 'useThread', 'useThreads', 'useThreadHandoffJobs', 'onBeforeRouteLeave', 'onBeforeRouteUpdate', 'useProjectAgentNames',
  // The personal thread pages (US-005/US-006) auto-import these two; tests override them through globals.
  'useWorkspaceThreads', 'useWorkspaceThread', 'useUnifiedThreads', 'useThreadPins',
  // The workspace thread detail page (US-006) reads the home project's runner summaries through it.
  'useProjectRunnerSummaries', 'useConfirm',
  // Permissions P1 US-006: every gated control reads its keys through one of these two, so any spec
  // that mounts a component holding one must override it through `globals`.
  'useGlobalPermissions', 'useProjectPermissions', 'useProjectPermissionsFor',
  // Project-scoped permissions that are resolved from a reactive slug.
  // Permissions P1 US-010: the Admin -> Roles page and its editor read the roles API through this.
  'useRoles',
  // Permissions P1 US-011: the principal-roles dialog and the Admin -> Users page read and write
  // bindings through this, so any spec mounting them overrides it through `globals`.
  'useRoleBindings',
  // Permissions P1 US-013: the project members panel lists the project roles through this, so its
  // spec injects the real composable the same way.
  'useProjectRoles',
  // operator-telegram US-011: the Telegram section of the notification settings reads its calls and
  // state through this, so a spec supplies the real composable (or a double) through `globals`.
  'useTelegramSettings',
] as const

/** Defaults for auto-imports a test did not supply; `definePageMeta` is a compile-time no-op macro. */
const AUTO_IMPORT_DEFAULTS: Record<string, unknown> = {
  definePageMeta: () => undefined,
  useHead: () => undefined,
  // Thread pages auto-import useThread/useThreads (US-004): tests override them through globals.
  useThread: undefined,
  useThreads: undefined,
  useThreadFlowStatus: () => ({ status: Vue.ref(null), refresh: async () => undefined }),
  useThreadFlowStatusDriver: () => ({ notifyFleetJob: () => undefined, notifyResync: () => undefined }),
  useFlowRetry: () => ({ view: Vue.ref({ allowed: false, busy: false, held: false, requestId: null }), retry: async () => undefined }),
  useThreadPanelState: () => ({ collapsed: Vue.ref(false) }),
  useThreadMocks: () => ({ mocks: Vue.ref([]), load: async () => undefined }),
  // Pages may mount without exercising roster lookups; these tests should make no API request.
  useProjectAgentNames: () => ({ agents: [], load: async () => undefined, nameOf: () => null }),
  onBeforeRouteLeave: () => undefined,
  onBeforeRouteUpdate: () => undefined,
  useConfirm: () => ({ confirm: async () => true, settle: () => undefined, current: { value: null } }),
  useProjectPermissionsFor: () => ({ permissions: Vue.ref({ has: () => false, hasOwn: () => false }) }),
}

/** Compiled JS per file: the expensive half, safe to reuse across mounts. */
const sourceCache = new Map<string, string>()

function transpile(source: string, file: string): string {
  // Nuxt/Vite-only syntax that `new Function` cannot parse. The harness renders on the client, so
  // `import.meta.server` is false and `import.meta.client` is true (see useApi.ts's base-URL branch).
  const runnable = source
    .replace(/\bimport\.meta\.server\b/g, 'false')
    .replace(/\bimport\.meta\.client\b/g, 'true')
  return ts.transpileModule(runnable, {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
}

function compileFile(file: string): string {
  const cached = sourceCache.get(file)
  if (cached !== undefined) return cached
  const js = file.endsWith('.vue')
    ? transpile(compileScript(parse(readFileSync(file, 'utf-8'), { filename: file }).descriptor, { id: 'test', inlineTemplate: true }).content, file)
    : transpile(readFileSync(file, 'utf-8'), file)
  sourceCache.set(file, js)
  return js
}

/** Instantiates one module: its own scope, its own module state, the caller's globals. */
function instantiate(file: string, globals: Record<string, unknown>, alias: Record<string, unknown>): Record<string, unknown> {
  const localRequire = (id: string): unknown => {
    if (id in alias) return alias[id]
    if (id === 'vue') return Vue
    if (id.startsWith('~/') || id.startsWith('@/')) {
      const base = join(webRoot, id.slice(2))
      return requireRelative(base, id, file)
    }
    if (id.startsWith('./') || id.startsWith('../')) {
      // Relative imports resolve against the requiring module's own file (node semantics),
      // so a real `~/lib/*` chain with `./sibling` imports loads instead of falling to
      // nodeRequire, which anchors at package.json and cannot see them.
      return requireRelative(join(dirname(file), id), id, file)
    }
    return nodeRequire(id)
  }
  /** Resolves a concrete base path to a loadable module, or reports the same failure node would. */
  const requireRelative = (base: string, id: string, from: string): unknown => {
    for (const candidate of [base, `${base}.ts`, `${base}.vue`, join(base, 'index.ts')]) {
      if (!exists(candidate)) continue
      return instantiate(candidate, globals, alias)
    }
    throw new Error(`mount-sfc: cannot resolve ${id} from ${from}`)
  }
  const mod: { exports: Record<string, unknown> } = { exports: {} }
  // Auto-imports are destructured onto the module scope, but only the ones this module does not
  // itself declare: `composables/useApi.ts` defines and exports `useApi`, so injecting it again
  // would be a redeclaration. Skipping it is safe — the module's own binding is the real one.
  const js = compileFile(file)
  const bindings: Record<string, unknown> = {
    ...Object.fromEntries(VUE_HELPERS.map((name) => [name, (Vue as unknown as Record<string, unknown>)[name]])),
    ...Object.fromEntries(NUXT_AUTO_IMPORTS.map((name) => [name, AUTO_IMPORT_DEFAULTS[name]])),
    ...globals,
  }
  const injected = [...VUE_HELPERS, ...NUXT_AUTO_IMPORTS].filter((name) => !declaresTopLevel(js, name))
  const prelude = `const { ${injected.join(', ')} } = __auto;\n`
  new Function('require', 'module', 'exports', '__auto', prelude + js)(
    localRequire, mod, mod.exports, Object.fromEntries(injected.map((name) => [name, bindings[name]])),
  )
  return mod.exports
}

/** True when the compiled module declares `name` at top level (so injecting it would collide). */
function declaresTopLevel(js: string, name: string): boolean {
  return new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?(?:const|let|var|function|class)\\s+${name}\\b`).test(js)
}

function exists(file: string): boolean {
  try {
    readFileSync(file)
    return true
  } catch {
    return false
  }
}

/**
 * Records the component's own emits. Handlers must reach it as *vnode props* (which is where Vue's
 * `emit()` looks), so they are injected by a wrapper rather than by declaring them as props.
 */
function withEmitRecorder(inner: Component, record: (name: string, args: unknown[]) => void): Component {
  const declared = (inner as { emits?: string[] | Record<string, unknown> }).emits
  const names = Array.isArray(declared) ? declared : Object.keys(declared ?? {})
  return {
    name: 'EmitRecorder',
    // Without this, Vue's attr fallthrough clones the component root vnode and mergeProps
    // concatenates the recorded listener with the raw one (onDecide -> [record, raw]), so every
    // emit reached the root prop handler twice. The render below forwards attrs explicitly.
    inheritAttrs: false,
    setup(_props: unknown, { attrs, slots, expose }: { attrs: Record<string, unknown>; slots: Record<string, unknown>; expose: (value: Record<string, unknown>) => void }) {
      const child = Vue.ref<{ $?: { exposed?: Record<string, unknown> } } | null>(null)
      expose({
        get insertQuote() { return child.value?.$?.exposed?.insertQuote },
        get follow() { return child.value?.$?.exposed?.follow },
        // US-013: the spec approval bar's start-control focus, driven by the page's start-again handler.
        get focusStart() { return child.value?.$?.exposed?.focusStart },
      })
      const listeners: Record<string, unknown> = {}
      for (const name of names) {
        const onEvent = `on${String(name)[0]?.toUpperCase()}${String(name).slice(1)}`
        listeners[onEvent] = (...args: unknown[]) => {
          record(name, args)
          const forward = attrs[onEvent] as ((...a: unknown[]) => void) | undefined
          forward?.(...args)
        }
      }
      return () => Vue.h(inner as never, { ...attrs, ...listeners, ref: child } as never, Object.keys(slots).length > 0 ? slots : undefined)
    },
  }
}

/**
 * Registers a real `components/fleet/*.vue` under the name Nuxt gives it: the directory prefix plus
 * the file name. Auto-import resolution is part of what a component depends on, so a test can wire
 * the real component instead of stubbing it.
 */
export function registerFleetComponents(app: { component: (name: string, c: Component) => void }): void {
  for (const [name, file] of Object.entries({
    FleetRepoReachabilityBadge: 'RepoReachabilityBadge.vue',
    FleetRepoAutoReview: 'RepoAutoReview.vue',
    FleetRepoFixChecks: 'RepoFixChecks.vue',
    FleetRepoFixUnprotected: 'RepoFixUnprotected.vue',
    FleetRepoMissionMerge: 'RepoMissionMerge.vue',
    FleetRepoCiRerun: 'RepoCiRerun.vue',
    FleetRepoReleaseWatch: 'RepoReleaseWatch.vue',
    FleetRepoRuleOverrideDialog: 'RepoRuleOverrideDialog.vue',
    FleetAge: 'Age.vue',
    FleetRunnerCapabilityChips: 'RunnerCapabilityChips.vue',
    FleetNativeSelect: 'NativeSelect.vue',
    FleetThreadsThreadQueuedNotice: 'threads/ThreadQueuedNotice.vue',
  })) {
    app.component(name, instantiate(webFile('components', 'fleet', file), {}, {}).default as Component)
  }
}

/** The globals a real `components/fleet/*.vue` needs: i18n, and a toast if it renders one. */
export function fleetComponentGlobals(): Record<string, unknown> {
  return { useI18n: () => ({ t: (key: string) => key, te: () => false }) }
}

const FLEET_COMPONENT_FILES: Record<FleetComponentName, string> = {
  FleetReviewTimingCard: 'ReviewTimingCard.vue',
  FleetAge: 'Age.vue',
  FleetRunnerCapabilityChips: 'RunnerCapabilityChips.vue',
  FleetRepoReachabilityBadge: 'RepoReachabilityBadge.vue',
  FleetRepoAutoReview: 'RepoAutoReview.vue',
  FleetRepoFixChecks: 'RepoFixChecks.vue',
  FleetRepoFixUnprotected: 'RepoFixUnprotected.vue',
  FleetRepoMissionMerge: 'RepoMissionMerge.vue',
  FleetRepoCiRerun: 'RepoCiRerun.vue',
  FleetRepoReleaseWatch: 'RepoReleaseWatch.vue',
  FleetRepoCommentCommands: 'RepoCommentCommands.vue',
  FleetRepoRuleOverrideDialog: 'RepoRuleOverrideDialog.vue',
  FleetNativeSelect: 'NativeSelect.vue',
  FleetThreadsThreadQueuedNotice: 'threads/ThreadQueuedNotice.vue',
  FleetBudgetTable: 'BudgetTable.vue',
  FleetScheduleTable: 'ScheduleTable.vue',
  FleetScheduleHistory: 'ScheduleHistory.vue',
  FleetJobApprovals: 'JobApprovals.vue',
  FleetJobWorkflow: 'FleetJobWorkflow.vue',
  FleetAnalyticsPanel: 'analytics/Panel.vue',
  FleetAnalyticsBarList: 'analytics/BarList.vue',
  FleetAnalyticsSeriesLegend: 'analytics/SeriesLegend.vue',
  FleetAnalyticsChartDataTable: 'analytics/ChartDataTable.vue',
  FleetAnalyticsSummaryTiles: 'analytics/SummaryTiles.vue',
  FleetAnalyticsRangePicker: 'analytics/RangePicker.vue',
  FleetAnalyticsStoryTable: 'analytics/StoryTable.vue',
  FleetAnalyticsJobTable: 'analytics/JobTable.vue',
  FleetAnalyticsIngestNotice: 'analytics/IngestNotice.vue',
  FleetAnalyticsIngestTable: 'analytics/IngestTable.vue',
  FleetDashboardTiles: 'dashboard/Tiles.vue',
  FleetDashboardAttentionList: 'dashboard/AttentionList.vue',
  FleetDashboardActiveRunsTable: 'dashboard/ActiveRunsTable.vue',
  FleetDashboardRecentRunsList: 'dashboard/RecentRunsList.vue',
  FleetDashboardRunnerHealthList: 'dashboard/RunnerHealthList.vue',
  FleetDashboardCredentialDigestChips: 'dashboard/CredentialDigestChips.vue',
  FleetDashboardOverview: 'dashboard/Overview.vue',
  FleetOperatorFindingList: 'operator/FindingList.vue',
  // US-007: the Checks section of the Operator page.
  FleetOperatorCheckList: 'operator/CheckList.vue',
  // US-013: the Actions section of the Operator page.
  FleetOperatorActionList: 'operator/ActionList.vue',
  // US-010: the Heartbeats section of the Operator page.
  FleetOperatorHeartbeatList: 'operator/HeartbeatList.vue',
  // US-011: the Environments section of the Operator page.
  FleetOperatorEnvironmentList: 'operator/EnvironmentList.vue',
  FleetCredentialsCredentialGrid: 'credentials/CredentialGrid.vue',
  FleetCredentialsProfileInventory: 'credentials/ProfileInventory.vue',
  FleetCredentialsStoredKeys: 'credentials/StoredKeys.vue',
}

export function loadSfc(file: string, globals: Record<string, unknown> = {}, alias: Record<string, unknown> = {}): Component {
  return instantiate(file, globals, { 'lucide-vue-next': vueIconStubs(), ...alias }).default as Component
}

/** Load named exports from a source module through the same auto-import and alias environment. */
export function loadSourceModule(file: string, globals: Record<string, unknown> = {}, alias: Record<string, unknown> = {}): Record<string, unknown> {
  return instantiate(file, globals, { 'lucide-vue-next': vueIconStubs(), ...alias })
}

export function mountSfc(file: string, options: MountOptions = {}): Mounted {
  const globals = options.globals ?? {}
  const alias = { 'lucide-vue-next': vueIconStubs(), ...(options.alias ?? {}) }
  const records: [string, unknown[]][] = []
  const inner = instantiate(file, globals, alias).default as Component
  const root = node('#root')
  const recordedInner = withEmitRecorder(inner, (name, args) => records.push([name, args]))
  const mountedComponent = options.slots === undefined ? recordedInner : Vue.defineComponent({
    setup: () => () => Vue.h(recordedInner, options.props ?? {}, options.slots),
  })
  const app = renderer.createApp(mountedComponent, options.slots === undefined ? options.props ?? {} : {})
  for (const [name, stub] of Object.entries(options.components ?? {})) app.component(name, stub as Component)
  // The real fleet components get the same globals the page gives them, so their own auto-imports
  // (useI18n) resolve without each test repeating that setup.
  const childGlobals = { useI18n: globals.useI18n, useAppToast: globals.useAppToast, ...globals }
  for (const name of options.fleetComponents ?? []) {
    app.component(name, instantiate(webFile('components', 'fleet', FLEET_COMPONENT_FILES[name]), childGlobals, alias).default as Component)
  }
  app.mount(root)
  const matches = (n: FakeNode, selector: string): boolean => {
  const attr = /^\[([\w-]+)="(.*)"\]$/.exec(selector)
  return attr ? n.props[attr[1]] === attr[2] : n.tag === selector
}

/** Collects the direct children of `node` matching the next selector in a chain. */
const descend = (chain: string[], node: FakeNode, into: FakeNode[]): FakeNode[] => {
  const [head, ...rest] = chain
  for (const child of node.children) {
    if (!matches(child, head)) continue
    if (rest.length === 0) into.push(child)
    else descend(rest, child, into)
  }
  return into
}

/**
 * Supports a tag, `[attr="value"]`, and a `>` direct-child chain. Enough to scope an assertion to
 * one table's rows without pulling in a CSS engine.
 */
const walk = (selector: string, from: FakeNode = root, into: FakeNode[] = []): FakeNode[] => {
  const chain = selector.split('>').map((part) => part.trim())
  for (const child of from.children) {
    if (matches(child, chain[0])) {
      if (chain.length === 1) into.push(child)
      else descend(chain.slice(1), child, into)
    }
    walk(selector, child, into)
  }
  return into
}
  return {
    root,
    exposed: (() => {
      const instance = (app as unknown as { _instance?: { exposed?: Record<string, unknown> | null; subTree?: { component?: { exposed?: Record<string, unknown> | null; subTree?: unknown } } } })._instance
      let component = instance?.subTree?.component
      while (component?.subTree && typeof component.subTree === 'object' && 'component' in component.subTree) {
        component = (component.subTree as { component?: typeof component }).component
      }
      return component?.exposed ?? instance?.exposed ?? null
    })(),
    find: (selector: string, scope?: FakeNode) => walk(selector, scope ?? root),
    one: (selector: string, scope?: FakeNode) => walk(selector, scope ?? root)[0],
    text: () => textOf(root),
    textOf,
    emitted: (name?: string) => records.filter(([n]) => name === undefined || n === name).map(([, args]) => args),
    /**
     * Update the props on the running component instance directly. Vue stores the live props
     * on `_instance.props` as a `shallowReactive` proxy; mutating it here fires any watcher
     * declared on the component (`watch(() => props.x, …)`) and triggers a re-render — the
     * path a test needs to "open the dialog" without a real parent.
     */
    setProps: (next: Record<string, unknown>) => {
      const appInstance = (app as unknown as { _instance?: { props?: Record<string, unknown>; subTree?: { component?: { props?: Record<string, unknown>; subTree?: { component?: { props?: Record<string, unknown> } } } } } })._instance
      const targets: Array<Record<string, unknown>> = []
      if (appInstance?.props) targets.push(appInstance.props)
      let subtree: { component?: { props?: Record<string, unknown>; subTree?: { component?: { props?: Record<string, unknown> } } } } | undefined = appInstance?.subTree
      while (subtree) {
        if (subtree.component?.props) targets.push(subtree.component.props)
        subtree = subtree.component?.subTree
      }
      for (const target of targets) {
        for (const [key, value] of Object.entries(next)) target[key] = value
      }
    },
    /**
     * Walks the running instance tree and returns the first child component's exposed bindings.
     * The harness wraps the inner component in a `withEmitRecorder` shim, so the dialog's
     * `defineExpose` lives on `app._instance.subTree.component.exposed`. Tests that want to
     * drive a method on a child component (the dialog's `loadCandidates`, say) get it here.
     */
    instance: () => {
      const appInstance = (app as unknown as { _instance?: { subTree?: { component?: { exposed?: Record<string, unknown> } } } })._instance
      const exposed = appInstance?.subTree?.component?.exposed
      return exposed ? { expose: exposed } : null
    },
    unmount: () => app.unmount(),
  }
}

/**
 * Mounts a bare setup function in a real component instance, so a composable under test gets its
 * `onMounted` / `onBeforeUnmount` hooks (a composable called outside a component registers none).
 * Renders nothing; the caller keeps whatever the setup produced.
 */
export function mountSetup(setup: () => unknown): { unmount: () => void } {
  const app = renderer.createApp({ setup() { setup(); return () => null } })
  app.mount(node('#root'))
  return { unmount: () => app.unmount() }
}

/** Lucide icons are ESM-only; a stub renders an empty span so the tree stays walkable. */
function vueIconStubs(): Record<string, unknown> {
  return new Proxy({}, { get: () => ({ name: 'Icon', template: '<i class="icon" />' }) })
}

/** The `~/lib`, `~/composables` and `~/components` paths a fleet component reaches for. */
export const webFile = (...parts: string[]): string => join(webRoot, ...parts)

/** The `components/fleet/*.vue` files, by the name Nuxt auto-imports them under. */
export type FleetComponentName =
  | 'FleetReviewTimingCard' | 'FleetAge' | 'FleetRunnerCapabilityChips' | 'FleetRepoReachabilityBadge' | 'FleetRepoAutoReview' | 'FleetRepoFixChecks' | 'FleetRepoFixUnprotected' | 'FleetRepoMissionMerge' | 'FleetRepoCiRerun' | 'FleetRepoReleaseWatch' | 'FleetRepoCommentCommands' | 'FleetRepoRuleOverrideDialog' | 'FleetNativeSelect' | 'FleetBudgetTable'
  | 'FleetScheduleTable' | 'FleetScheduleHistory'
  | 'FleetJobApprovals' | 'FleetJobWorkflow'
  | 'FleetAnalyticsPanel' | 'FleetAnalyticsBarList' | 'FleetAnalyticsSeriesLegend' | 'FleetAnalyticsChartDataTable'
  | 'FleetAnalyticsSummaryTiles' | 'FleetAnalyticsRangePicker' | 'FleetAnalyticsStoryTable' | 'FleetAnalyticsJobTable'
  | 'FleetAnalyticsIngestNotice' | 'FleetAnalyticsIngestTable'
  | 'FleetDashboardTiles' | 'FleetDashboardAttentionList' | 'FleetDashboardActiveRunsTable' | 'FleetDashboardRecentRunsList'
  | 'FleetDashboardRunnerHealthList' | 'FleetDashboardCredentialDigestChips' | 'FleetDashboardOverview'
  | 'FleetOperatorFindingList' | 'FleetOperatorCheckList' | 'FleetOperatorActionList' | 'FleetOperatorHeartbeatList' | 'FleetOperatorEnvironmentList'
  | 'FleetCredentialsCredentialGrid' | 'FleetCredentialsProfileInventory' | 'FleetCredentialsStoredKeys' | 'FleetThreadsThreadQueuedNotice'
