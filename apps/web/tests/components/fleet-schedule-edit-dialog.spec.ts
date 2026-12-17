import { describe, test, expect, afterEach, jest } from '@jest/globals'
import * as Vue from 'vue'
import { defineComponent, ref, computed, watch, nextTick } from 'vue'
import { useField } from 'vee-validate'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { uiStubs, enI18n, toastRecorder } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'
import { ApiError } from '../../composables/useApi'
import type { ScheduleDto } from '../../lib/fleet-types'

const dialog = webFile('components', 'fleet', 'ScheduleEditDialog.vue')
const formFieldStub = defineComponent({
  props: { name: { type: String, required: true } },
  setup(props, { slots }) {
    const field = useField(props.name)
    return () => slots.default?.({ componentField: {
      name: props.name, modelValue: field.value.value,
      'onUpdate:modelValue': field.handleChange, onBlur: field.handleBlur,
    } }) as never
  },
})

const tokenListStub = {
  props: { modelValue: Array, suggestions: Array, placeholder: String, testId: String, groupByPrefix: Boolean },
  render(this: { $props: Record<string, unknown> }) {
    return Vue.h('x-token-list', {
      'data-testid': this.$props.testId,
      'data-group-by-prefix': String(this.$props.groupByPrefix),
    })
  },
}

const schedule = (over: Partial<ScheduleDto> = {}): ScheduleDto => ({
  id: 's1', projectId: 'p1', repoId: 'r1', name: 'nightly', cron: '0 9 * * 1-5', timezone: 'Asia/Singapore', feature: 'login',
  ref: 'main', profiles: ['fast'], maxCostUsd: '5.0000', selectorLabels: [], pinnedRunnerId: 'run1', bashMode: 'raw', approvalTimeoutSec: 600, enabled: true,
  nextFireAt: '2026-10-05T01:00:00.000Z', lastFiredAt: null, lastJobId: null, lastPassedCount: 0, noProgressTicks: 0,
  noProgressLimit: 3, disabledReason: null, totalCostUsd: '0.0000', createdById: 'u1', updatedById: 'u1',
  createdAt: '2026-10-02T00:00:00.000Z', updatedAt: '2026-10-02T00:00:00.000Z', ...over,
})

interface Api { post: jest.Mock; patch: jest.Mock }

function harness(over: Partial<Api> = {}) {
  const api: Api = {
    post: jest.fn(async () => schedule({ id: 'new' })),
    patch: jest.fn(async () => schedule()),
    ...over,
  }
  const toasts = toastRecorder()
  ;(globalThis as Record<string, unknown>).useApi = () => ({ $api: api })
  // vee-validate validates asynchronously, then the request settles: drain both before asserting.
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await new Promise((resolve) => { setTimeout(resolve, 0) })
      await Vue.nextTick()
    }
  }
  return { api, toasts, flush }
}

interface FocusSpy { focusFirstInvalid: jest.Mock; focusById: jest.Mock }

/** The focus helpers, replaced so a submit's focus move is observable. */
const focusSpy = (): FocusSpy => ({ focusFirstInvalid: jest.fn(() => false), focusById: jest.fn(() => false) })

function mountDialog(
  props: Record<string, unknown>, api: Api, toasts: ReturnType<typeof toastRecorder>,
  navigateTo = jest.fn(), focus: FocusSpy = focusSpy(),
) {
  return mountSfc(dialog, {
    components: { ...uiStubs, FormField: formFieldStub },
    props: { slug: 'koda', repoOptions: [{ value: 'r1', label: 'acme/app' }], runnerOptions: [{ value: 'run1', label: 'mac-1' }], ...props },
    alias: { '~/composables/useApi': apiModule, '~/lib/focus-target': focus, '~/components/fleet/FleetTokenListInput.vue': tokenListStub },
    globals: {
      ref, computed, watch, nextTick,
      onMounted: Vue.onMounted,
      onBeforeUnmount: Vue.onBeforeUnmount,
      useI18n: () => enI18n(),
      navigateTo,
      useAppToast: () => toasts,
      useApi: () => ({ $api: api }),
    },
  })
}

const submit = async (app: ReturnType<typeof mountDialog>): Promise<void> => {
  await (app.one('form')?.props.onSubmit as () => Promise<void>)()
}
const testids = (app: ReturnType<typeof mountDialog>): string[] =>
  [...app.find('[data-stub="fleet-select"]').map((n) => n.props.testid), ...app.find('[data-stub="input"]').map((n) => n.props['data-testid'])]
    .filter((id): id is string => typeof id === 'string')

afterEach(() => { delete (globalThis as Record<string, unknown>).useApi; jest.useRealTimers() })

describe('FleetScheduleEditDialog (behaviour)', () => {
  test('profile token list receives grouping and label token list does not', async () => {
    const profileHarness = harness()
    const profiles = mountDialog({ open: true, schedule: schedule() }, profileHarness.api, profileHarness.toasts)
    await profileHarness.flush()
    expect(profiles.one('[data-testid="fleet-schedule-profiles"]')?.props['data-group-by-prefix']).toBe('true')
    profiles.unmount()

    const labelHarness = harness()
    const labels = mountDialog({ open: true, schedule: schedule({ pinnedRunnerId: null, selectorLabels: ['gpu'] }) }, labelHarness.api, labelHarness.toasts)
    await labelHarness.flush()
    expect(labels.one('[data-testid="fleet-schedule-labels"]')?.props['data-group-by-prefix']).toBe('false')
    labels.unmount()
  })

  test('edit of a pinned schedule patches every editable field, keeps the pin, then emits saved and closes', async () => {
    const { api, toasts, flush } = harness()
    const app = mountDialog({ open: true, schedule: schedule() }, api, toasts)
    await flush()

    await submit(app)
    await flush()

    expect(api.patch).toHaveBeenCalledWith('/projects/koda/fleet/schedules/s1', {
      name: 'nightly', cron: '0 9 * * 1-5', timezone: 'Asia/Singapore', ref: 'main', profiles: ['fast'], maxCostUsd: 5,
      noProgressLimit: 3, selectorLabels: [], pinnedRunnerId: 'run1', bashMode: 'raw',
    })
    expect(app.emitted('saved')).toHaveLength(1)
    expect(app.emitted('update:open').at(-1)).toEqual([false])
    expect(toasts.successes).toEqual(['Schedule saved'])
    app.unmount()
  })

  test('edit of a labels schedule sends pinnedRunnerId null (Review Focus 1)', async () => {
    const { api, toasts, flush } = harness()
    const app = mountDialog({ open: true, schedule: schedule({ pinnedRunnerId: null, selectorLabels: ['gpu'] }) }, api, toasts)
    await flush()
    await submit(app)
    await flush()
    expect(api.patch).toHaveBeenCalledWith('/projects/koda/fleet/schedules/s1', expect.objectContaining({ selectorLabels: ['gpu'], pinnedRunnerId: null }))
    app.unmount()
  })

  test('create shows repo and feature; edit shows the fixed hint instead (D203)', async () => {
    const { api, toasts, flush } = harness()
    const create = mountDialog({ open: true, schedule: null }, api, toasts)
    await flush()
    expect(testids(create)).toEqual(expect.arrayContaining(['fleet-schedule-repo', 'fleet-schedule-feature', 'fleet-schedule-placement']))
    expect(create.text()).not.toContain('The repo and the feature are fixed after create.')
    create.unmount()

    const edit = mountDialog({ open: true, schedule: schedule() }, api, toasts)
    await flush()
    expect(testids(edit)).not.toContain('fleet-schedule-repo')
    expect(testids(edit)).not.toContain('fleet-schedule-feature')
    expect(edit.text()).toContain('The repo and the feature are fixed after create.')
    edit.unmount()
  })

  test('the placement select offers the three modes, and the pin select is shown for a pinned schedule', async () => {
    const { api, toasts, flush } = harness()
    const app = mountDialog({ open: true, schedule: schedule() }, api, toasts)
    await flush()
    const placement = app.find('[data-stub="fleet-select"]').find((n) => n.props.testid === 'fleet-schedule-placement')
    expect(((placement?.props.options ?? []) as Array<{ value: string }>).map((o) => o.value)).toEqual(['auto', 'labels', 'pin'])
    expect(testids(app)).toContain('fleet-schedule-pin')
    app.unmount()
  })

  test('US-001 AC-13: an empty create form does not post and focuses the first invalid control', async () => {
    const { api, toasts, flush } = harness()
    const focus = focusSpy()
    const app = mountDialog({ open: true, schedule: null }, api, toasts, jest.fn(), focus)
    await flush()
    await submit(app)
    await flush()

    expect(api.post).not.toHaveBeenCalled()
    expect(focus.focusFirstInvalid).toHaveBeenCalledTimes(1)
    // The fake renderer's records are not stable across a re-render, so the form is named by its
    // tag and test id rather than by identity.
    const target = focus.focusFirstInvalid.mock.calls[0]?.[0] as { tag?: string; props?: Record<string, unknown> } | undefined
    expect(target?.tag).toBe('form')
    expect(target?.props?.['data-testid']).toBe('fleet-schedule-form')
    app.unmount()
  })

  test('an empty create form does not post', async () => {
    const { api, toasts, flush } = harness()
    const app = mountDialog({ open: true, schedule: null }, api, toasts)
    await flush()
    await submit(app)
    await flush()
    expect(api.post).not.toHaveBeenCalled()
    app.unmount()
  })

  test('an escalate schedule shows the timeout and the warning, and patches the stored 90 s back unchanged', async () => {
    const { api, toasts, flush } = harness()
    const app = mountDialog({ open: true, schedule: schedule({ bashMode: 'escalate', approvalTimeoutSec: 90 }) }, api, toasts)
    await flush()
    expect(testids(app)).toEqual(expect.arrayContaining(['fleet-schedule-bash-mode', 'fleet-schedule-approval-timeout']))
    expect(app.find('[data-testid="fleet-schedule-bash-warning"]')).toHaveLength(1)
    await submit(app)
    await flush()
    expect(api.patch).toHaveBeenCalledWith('/projects/koda/fleet/schedules/s1', expect.objectContaining({ bashMode: 'escalate', approvalTimeoutSec: 90 }))
    app.unmount()
  })

  test('a raw schedule hides the timeout and the warning', async () => {
    const { api, toasts, flush } = harness()
    const app = mountDialog({ open: true, schedule: schedule() }, api, toasts)
    await flush()
    expect(testids(app)).toContain('fleet-schedule-bash-mode')
    expect(testids(app)).not.toContain('fleet-schedule-approval-timeout')
    expect(app.find('[data-testid="fleet-schedule-bash-warning"]')).toHaveLength(0)
    app.unmount()
  })

  test('a refused save keeps the dialog open, shows the server message and emits failed', async () => {
    const { api, toasts, flush } = harness({
      patch: jest.fn(async () => { throw new ApiError(400, 'The schedule fires more often than every 15 minutes') }),
    })
    const app = mountDialog({ open: true, schedule: schedule() }, api, toasts)
    await flush()
    await submit(app)
    await flush()
    expect(toasts.errors).toEqual(['The schedule fires more often than every 15 minutes'])
    expect(app.emitted('failed')).toHaveLength(1)
    expect(app.emitted('update:open')).toEqual([])
    app.unmount()
  })
})

describe('FleetScheduleEditDialog schedule preview (US-009)', () => {
  async function changeField(app: ReturnType<typeof mountDialog>, id: string, value: string): Promise<void> {
    const input = app.one(`[data-testid="${id}"]`)
    ;(input?.props['onUpdate:modelValue'] as ((value: string) => void) | undefined)?.(value)
    await Vue.nextTick()
  }

  async function drainPromises(): Promise<void> {
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
    await Vue.nextTick()
  }

  test('create-only users can edit the cron without a forbidden preview request', async () => {
    jest.useFakeTimers()
    const { api, toasts } = harness()
    const app = mountDialog({ open: true, schedule: null, canPreview: false }, api, toasts)
    try {
      await changeField(app, 'fleet-schedule-cron', '0 9 * * *')
      jest.advanceTimersByTime(500)
      await drainPromises()
      expect(api.post).not.toHaveBeenCalled()
      expect(app.text()).toContain('Previewing run times')
    } finally {
      app.unmount()
      jest.useRealTimers()
    }
  })

  test('B3: opening an existing schedule previews its stored cron and zone without touching a field', async () => {
    jest.useFakeTimers()
    const post = jest.fn(async (path: string) => path.endsWith('/preview')
      ? { cron: '0 9 * * 1-5', timezone: 'Asia/Singapore', nextFires: ['2026-12-03T01:00:00.000Z', '2026-12-04T01:00:00.000Z', '2026-12-07T01:00:00.000Z'] }
      : schedule())
    const api: Api = { post, patch: jest.fn(async () => schedule()) }
    const app = mountDialog({ open: true, schedule: schedule() }, api, toastRecorder())
    expect(post).not.toHaveBeenCalled()
    jest.advanceTimersByTime(400)
    await drainPromises()
    expect(post).toHaveBeenCalledTimes(1)
    expect(post).toHaveBeenCalledWith('/projects/koda/fleet/schedules/preview', { cron: '0 9 * * 1-5', timezone: 'Asia/Singapore' })
    expect(app.find('[data-testid="fleet-schedule-preview"] > ol > li')).toHaveLength(3)
    app.unmount()
    jest.useRealTimers()
  })

  test('B3: reopening the same dialog previews the stored values again', async () => {
    jest.useFakeTimers()
    const post = jest.fn(async (path: string) => path.endsWith('/preview')
      ? { cron: '', timezone: '', nextFires: ['2026-12-03T01:00:00.000Z'] }
      : schedule())
    const api: Api = { post, patch: jest.fn(async () => schedule()) }
    const app = mountDialog({ open: false, schedule: schedule() }, api, toastRecorder())
    jest.advanceTimersByTime(400)
    await drainPromises()
    expect(post).not.toHaveBeenCalled()

    app.setProps({ open: true })
    await drainPromises()
    jest.advanceTimersByTime(400)
    await drainPromises()
    expect(post).toHaveBeenCalledTimes(1)
    expect(post).toHaveBeenCalledWith('/projects/koda/fleet/schedules/preview', { cron: '0 9 * * 1-5', timezone: 'Asia/Singapore' })
    app.unmount()
    jest.useRealTimers()
  })

  test('AC-5: lists three fires returned by the preview API', async () => {
    jest.useFakeTimers()
    const post = jest.fn(async (path: string) => path.endsWith('/preview')
      ? { cron: '0 9 * * *', timezone: 'UTC', nextFires: ['2026-12-03T09:00:00.000Z', '2026-12-04T09:00:00.000Z', '2026-12-05T09:00:00.000Z'] }
      : schedule())
    const api: Api = { post, patch: jest.fn(async () => schedule()) }
    const app = mountDialog({ open: true, schedule: schedule() }, api, toastRecorder())
    await changeField(app, 'fleet-schedule-cron', '0 9 * * *')
    await changeField(app, 'fleet-schedule-timezone', 'UTC')
    jest.advanceTimersByTime(400)
    await drainPromises()
    expect(app.text()).toContain('Dec 3, 2026')
    expect(app.text()).toContain('Dec 4, 2026')
    expect(app.text()).toContain('Dec 5, 2026')
    app.unmount()
    jest.useRealTimers()
  })

  test('AC-6: debounces multiple cron edits into one preview request', async () => {
    jest.useFakeTimers()
    const post = jest.fn(async () => ({ cron: '', timezone: 'UTC', nextFires: [] }))
    const api: Api = { post, patch: jest.fn(async () => schedule()) }
    const app = mountDialog({ open: true, schedule: schedule({ timezone: 'UTC' }) }, api, toastRecorder())
    await changeField(app, 'fleet-schedule-cron', '0 8 * * *')
    jest.advanceTimersByTime(200)
    await changeField(app, 'fleet-schedule-cron', '0 9 * * *')
    jest.advanceTimersByTime(399)
    expect(post).not.toHaveBeenCalled()
    jest.advanceTimersByTime(1)
    await drainPromises()
    expect(post).toHaveBeenCalledTimes(1)
    expect(post).toHaveBeenCalledWith('/projects/koda/fleet/schedules/preview', { cron: '0 9 * * *', timezone: 'UTC' })
    app.unmount()
    jest.useRealTimers()
  })

  test('AC-7: shows a 400 API message under the cron field and leaves Save enabled', async () => {
    jest.useFakeTimers()
    const post = jest.fn(async () => { throw new ApiError(400, 'Invalid cron expression') })
    const app = mountDialog({ open: true, schedule: schedule() }, { post, patch: jest.fn() }, toastRecorder())
    await changeField(app, 'fleet-schedule-cron', 'bad cron')
    jest.advanceTimersByTime(400)
    await drainPromises()
    expect(app.text()).toContain('Invalid cron expression')
    expect(app.one('[data-testid="fleet-schedule-submit"]')?.props.disabled).not.toBe(true)
    app.unmount()
    jest.useRealTimers()
  })

  test('AC-8: Save stays enabled while preview is pending and after it fails', async () => {
    jest.useFakeTimers()
    let rejectPreview: ((error: Error) => void) | undefined
    const post = jest.fn(() => new Promise<never>((_resolve, reject) => { rejectPreview = reject }))
    const app = mountDialog({ open: true, schedule: schedule() }, { post, patch: jest.fn() }, toastRecorder())
    await changeField(app, 'fleet-schedule-cron', '0 8 * * *')
    jest.advanceTimersByTime(400)
    expect(post).toHaveBeenCalledTimes(1)
    expect(app.one('[data-testid="fleet-schedule-submit"]')?.props.disabled).not.toBe(true)
    rejectPreview?.(new Error('Preview failed'))
    await drainPromises()
    expect(app.one('[data-testid="fleet-schedule-submit"]')?.props.disabled).not.toBe(true)
    app.unmount()
    jest.useRealTimers()
  })

  test('AC-10: shows network failure inline and leaves Save enabled', async () => {
    jest.useFakeTimers()
    const post = jest.fn(async () => { throw new Error('Network unavailable') })
    const app = mountDialog({ open: true, schedule: schedule() }, { post, patch: jest.fn() }, toastRecorder())
    await changeField(app, 'fleet-schedule-cron', '0 8 * * *')
    jest.advanceTimersByTime(400)
    await drainPromises()
    expect(app.text()).toContain('Network unavailable')
    expect(app.one('[data-testid="fleet-schedule-submit"]')?.props.disabled).not.toBe(true)
    app.unmount()
    jest.useRealTimers()
  })
})

describe('FleetScheduleEditDialog cron presets and timezone select (R3-22)', () => {
  test('a preset button fills the cron field, and the edit patches that cron', async () => {
    const { api, toasts, flush } = harness()
    const app = mountDialog({ open: true, schedule: schedule({ cron: '0 3 1 1 *' }) }, api, toasts)
    await flush()
    const daily = app.one('[data-testid="fleet-schedule-cron-preset-daily"]')
    ;(daily?.props.onClick as () => void)()
    await flush()
    await submit(app)
    await flush()
    expect(api.patch).toHaveBeenCalledWith('/projects/koda/fleet/schedules/s1', expect.objectContaining({ cron: '0 9 * * *' }))
    app.unmount()
  })

  test('a preset expression shows its plain description; a custom one shows the custom line', async () => {
    const { api, toasts, flush } = harness()
    const app = mountDialog({ open: true, schedule: schedule({ cron: '0 9 * * 1-5' }) }, api, toasts)
    await flush()
    expect(app.one('[data-testid="fleet-schedule-cron-description"]')?.props.text ?? app.text()).toContain('Monday to Friday at 09:00')
    app.unmount()

    const custom = mountDialog({ open: true, schedule: schedule({ cron: '0 9 * * 2' }) }, harness().api, toasts)
    await flush()
    expect(custom.text()).toContain('Custom expression')
    custom.unmount()
  })

  test('the timezone is a select that offers the stored zone, and Other reveals the free-text zone', async () => {
    const { api, toasts, flush } = harness()
    const app = mountDialog({ open: true, schedule: schedule({ timezone: 'Asia/Singapore' }) }, api, toasts)
    await flush()
    const select = app.find('[data-stub="fleet-select"]').find(n => n.props.testid === 'fleet-schedule-timezone')
    const values = ((select?.props.options ?? []) as Array<{ value: string }>).map(o => o.value)
    expect(values).toEqual(expect.arrayContaining(['Asia/Singapore', 'UTC', '__other__']))
    expect(app.one('[data-testid="fleet-schedule-timezone-custom"]')).toBeUndefined()
    ;(select?.props['onUpdate:modelValue'] as (v: string) => void)('__other__')
    await flush()
    expect(app.one('[data-testid="fleet-schedule-timezone-custom"]')).toBeDefined()
    app.unmount()
  })
})

test('a pending schedule update links to the approval and never reports a saved schedule', async () => {
  const { api, toasts, flush } = harness()
  api.patch = jest.fn(async () => ({ id: 'req-1', status: 'pending', permissionKey: 'fleet.schedule.update' }))
  const navigate = jest.fn()
  const app = mountDialog({ open: true, schedule: schedule() }, api, toasts, navigate)
  await flush()
  await submit(app)
  await flush()
  expect(navigate).toHaveBeenCalledWith('/koda/approvals?id=req-1')
  expect(app.emitted('saved')).toEqual([])
  expect(toasts.successes).toEqual(['Schedule pending approval (req-1)'])
  app.unmount()
})
