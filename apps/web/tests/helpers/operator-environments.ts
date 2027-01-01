/*
 * No `@jest/globals` import: this is a helper, not a spec, so `tsc` type-checks it (only
 * `*.spec.ts` is excluded) and the jest module's types are not in the program — `jest.fn` comes
 * from the jest environment the spec mounts in, as in `tests/helpers/project-wizard-harness.ts`.
 */
import * as Vue from 'vue'
import { computed, defineComponent, ref, watch } from 'vue'
import { useField } from 'vee-validate'
import { mountSfc, webFile } from './mount-sfc'
import type { FleetComponentName, Mounted, FakeNode } from './mount-sfc'
import { enI18n, toastRecorder, uiStubs } from './fleet-harness'
import type { ToastRecorder } from './fleet-harness'
import { globalPermissionsStub } from './permission-nav'
import * as apiModule from '../../composables/useApi'
import type { ConfirmOptions } from '../../composables/useConfirm'
import type { FleetPage, FleetRepo } from '~/lib/fleet-types'
import type { OperatorFinding, OperatorOverview } from '~/lib/fleet-operator-types'
import type { FleetEnvironmentDto, FleetEnvironmentList } from '~/lib/fleet-environment-types'

/**
 * US-011 — the harness the Environment specs share. It mounts the real Operator page, so the section
 * is exercised where a person sees it: the permission gate, its own poll, the rows, and the form it
 * opens. The stubs and the fake poller are the ones the Heartbeats spec uses.
 */
export const ENVIRONMENTS_PAGE = webFile('pages', 'admin', 'operator.vue')

/** Every section of the page is real; these specs hold no heartbeat key, so that section never mounts. */
export const REAL: FleetComponentName[] = [
  'FleetOperatorFindingList', 'FleetOperatorCheckList', 'FleetOperatorActionList',
  'FleetNativeSelect', 'FleetOperatorHeartbeatList', 'FleetOperatorEnvironmentList',
]

/**
 * `FormField` hands its slot the vee-validate binding. The default stub is inert, so a spec that
 * submits a real form swaps in this one, whose `handleChange` is what the control's
 * `update:modelValue` reaches.
 */
export const formFieldStub = defineComponent({
  props: { name: { type: String, required: true } },
  setup(props, { slots }) {
    const field = useField(props.name)
    return () => slots.default?.({ componentField: {
      name: props.name, modelValue: field.value.value,
      'onUpdate:modelValue': field.handleChange, onBlur: field.handleBlur,
    } }) as never
  },
})

const { FleetNativeSelect: _selectStub, FormField: _formFieldStub, ...stubs } = uiStubs

/** The server time the operator overview carries (the page measures its findings' ages against it). */
export const GENERATED_AT = '2026-10-05T12:00:00.000Z'

export const ALL_KEYS = [
  'fleet.operator.read', 'fleet.secret.read',
  'fleet.environment.read', 'fleet.environment.create', 'fleet.environment.update', 'fleet.environment.delete',
]

/** One environment as the admin route answers it: watched, with a version and a latest release. */
export const environmentRow = (over: Partial<FleetEnvironmentDto> = {}): FleetEnvironmentDto => ({
  id: 'e1', repoId: 'r1', repo: 'acme/web', name: 'production',
  url: 'https://app.example.com/api/health', versionField: 'version',
  version: '0.6.0', readAt: '2026-10-05T11:56:00.000Z', releaseTag: 'v0.7.0', watching: true,
  ...over,
})

export const listing = (environments: readonly FleetEnvironmentDto[]): FleetEnvironmentList => ({
  environments: [...environments],
})

/** One repository as `GET /fleet/repos` answers it. */
export const repoRow = (over: Partial<FleetRepo> = {}): FleetRepo => ({
  id: 'r1', projectId: 'p1', provider: 'github', owner: 'acme', name: 'web', host: 'github.com',
  defaultBranch: 'main', githubInstallationId: '42', autoReview: false, autoReviewProfiles: [],
  autoReviewMaxCostUsd: '0', autoReviewEnabledById: null, autoReviewEnabledByType: null,
  autoReviewEnabledAt: null, commentCommands: false, commentCommandsEnabledAt: null,
  fixTrustDetectedChecks: false, fixAllowUnprotected: false, ruleOverride: null, gitlab: null,
  createdAt: '2026-09-01T00:00:00.000Z', ...over,
})

/** The page `GET /fleet/repos` answers: the registry, with the repositories the spec asks for. */
export const repoPage = (records: readonly FleetRepo[]): FleetPage<FleetRepo> => ({
  records: [...records], total: records.length, current: 1, size: 100, hasNext: false, hasPrev: false,
})

const overview: OperatorOverview = { generatedAt: GENERATED_AT, checks: [], projects: [] }
const noFindings: FleetPage<OperatorFinding> = {
  records: [], total: 0, current: 1, size: 20, hasNext: false, hasPrev: false,
}

/** The approval request a gated write answers with instead of its result (HTTP 202). */
export const pendingSummary = (permissionKey: string) => ({
  id: 'req-1', permissionKey, projectId: null,
  actorType: 'USER', actorId: 'u1', onBehalfOfType: null, onBehalfOfId: null,
  origin: 'rest', redeem: true, requiredMode: 'human', status: 'pending',
  satisfiedBy: null, approverType: null, approverId: null,
  expiresAt: null, decidedAt: null, settledAt: null, createdAt: GENERATED_AT,
})

export interface Api {
  get: jest.Mock<(path: string, opts?: { query?: Record<string, string> }) => Promise<unknown>>
  post: jest.Mock<(path: string, body: Record<string, unknown>) => Promise<unknown>>
  patch: jest.Mock<(path: string, body: Record<string, unknown>) => Promise<unknown>>
  delete: jest.Mock<(path: string) => Promise<unknown>>
}

/** The composables' pollers get this instead of the browser poller: every task by its interval. */
export function fakePolling() {
  const tasks = new Map<number, Array<() => Promise<void>>>()
  const module = {
    useVisiblePolling: (task: () => Promise<void>, ms: number) => {
      const list = tasks.get(ms) ?? []
      list.push(task)
      tasks.set(ms, list)
      return { start: () => undefined, stop: () => undefined, runNow: () => task(), isActive: () => true }
    },
  }
  /** One tick of every poller registered for that interval, as the browser would run them. */
  const tick = async (ms: number): Promise<void> => {
    for (const task of tasks.get(ms) ?? []) await task()
  }
  return { module, tick, count: (ms: number): number => (tasks.get(ms) ?? []).length }
}

export interface PageOptions {
  /** What `GET /fleet/environments` answers. */
  environments?: () => Promise<unknown> | unknown
  /** What `GET /fleet/repos` answers — the form's picker, with the paging it asked for. */
  repos?: (path: string, query?: Record<string, string>) => Promise<unknown> | unknown
  post?: (path: string, body: Record<string, unknown>) => Promise<unknown>
  patch?: (path: string, body: Record<string, unknown>) => Promise<unknown>
  delete_?: (path: string) => Promise<unknown>
  keys?: string[]
  confirmAnswer?: boolean
}

export interface MountedPage {
  app: Mounted
  api: Api
  toasts: ToastRecorder
  confirms: ConfirmOptions[]
  /** What the page did, in order — how a spec proves a confirm came before its write. */
  order: string[]
  settle: () => Promise<void>
  byId: (id: string) => FakeNode[]
  one: (testid: string) => FakeNode | undefined
  paths: () => string[]
  environmentReads: () => number
  repoReads: () => number
  toastMessages: () => string[]
  rowControl: (testid: string, id?: string) => FakeNode | undefined
  fieldValue: (testid: string) => unknown
  /** The labels the repository picker offers, in order. */
  optionLabels: (testid: string) => string[]
  optionValues: (testid: string) => string[]
  set: (testid: string, value: string) => void
  click: (testid: string) => void
  clickRow: (testid: string, id?: string) => void
  submit: () => Promise<void>
  /** Fill the form the way a person would: a name, an address and the version field. */
  fillForm: (o?: { name?: string; url?: string; versionField?: string; repoId?: string }) => void
  pollEnvironments: () => Promise<void>
  pollerCount: (ms: number) => number
}

export function mountOperatorPage(o: PageOptions = {}): MountedPage {
  const polling = fakePolling()
  const toasts = toastRecorder()
  const confirms: ConfirmOptions[] = []
  const order: string[] = []
  const answer = o.confirmAnswer ?? true
  const api: Api = {
    get: jest.fn(async (path: string, opts?: { query?: Record<string, string> }) => {
      if (path === '/fleet/operator') return overview
      if (path === '/fleet/operator/findings') return noFindings
      if (path === '/fleet/environments') return await (o.environments ?? (() => listing([])))()
      if (path === '/fleet/repos') {
        return await (o.repos ?? ((_: string) => repoPage([repoRow()])))(path, opts?.query)
      }
      throw new Error(`unexpected GET ${path}`)
    }) as unknown as Api['get'],
    post: jest.fn(async (path: string, body: Record<string, unknown>) => {
      order.push('post')
      return await (o.post ?? (() => environmentRow({ id: 'e2', name: 'staging' })))(path, body)
    }) as unknown as Api['post'],
    patch: jest.fn(async (path: string, body: Record<string, unknown>) => {
      order.push('patch')
      return await (o.patch ?? (() => environmentRow()))(path, body)
    }) as unknown as Api['patch'],
    delete: jest.fn(async (path: string) => {
      order.push('delete')
      return await (o.delete_ ?? (() => undefined))(path)
    }) as unknown as Api['delete'],
  }
  const app = mountSfc(ENVIRONMENTS_PAGE, {
    components: { ...stubs, FormField: formFieldStub },
    fleetComponents: REAL,
    alias: { '~/composables/useApi': apiModule, '~/composables/useVisiblePolling': polling.module },
    globals: {
      ref, computed, watch, onMounted: Vue.onMounted, onBeforeUnmount: Vue.onBeforeUnmount,
      useI18n: () => enI18n(),
      useApi: () => ({ $api: api }),
      useAppToast: () => toasts,
      useConfirm: () => ({
        confirm: async (options: ConfirmOptions): Promise<boolean> => {
          confirms.push(options)
          order.push('confirm')
          return answer
        },
        settle: () => undefined,
        current: { value: null },
      }),
      useGlobalPermissions: () => globalPermissionsStub(o.keys ?? ALL_KEYS),
      definePageMeta: () => undefined,
    },
  })
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 8; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await Vue.nextTick()
    }
  }
  const byId = (id: string): FakeNode[] => app.find(`[data-testid="${id}"]`)
  const one = (testid: string): FakeNode | undefined => app.one(`[data-testid="${testid}"]`)
  const paths = (): string[] => api.get.mock.calls.map(([path]) => path)
  const environmentReads = (): number => paths().filter((path) => path === '/fleet/environments').length
  const repoReads = (): number => paths().filter((path) => path === '/fleet/repos').length
  const toastMessages = (): string[] => toasts.calls.map((call) => call.message)
  const rowControl = (testid: string, id = 'e1'): FakeNode | undefined =>
    byId(testid).find((node) => node.props['data-environment'] === id)
  const options = (testid: string): FakeNode[] => {
    const select = one(testid)
    if (!select) throw new Error(`no form control ${testid}`)
    return app.find('option', select)
  }
  /** The value a control shows: an input stub carries its modelValue, the real select its `value`. */
  const fieldValue = (testid: string): unknown => {
    const node = one(testid)
    return node?.props.modelValue ?? node?.props.value
  }
  /**
   * Types into a control the way the control does: an input stub receives `update:modelValue` as a
   * prop, while the real `FleetNativeSelect` emits it from its own native `<select>`.
   */
  const set = (testid: string, value: string): void => {
    const node = one(testid)
    if (!node) throw new Error(`no form control ${testid}`)
    const update = node.props['onUpdate:modelValue']
    if (typeof update === 'function') {
      (update as (next: string) => void)(value)
      return
    }
    const onChange = node.props.onChange
    if (typeof onChange === 'function') {
      (onChange as (event: { target: { value: string } }) => void)({ target: { value } })
      return
    }
    throw new Error(`${testid} cannot be changed: no update:modelValue and no change handler`)
  }
  const click = (testid: string): void => {
    const node = one(testid)
    if (!node) throw new Error(`no ${testid}`)
    ;(node.props.onClick as () => void)()
  }
  const clickRow = (testid: string, id = 'e1'): void => {
    const node = rowControl(testid, id)
    if (!node) throw new Error(`no ${testid} on ${id}`)
    ;(node.props.onClick as () => void)()
  }
  const submit = async (): Promise<void> => {
    const form = app.one('form')
    if (!form) throw new Error('no form')
    await (form.props.onSubmit as () => Promise<void>)()
  }
  const fillForm = (o2: { name?: string; url?: string; versionField?: string; repoId?: string } = {}): void => {
    if (o2.repoId !== undefined) set('fleet-environment-form-repo', o2.repoId)
    set('fleet-environment-form-name', o2.name ?? 'production')
    set('fleet-environment-form-url', o2.url ?? 'https://app.example.com/api/health')
    set('fleet-environment-form-field', o2.versionField ?? 'version')
  }
  const pollEnvironments = async (): Promise<void> => {
    await polling.tick(15_000)
    await settle()
  }
  return {
    app, api, toasts, confirms, order, settle, byId, one, paths, environmentReads, repoReads, toastMessages,
    rowControl, fieldValue, optionLabels: (testid) => options(testid).map((node) => app.textOf(node)),
    optionValues: (testid) => options(testid).map((node) => String(node.props.value)),
    set, click, clickRow, submit, fillForm, pollEnvironments, pollerCount: polling.count,
  }
}
