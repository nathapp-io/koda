/**
 * US-011 (findings 05-04, 05-05, 05-07) — a dispatch submission is refused while ticket text is
 * unfinished, a disabled runner cannot be pinned, and what is validated is the snapshot the
 * submission was started with.
 *
 * The page is mounted for real with the real TicketPicker and the real NativeSelect, so the
 * pending-text contract, the Add action and disabled options are the ones a person meets.
 */
import { describe, expect, jest, test, beforeEach } from '@jest/globals'
import * as Vue from 'vue'
import { useField } from 'vee-validate'
import { loadSourceModule, mountSfc, webFile, type FakeNode, type Mounted } from '../helpers/mount-sfc'
import { enI18n, toastRecorder } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'
import { ApiError } from '../../composables/useApi'
import type { FleetRunnerSummary } from '../../lib/fleet-types'

const dispatchPage = webFile('pages', '[project]', 'fleet', 'dispatch.vue')
const nativeSelect = webFile('components', 'fleet', 'NativeSelect.vue')

const realDispatchLib = loadSourceModule(webFile('lib', 'fleet-dispatch.ts')) as Record<string, unknown> & {
  buildDispatchSchema: (t: (key: string) => string) => object
}

/**
 * The page validates its submission snapshot with `buildDispatchSchema`. This alias hands the page
 * the real schema, but a validation that is held waits for `releaseValidation()` first, which is
 * the only way a test can change a field while a submission's validation is still running (05-07).
 */
let deferNextValidation = false
let validationStarted: () => void = () => undefined
let releaseValidation: () => void = () => undefined
let startedPromise: Promise<void> = Promise.resolve()
let releasePromise: Promise<void> = Promise.resolve()

function holdNextValidation(): void {
  deferNextValidation = true
  startedPromise = new Promise<void>((resolve) => { validationStarted = resolve })
  releasePromise = new Promise<void>((resolve) => { releaseValidation = resolve })
}

function gatedSchema(real: object): object {
  return Object.create(real, {
    safeParseAsync: {
      value: async (value: unknown, opts?: unknown) => {
        if (deferNextValidation) {
          deferNextValidation = false
          validationStarted()
          await releasePromise
        }
        return (real as { safeParseAsync: (v: unknown, o?: unknown) => Promise<unknown> }).safeParseAsync(value, opts)
      },
    },
  })
}

const dispatchLib = {
  ...realDispatchLib,
  buildDispatchSchema: (t: (key: string) => string) => gatedSchema(realDispatchLib.buildDispatchSchema(t)),
}

const runner = (over: Partial<FleetRunnerSummary> = {}): FleetRunnerSummary => ({
  id: 'runner-1', name: 'runner-one', os: 'linux', arch: 'x64', labels: [],
  enabled: true, online: true, profiles: [], threadBackends: { native: [], acp: [] },
  projectThreads: false, workspaceThreads: false, ...over,
})

const TICKETS = [
  { ref: 'PULSE-42', title: 'First ticket', status: 'CREATED' },
  { ref: 'PULSE-43', title: 'Second ticket', status: 'CREATED' },
]

/** The page's focus call on a refused submission (US-003 AC-10), spied through `~/lib/focus-target`. */
const focusFirstInvalid = jest.fn()

beforeEach(() => { focusFirstInvalid.mockClear() })

interface FieldHandle {
  value: { value: unknown }
  handleChange: (value: unknown) => void
}

interface MountedDispatch {
  app: Mounted
  fields: Record<string, FieldHandle>
  dispatch: jest.Mock
  findActiveJob: jest.Mock
  runners: Vue.Ref<FleetRunnerSummary[]>
  toast: ReturnType<typeof toastRecorder>
}

function mountDispatch(opts: { runners?: FleetRunnerSummary[] } = {}): MountedDispatch {
  const fields: Record<string, FieldHandle> = {}
  const dispatch = jest.fn(async () => ({
    job: { id: 'job-1' },
    placement: { assigned: true, runnerId: 'runner-1', misfits: [] },
  }))
  const findActiveJob = jest.fn(async () => null)
  const runners = Vue.ref<FleetRunnerSummary[]>(opts.runners ?? [])
  const ticketsApi = { get: jest.fn(async () => ({ records: TICKETS })) }
  const toast = toastRecorder()
  const FormField = {
    props: ['name'],
    setup(props: { name: string }, { slots }: { slots: { default?: (arg: unknown) => unknown } }) {
      const field = useField(() => props.name)
      fields[props.name] = field as unknown as FieldHandle
      const componentField = Vue.computed(() => ({
        modelValue: field.value.value,
        'onUpdate:modelValue': field.handleChange,
        onBlur: field.handleBlur,
      }))
      return () => Vue.h('x-field', slots.default?.({ componentField: componentField.value }) as never)
    },
  }
  const box = (tag: string) => ({
    name: `Stub${tag}`,
    inheritAttrs: false,
    setup(_props: unknown, { slots, attrs }: { slots: { default?: () => unknown }; attrs: Record<string, unknown> }) {
      return () => Vue.h(tag, { ...attrs, 'data-stub': tag }, (slots.default?.() ?? []) as never)
    },
  })
  const TokenInput = {
    props: ['modelValue', 'testId'],
    render(this: { testId: string }) { return Vue.h('x-token-input', { 'data-testid': this.testId }) },
  }
  const app = mountSfc(dispatchPage, {
    components: {
      FormField,
      FormItem: box('x-form-item'),
      FormControl: box('x-form-control'),
      FormLabel: 'label', FormMessage: 'span', Input: 'input', Button: 'button', Badge: 'span',
      Label: 'label', PageHeader: 'header', ErrorState: 'div', LoadingState: 'x-loading-state',
      NuxtLink: 'a', FleetBudgetBanner: 'div', FleetScheduleEditDialog: { render: () => null },
    },
    fleetComponents: ['FleetNativeSelect'],
    alias: {
      '~/lib/fleet-dispatch': dispatchLib,
      '~/lib/focus-target': { focusFirstInvalid },
      // Same ApiError the spec constructs: the page's `err instanceof ApiError` 409 branch.
      '~/composables/useApi': {
        ApiError,
        extractApiError: (error: unknown) => error instanceof Error ? error.message : 'API error',
      },
      '~/components/fleet/FleetTokenListInput.vue': TokenInput,
      '~/components/fleet/DispatchSpecPicker.vue': { render: () => null },
      '~/composables/useThreadsEnabled': { useThreadsEnabled: () => ({ enabled: Vue.ref(null), ask: async () => undefined }) },
      '~/composables/useDispatchSpecs': {
        useDispatchSpecs: () => ({ files: Vue.ref([]), status: Vue.ref('idle'), truncated: Vue.ref(false), load: async () => undefined, reset: () => undefined }),
      },
      '~/composables/useProjectDispatchDefaults': {
        useProjectDispatchDefaults: () => ({ recommendedProfiles: Vue.ref([]), load: async () => undefined }),
      },
    },
    globals: {
      useRoute: () => ({ params: { project: 'koda' }, query: {} }),
      useI18n: () => enI18n(),
      useAppToast: () => toast,
      useApi: () => ({ $api: ticketsApi }),
      useFleetDispatchOptions: () => ({
        repos: Vue.ref([{ id: 'repo-1', owner: 'acme', name: 'app', defaultBranch: 'main' }]),
        runners, moreRepos: Vue.ref(false), moreRunners: Vue.ref(false),
        profileOptions: Vue.ref([]), profileDescriptions: Vue.ref({}), labelOptions: Vue.ref([]),
        runnerName: () => '', load: async () => undefined,
      }),
      useProjectPermissions: () => projectPermissionsStub(['fleet.job.dispatch']),
      useFleetJobs: () => ({ dispatch, findActiveJob }),
    },
  })
  return { app, fields, dispatch, findActiveJob, runners, toast }
}

/** Dispatches the page's form, as activating Start does. */
async function submit(app: Mounted): Promise<void> {
  const form = app.one('[data-testid="dispatch-form"]')
  if (!form || typeof form.props.onSubmit !== 'function') throw new Error('dispatch form did not render')
  await (form.props.onSubmit as (event: Event) => Promise<void>)({
    preventDefault: () => undefined, stopPropagation: () => undefined,
  } as unknown as Event)
  await Vue.nextTick()
}

async function choosePin(app: Mounted): Promise<Mounted> {
  change(app.one('[data-testid="placement-pin"]'), 'pin placement radio')
  await Vue.nextTick()
  return app
}

/** The node a test needs, or a clear failure — the harness reports a miss as undefined. */
function must(node: FakeNode | undefined, what: string): FakeNode {
  if (!node) throw new Error(`missing ${what}`)
  return node
}

/** Fires a node's click handler, as activating the control does. */
function click(node: FakeNode | undefined, what: string): void {
  const handler = must(node, what).props.onClick
  if (typeof handler !== 'function') throw new Error(`${what} is not clickable`)
  handler()
}

/** Fires a node's change handler, as a native radio or select does. */
function change(node: FakeNode | undefined, what: string): void {
  const handler = must(node, what).props.onChange
  if (typeof handler !== 'function') throw new Error(`${what} has no change handler`)
  handler()
}

function pinOption(app: Mounted, value: string) {
  const select = must(app.one('[data-testid="dispatch-pin"]'), 'pin selector')
  return app.find('option', select).find(option => option.props.value === value)
}

/** The real TicketPicker's text input, which the page renders through the picker. */
function ticketInput(app: Mounted): FakeNode {
  return must(app.one('[data-testid="dispatch-tickets-input"]'), 'ticket input')
}

/** Types into the ticket field exactly as typing does: the picker's v-model updates. */
async function typeTicket(app: Mounted, text: string): Promise<void> {
  const update = ticketInput(app).props['onUpdate:modelValue']
  if (typeof update !== 'function') throw new Error('ticket input has no v-model update')
  const type = update as (value: string) => void
  type(text)
  await Vue.nextTick()
}

describe('US-011 NativeSelect disabled options', () => {
  test('AC-4: an option flagged disabled renders as a disabled <option>', () => {
    const app = mountSfc(nativeSelect, {
      props: {
        modelValue: '',
        options: [
          { value: 'runner-1', label: 'runner-one' },
          { value: 'runner-2', label: 'runner-two (disabled)', disabled: true },
        ],
        testid: 'dispatch-pin',
      },
    })
    const options = app.find('option')
    const disabled = options.find(option => option.props.value === 'runner-2')
    expect(disabled).toBeDefined()
    expect(disabled?.props.disabled).toBe(true)
    expect(options.find(option => option.props.value === 'runner-1')?.props.disabled).toBeFalsy()
    app.unmount()
  })
})

describe('US-011 dispatch pin selector', () => {
  test('AC-5: a disabled runner is listed in the pin selector as a disabled option', async () => {
    const m = mountDispatch({
      runners: [runner(), runner({ id: 'runner-2', name: 'runner-two', enabled: false })],
    })
    await Vue.nextTick()
    await choosePin(m.app)

    const disabled = pinOption(m.app, 'runner-2')
    expect(disabled).toBeDefined()
    const option = must(disabled, 'disabled runner option in the pin selector')
    expect(option.props.disabled).toBe(true)
    expect(m.app.textOf(option)).toContain('runner-two')
    expect(m.app.textOf(option)).toContain(enI18n().t('fleet.dispatch.runnerDisabled'))
    expect(pinOption(m.app, 'runner-1')?.props.disabled).toBeFalsy()
    m.app.unmount()
  })

  test('AC-7: an offline but enabled runner stays selectable', async () => {
    const m = mountDispatch({
      runners: [runner({ id: 'runner-offline', name: 'runner-offline', online: false })],
    })
    await Vue.nextTick()
    await choosePin(m.app)

    const offline = must(pinOption(m.app, 'runner-offline'), 'offline runner option in the pin selector')
    expect(offline.props.disabled).toBeFalsy()
    expect(m.app.textOf(offline)).toContain(enI18n().t('fleet.dispatch.runnerOffline'))
    m.app.unmount()
  })

  test('AC-6: a runner disabled after it was pinned is refused on submit', async () => {
    const m = mountDispatch({ runners: [runner()] })
    await Vue.nextTick()
    await choosePin(m.app)
    m.fields.pinnedRunnerId.handleChange('runner-1')
    m.fields.repoId.handleChange('repo-1')
    m.fields.feature.handleChange('login')
    await Vue.nextTick()

    // Enabled when the option was picked; disabled by the time Start is pressed.
    const pinned = m.runners.value[0]
    if (!pinned) throw new Error('runner fixture missing')
    pinned.enabled = false
    await Vue.nextTick()
    await submit(m.app)

    expect(m.dispatch).not.toHaveBeenCalled()
    const message = must(m.app.one('[data-testid="dispatch-runner-disabled"]'), 'runner refusal message')
    expect(m.app.textOf(message)).toBe(enI18n().t('fleet.dispatch.runnerDisabledError'))
    m.app.unmount()
  })
})

/**
 * Starts a submission whose Max cost is invalid (10,001), corrects it to 3.25 while that
 * submission's validation is still running, and settles the submission (05-07).
 */
async function submitInvalidThenCorrect(m: MountedDispatch): Promise<void> {
  m.fields.repoId.handleChange('repo-1')
  m.fields.feature.handleChange('login')
  m.fields.maxCostUsd.handleChange('10001')
  await Vue.nextTick()

  holdNextValidation()
  const pending = submit(m.app)
  await startedPromise
  m.fields.maxCostUsd.handleChange('3.25')
  await Vue.nextTick()
  releaseValidation()
  await pending
}

describe('US-011 dispatch submission snapshot', () => {
  test('AC-8: an invalid submission corrected while validation runs sends no request', async () => {
    const m = mountDispatch()
    await Vue.nextTick()
    await submitInvalidThenCorrect(m)

    expect(m.dispatch).not.toHaveBeenCalled()
    m.app.unmount()
  })

  test('AC-9: a second explicit submit sends one request carrying the corrected 3.25', async () => {
    const m = mountDispatch()
    await Vue.nextTick()
    await submitInvalidThenCorrect(m)
    expect(m.dispatch).not.toHaveBeenCalled()

    await submit(m.app)
    expect(m.dispatch).toHaveBeenCalledTimes(1)
    const bodies = m.dispatch.mock.calls.map(call => call[0] as { maxCostUsd: number })
    expect(bodies.map(body => body.maxCostUsd)).toEqual([3.25])
    m.app.unmount()
  })
})

describe('US-011 ticket picker pending text and Add (05-04)', () => {
  test('AC-1: a typed ticket that was never added refuses the submission and keeps the selection', async () => {
    const m = mountDispatch()
    await Vue.nextTick()
    m.fields.repoId.handleChange('repo-1')
    m.fields.feature.handleChange('login')
    m.fields.ticketRefs.handleChange(['PULSE-42'])
    await Vue.nextTick()
    await typeTicket(m.app, 'PULSE-43')
    await submit(m.app)

    expect(m.dispatch).not.toHaveBeenCalled()
    const message = must(m.app.one('[data-testid="dispatch-pending-ticket"]'), 'pending ticket refusal')
    expect(m.app.textOf(message)).toBe(enI18n().t('fleet.dispatch.pendingTicketText'))
    expect(m.fields.ticketRefs.value.value).toEqual(['PULSE-42'])
    expect(m.app.one('[data-testid="dispatch-tickets-item"]')?.props['data-ref']).toBe('PULSE-42')
    m.app.unmount()
  })

  test('AC-2: Add commits the exact normalized reference and clears the text', async () => {
    const m = mountDispatch()
    await Vue.nextTick()
    await typeTicket(m.app, 'pulse-43')

    const add = must(m.app.one('[data-testid="dispatch-tickets-add"]'), 'Add button')
    expect(m.app.textOf(add)).toBe(enI18n().t('fleet.dispatch.addTicket'))
    expect(add.props.disabled).toBeFalsy()
    click(add, 'Add button')
    await Vue.nextTick()

    expect(m.fields.ticketRefs.value.value).toEqual(['PULSE-43'])
    expect(ticketInput(m.app).props.modelValue).toBe('')
    m.app.unmount()
  })

  test('AC-3: clearing the typed text lets the selected ticket be dispatched alone', async () => {
    const m = mountDispatch()
    await Vue.nextTick()
    m.fields.repoId.handleChange('repo-1')
    m.fields.feature.handleChange('login')
    m.fields.ticketRefs.handleChange(['PULSE-42'])
    await Vue.nextTick()
    await typeTicket(m.app, 'PULSE-43')
    await submit(m.app)
    expect(m.dispatch).not.toHaveBeenCalled()

    await typeTicket(m.app, '')
    await submit(m.app)

    expect(m.dispatch).toHaveBeenCalledTimes(1)
    expect(m.dispatch.mock.calls[0]?.[0]).toMatchObject({ ticketRefs: ['PULSE-42'] })
    m.app.unmount()
  })

  test('Add is offered only for an exact reference: partial search text leaves it disabled', async () => {
    const m = mountDispatch()
    await Vue.nextTick()
    await typeTicket(m.app, 'pulse')

    const add = must(m.app.one('[data-testid="dispatch-tickets-add"]'), 'Add button')
    expect(add.props.disabled).toBe(true)
    m.app.unmount()
  })

  test('adding an already selected reference clears the text and keeps one copy', async () => {
    const m = mountDispatch()
    await Vue.nextTick()
    m.fields.ticketRefs.handleChange(['PULSE-43'])
    await Vue.nextTick()
    await typeTicket(m.app, 'PULSE-43')

    click(must(m.app.one('[data-testid="dispatch-tickets-add"]'), 'Add button'), 'Add button')
    await Vue.nextTick()

    expect(m.fields.ticketRefs.value.value).toEqual(['PULSE-43'])
    expect(ticketInput(m.app).props.modelValue).toBe('')
    m.app.unmount()
  })
})

describe('US-011 dispatch submission regressions', () => {
  test('US-003 AC-10: Max cost 10001 refuses dispatch and focuses the rendered form', async () => {
    const m = mountDispatch()
    await Vue.nextTick()
    m.fields.repoId.handleChange('repo-1')
    m.fields.feature.handleChange('login')
    await Vue.nextTick()
    const cost = must(m.app.one('[data-testid="dispatch-max-cost"]'), 'Max cost input')
    const update = cost.props['onUpdate:modelValue']
    if (typeof update !== 'function') throw new Error('Max cost input has no model binding')
    update('10001')
    await Vue.nextTick()
    await submit(m.app)

    expect(m.dispatch).not.toHaveBeenCalled()
    expect(m.app.one('[data-testid="dispatch-max-cost"]')?.props['aria-invalid']).toBe(true)
    expect(focusFirstInvalid).toHaveBeenCalledTimes(1)
    // Fake renderer elements are plain objects, so Vue's template ref wraps them in a proxy.
    // Compare identity after unwrapping rather than recursively comparing the cyclic element tree.
    expect(Vue.toRaw(focusFirstInvalid.mock.calls[0]?.[0]) === m.app.one('[data-testid="dispatch-form"]')).toBe(true)
    m.app.unmount()
  })

  test('a refused snapshot still opens the advanced section it belongs to and focuses the first invalid control', async () => {
    const m = mountDispatch()
    await Vue.nextTick()
    m.fields.repoId.handleChange('repo-1')
    m.fields.feature.handleChange('login')
    m.fields.profiles.handleChange(['not a profile!'])
    await Vue.nextTick()
    await submit(m.app)

    expect(m.dispatch).not.toHaveBeenCalled()
    expect(m.app.one('[data-testid="dispatch-advanced"]')?.props['aria-expanded']).toBe(true)
    expect(focusFirstInvalid).toHaveBeenCalledTimes(1)
    m.app.unmount()
  })

  test('a pending-approval answer still holds the unchanged resubmit', async () => {
    const m = mountDispatch()
    m.dispatch.mockImplementation(async () => ({ id: 'approval-1', permissionKey: 'fleet.job.dispatch', status: 'pending' }))
    await Vue.nextTick()
    m.fields.repoId.handleChange('repo-1')
    m.fields.feature.handleChange('login')
    await submit(m.app)

    expect(m.dispatch).toHaveBeenCalledTimes(1)
    expect(m.app.one('[data-testid="dispatch-submit"]')?.props.disabled).toBe(true)
    await submit(m.app)
    expect(m.dispatch).toHaveBeenCalledTimes(1)

    m.fields.feature.handleChange('other')
    await Vue.nextTick()
    expect(m.app.one('[data-testid="dispatch-submit"]')?.props.disabled).toBe(false)
    m.app.unmount()
  })

  test('a 409 still looks up the active job for the submitted snapshot', async () => {
    const m = mountDispatch()
    m.dispatch.mockImplementation(async () => { throw new ApiError(409, 'conflict') })
    m.findActiveJob.mockImplementation(async () => ({ id: 'job-active' }))
    await Vue.nextTick()
    m.fields.repoId.handleChange('repo-1')
    m.fields.feature.handleChange('login')
    await submit(m.app)

    expect(m.findActiveJob).toHaveBeenCalledWith('repo-1', 'login')
    expect(m.app.one('[data-testid="dispatch-conflict-link"]')?.props.to).toBe('/koda/fleet/jobs/job-active')
    m.app.unmount()
  })
})
