import { describe, expect, test } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, toastRecorder } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'
import { ApiError } from '../../composables/useApi'

const dispatchPage = webFile('pages', '[project]', 'fleet', 'dispatch.vue')

function mountDispatch(query: Record<string, unknown> = {}, permissionKeys: string[] = ['fleet.job.dispatch'], permissionPending = false, jobs = { dispatch: async () => null as unknown, findActiveJob: async () => null as unknown }) {
  const fields: Record<string, { value: { value: unknown }; handleChange: (value: unknown) => void }> = {}
  let formValues: Record<string, unknown> = {}
  const useFieldStub = (name: string) => {
    const value = Vue.toRef(formValues, name)
    const handleChange = (next: unknown) => { value.value = next }
    return { value, handleChange, handleBlur: () => undefined }
  }
  const useFormStub = (options: { initialValues: Record<string, unknown> }) => {
    formValues = Vue.reactive({ ...options.initialValues })
    const errors = Vue.reactive<Record<string, string>>({})
    return {
      values: formValues,
      errors,
      isSubmitting: Vue.ref(false),
      handleSubmit: (callback: (values: Record<string, unknown>) => unknown) => (event: { preventDefault?: () => void }) => {
        event.preventDefault?.()
        return callback({ ...formValues })
      },
      setFieldValue: (name: string, value: unknown) => { formValues[name] = value },
      setFieldError: (name: string, error: string) => { errors[name] = error },
    }
  }
  const FormField = {
    props: ['name'],
    setup(props: { name: string }, { slots }: { slots: { default?: (arg: unknown) => unknown } }) {
      const field = useFieldStub(props.name)
      fields[props.name] = field
      const componentField = Vue.computed(() => ({
        modelValue: field.value.value,
        'onUpdate:modelValue': field.handleChange,
        onBlur: field.handleBlur,
      }))
      return () => Vue.h('x-field', slots.default?.({ componentField: componentField.value }) as never)
    },
  }
  const TokenInput = {
    props: ['modelValue', 'testId'],
    render(this: { testId: string }) {
      return Vue.h('x-token-input', { 'data-testid': this.testId, modelValue: (this as unknown as { $props: { modelValue: unknown } }).$props.modelValue })
    },
  }
  const toast = toastRecorder()
  const app = mountSfc(dispatchPage, {
    components: {
      FormField,
      FormItem: { setup: (_p: unknown, { slots }: { slots: { default?: () => unknown } }) => () => Vue.h('div', slots.default?.() as never) },
      FormControl: { setup: (_p: unknown, { slots }: { slots: { default?: () => unknown } }) => () => Vue.h('div', slots.default?.() as never) },
      FormLabel: 'label', FormMessage: 'span', Input: 'input', Button: 'button', Label: 'label',
      PageHeader: 'header', ErrorState: 'div', LoadingState: 'x-loading-state', FleetPlacementResult: 'div', FleetBudgetBanner: 'div', NuxtLink: 'a',
      RadioGroup: { setup: (_props: unknown, { slots }: { slots: { default?: () => unknown } }) => () => Vue.h('div', slots.default?.() as never) },
      RadioGroupItem: 'input',
    },
    fleetComponents: ['FleetNativeSelect'],
    alias: {
      'vee-validate': { useForm: useFormStub },
      '~/composables/useApi': { ApiError, extractApiError: (error: unknown) => error instanceof Error ? error.message : 'API error' },
      '~/components/fleet/FleetTokenListInput.vue': TokenInput,
      '~/components/fleet/TicketPicker.vue': {
        props: ['testId'],
        render(this: { testId: string }) { return Vue.h('x-ticket-picker', { 'data-testid': this.testId }) },
      },
      '~/components/fleet/DispatchSpecPicker.vue': { props: ['testId'], render(this: { testId: string }) { return Vue.h('x-spec-picker', { 'data-testid': this.testId }) } },
      '~/composables/useThreadsEnabled': { useThreadsEnabled: () => ({ enabled: Vue.ref(null), ask: async () => undefined }) },
      '~/composables/useDispatchSpecs': { useDispatchSpecs: () => ({ files: Vue.ref([]), status: Vue.ref('idle'), truncated: Vue.ref(false), load: async () => undefined, reset: () => undefined }) },
      '~/composables/useProjectDispatchDefaults': { useProjectDispatchDefaults: () => ({ recommendedProfiles: Vue.ref([]), load: async () => undefined }) },
    },
    globals: {
      ref: Vue.ref, computed: Vue.computed, onMounted: Vue.onMounted,
      useRoute: () => ({ params: { project: 'koda' }, query }),
      useI18n: () => enI18n(), useAppToast: () => toast,
      useFleetDispatchOptions: () => ({
        repos: Vue.ref([{ id: 'repo-1', owner: 'acme', name: 'app', defaultBranch: 'main' }]),
        runners: Vue.ref([]), moreRepos: Vue.ref(false), moreRunners: Vue.ref(false),
        profileOptions: Vue.ref([]), profileDescriptions: Vue.ref({}), labelOptions: Vue.ref([]), runnerName: () => '', load: async () => undefined,
      }),
      useProjectPermissions: () => projectPermissionsStub(permissionKeys, { pending: permissionPending }),
      useFleetJobs: () => jobs,
    },
  })
  return { app, fields, toast }
}

async function submitForm(app: ReturnType<typeof mountSfc>): Promise<void> {
  const submit = app.one('form')?.props.onSubmit as (event: { preventDefault: () => void }) => unknown
  if (!submit) throw new Error('Dispatch form submit handler missing')
  await submit({ preventDefault: () => undefined })
  await Vue.nextTick()
}

describe('fleet dispatch PR commands', () => {
  test('AC-1/2: pending acknowledged dispatch disables the form and rejects an unchanged resubmission', async () => {
    let dispatchCalls = 0
    const { app, fields } = mountDispatch({}, ['fleet.job.dispatch'], false, {
      dispatch: async () => {
        dispatchCalls++
        if (dispatchCalls === 1) throw new ApiError(409, 'conflict')
        return { id: 'approval-1', permissionKey: 'fleet.job.dispatch', status: 'pending' }
      },
      findActiveJob: async () => null,
    })
    await Vue.nextTick()
    await Vue.nextTick()
    fields.feature.handleChange('feature-one')
    fields.ticketRefs.handleChange(['KODA-12'])
    const submit = app.one('form')?.props.onSubmit as (event: { preventDefault: () => void }) => unknown
    await submit({ preventDefault: () => undefined })
    await Vue.nextTick()
    const confirm = app.one('[data-testid="dispatch-pr-conflict-confirm"]')
    expect(confirm).toBeDefined()
    await (confirm?.props.onClick as () => Promise<void>)()
    await Vue.nextTick()
    expect(dispatchCalls).toBe(2)
    expect(app.one('[data-testid="dispatch-submit"]')?.props.disabled).toBe(true)
    await submit({ preventDefault: () => undefined })
    expect(dispatchCalls).toBe(2)
    fields.feature.handleChange('feature-two')
    await Vue.nextTick()
    expect(app.one('[data-testid="dispatch-submit"]')?.props.disabled).toBe(false)
    app.unmount()
  })

  test('AC-4/5/6/11: rejected lookup is unverified, Retry repeats lookup only, links an active job and edits clear state', async () => {
    let dispatchCalls = 0
    let lookupCalls = 0
    const { app, fields } = mountDispatch({}, ['fleet.job.dispatch'], false, {
      dispatch: async () => { dispatchCalls++; throw new ApiError(409, 'conflict') },
      findActiveJob: async () => {
        lookupCalls++
        if (lookupCalls === 1) throw new Error('lookup failed')
        return { id: 'job-active' }
      },
    })
    await Vue.nextTick(); await Vue.nextTick()
    fields.feature.handleChange('feature-one')
    await submitForm(app)
    const unverified = app.one('[data-testid="dispatch-conflict-unverified"]')
    expect(unverified).toBeDefined()
    expect(unverified ? app.textOf(unverified) : '').toContain('The cause of this conflict could not be verified.')
    expect(app.one('[data-testid="dispatch-pr-conflict"]')).toBeUndefined()
    const retry = app.one('[data-testid="dispatch-conflict-retry"]')
    if (!retry) throw new Error('Unverified lookup Retry missing')
    await (retry.props.onClick as () => Promise<void>)()
    await Vue.nextTick()
    expect(lookupCalls).toBe(2)
    expect(dispatchCalls).toBe(1)
    expect(app.one('[data-testid="dispatch-conflict-link"]')?.props.to).toBe('/koda/fleet/jobs/job-active')
    app.unmount()

    const failed = mountDispatch({}, ['fleet.job.dispatch'], false, {
      dispatch: async () => { throw new ApiError(409, 'conflict') },
      findActiveJob: async () => { throw new Error('lookup failed') },
    })
    await Vue.nextTick(); await Vue.nextTick()
    failed.fields.feature.handleChange('feature-one')
    await submitForm(failed.app)
    expect(failed.app.one('[data-testid="dispatch-conflict-unverified"]')).toBeDefined()
    failed.fields.feature.handleChange('feature-two')
    await Vue.nextTick()
    expect(failed.app.one('[data-testid="dispatch-conflict-unverified"]')).toBeUndefined()
    failed.app.unmount()

    let resolveLookup!: (job: { id: string } | null) => void
    let lookupArgs: unknown[] = []
    const deferred = mountDispatch({}, ['fleet.job.dispatch'], false, {
      dispatch: async () => { throw new ApiError(409, 'conflict') },
      findActiveJob: async (repoId: string, feature: string) => {
        lookupArgs = [repoId, feature]
        return await new Promise<{ id: string } | null>((resolve) => { resolveLookup = resolve })
      },
    })
    await Vue.nextTick(); await Vue.nextTick()
    deferred.fields.feature.handleChange('submitted-feature')
    const lookupPending = submitForm(deferred.app)
    // The submit validates its snapshot first (US-011), so wait for the lookup to begin rather
    // than for a fixed number of ticks.
    while (lookupArgs.length === 0) await new Promise((resolve) => { setImmediate(resolve) })
    deferred.fields.feature.handleChange('edited-feature')
    resolveLookup(null)
    await lookupPending
    expect(lookupArgs).toEqual(['repo-1', 'submitted-feature'])
    expect(deferred.app.one('[data-testid="dispatch-pr-conflict"]')).toBeUndefined()
    deferred.app.unmount()
  })

  test('AC-7: verified no-active-job lookup for a RUN with ticket refs opens PR confirmation', async () => {
    const { app, fields } = mountDispatch({}, ['fleet.job.dispatch'], false, {
      dispatch: async () => { throw new ApiError(409, 'conflict') },
      findActiveJob: async () => null,
    })
    await Vue.nextTick(); await Vue.nextTick()
    fields.feature.handleChange('feature-one')
    fields.ticketRefs.handleChange(['KODA-12'])
    await submitForm(app)
    expect(app.one('[data-testid="dispatch-pr-conflict"]')).toBeDefined()
    app.unmount()
  })

  test('AC-8/9: submitted Plan and queued result stay labelled with their original command', async () => {
    const pending = mountDispatch({}, ['fleet.job.dispatch'], false, {
      dispatch: async () => ({ id: 'approval-plan', permissionKey: 'fleet.job.dispatch', status: 'pending' }),
      findActiveJob: async () => null,
    })
    await Vue.nextTick(); await Vue.nextTick()
    pending.fields.repoId.handleChange('repo-1')
    pending.fields.command.handleChange('PLAN')
    await Vue.nextTick()
    pending.fields.feature.handleChange('feature-plan')
    pending.fields.planFrom.handleChange('.nax/features/feature-plan/spec.md')
    await submitForm(pending.app)
    pending.fields.command.handleChange('REVIEW')
    await Vue.nextTick()
    const lastSubmitted = pending.app.one('[data-testid="dispatch-last-submitted"]')
    if (!lastSubmitted) throw new Error('Submitted result block missing')
    expect(pending.app.textOf(lastSubmitted)).toContain('Last submitted: Plan')
    expect(pending.app.find('a', lastSubmitted).length).toBeGreaterThan(0)
    pending.app.unmount()

    const queued = mountDispatch({}, ['fleet.job.dispatch'], false, {
      dispatch: async () => ({ job: { id: 'job-queued' }, placement: { assigned: false, runnerId: null, misfits: [] } }),
      findActiveJob: async () => null,
    })
    await Vue.nextTick(); await Vue.nextTick()
    queued.fields.feature.handleChange('feature-run')
    await submitForm(queued.app)
    queued.fields.command.handleChange('REVIEW')
    await Vue.nextTick()
    expect(queued.app.text()).toContain('Last submitted: Implement')
    expect(queued.app.one('[data-testid="placement-result"]')).toBeDefined()
    expect(queued.app.one('[data-testid="placement-open-job"]')?.props.to).toBe('/koda/fleet/jobs/job-queued')
    queued.app.unmount()
  })

  test('AC-10/12: non-409 errors hold nothing, retry dispatches, and toast the extracted message', async () => {
    let calls = 0
    const { app, fields, toast } = mountDispatch({}, ['fleet.job.dispatch'], false, {
      dispatch: async () => { calls++; throw new ApiError(400, 'bad request') },
      findActiveJob: async () => null,
    })
    await Vue.nextTick(); await Vue.nextTick()
    fields.feature.handleChange('feature-one')
    await submitForm(app)
    await submitForm(app)
    expect(calls).toBe(2)
    expect(toast.errors).toContain('bad request')
    app.unmount()
  })

  test('pending permissions show loading without a denial; settled permissions gate by key', async () => {
    const pending = mountDispatch({}, [], true)
    await Vue.nextTick()
    expect(pending.app.one('x-loading-state')).toBeDefined()
    expect(pending.app.one('[data-testid="dispatch-no-permission"]')).toBeUndefined()
    pending.app.unmount()

    const denied = mountDispatch({}, [])
    await Vue.nextTick()
    expect(denied.app.one('[data-testid="dispatch-no-permission"]')).toBeDefined()
    denied.app.unmount()

    const allowed = mountDispatch()
    await Vue.nextTick()
    expect(allowed.app.one('[data-testid="dispatch-no-permission"]')).toBeUndefined()
    allowed.app.unmount()
  })
  test.each(['RUN', 'PLAN', 'REVIEW', 'FIX'])('%s fields have label associations', async (command) => {
    const { app, fields } = mountDispatch()
    await Vue.nextTick()
    fields.command.value.value = command
    await Vue.nextTick()
    for (const name of ['repo', 'command', 'max-cost', ...(command === 'RUN' || command === 'PLAN' ? ['ref', 'feature'] : ['pr-number']), ...(command === 'PLAN' ? ['plan-from'] : []), ...(command === 'RUN' ? ['bash-mode'] : [])]) {
      const control = app.one(`[data-testid="dispatch-${name}"]`)
      expect(control).toBeDefined()
      expect(control?.props.id).toBeTruthy()
      expect(app.one(`[for="${control?.props.id}"]`)).toBeDefined()
    }
    app.unmount()
  })

  test('placement uses one native radio per choice and switches placement fields', async () => {
    const { app } = mountDispatch()
    await Vue.nextTick()
    const labels = app.one('[data-testid="placement-labels"]')
    if (!labels) throw new Error('Missing labels placement')
    expect(labels.tag).toBe('input')
    expect(labels.props.type).toBe('radio')
    expect(labels.props.name).toBe('dispatch-placement')
    ;(labels.props.onChange as () => void)()
    await Vue.nextTick()
    expect(app.one('[data-testid="dispatch-labels"]')).toBeDefined()
    const pin = app.one('[data-testid="placement-pin"]')
    if (!pin) throw new Error('Missing pin placement')
    ;(pin.props.onChange as () => void)()
    await Vue.nextTick()
    expect(app.one('[data-testid="dispatch-pin"]')).toBeDefined()
    expect(app.one('[data-testid="dispatch-labels"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-1: command select offers RUN, PLAN, REVIEW and FIX', async () => {
    const { app } = mountDispatch()
    await Vue.nextTick()
    const command = app.one('[data-testid="dispatch-command"]')
    expect(command).toBeDefined()
    expect(app.find('option', command).map(option => option.props.value).filter(value => typeof value === 'string')).toEqual(['RUN', 'PLAN', 'REVIEW', 'FIX'])
    app.unmount()
  })

  test('AC-2: FIX renders the PR number input', async () => {
    const { app, fields } = mountDispatch()
    await Vue.nextTick()
    fields.command.value.value = 'FIX'
    await Vue.nextTick()
    expect(app.one('[data-testid="dispatch-pr-number"]')).toBeDefined()
    app.unmount()
  })

  test.each(['dispatch-feature', 'dispatch-ref', 'dispatch-plan-from', 'dispatch-tickets'])('AC-3: FIX hides %s', async (testId) => {
    const { app, fields } = mountDispatch()
    await Vue.nextTick()
    fields.command.value.value = 'FIX'
    await Vue.nextTick()
    expect(app.one(`[data-testid="${testId}"]`)).toBeUndefined()
    app.unmount()
  })

  test('AC-4: RUN renders feature', async () => {
    const { app } = mountDispatch()
    await Vue.nextTick()
    expect(app.one('[data-testid="dispatch-feature"]')).toBeDefined()
    app.unmount()
  })

  test('AC-5: RUN renders tickets', async () => {
    const { app } = mountDispatch()
    await Vue.nextTick()
    expect(app.one('[data-testid="dispatch-tickets"]')).toBeDefined()
    app.unmount()
  })

  test('AC-6: RUN does not render PR number', async () => {
    const { app } = mountDispatch()
    await Vue.nextTick()
    expect(app.one('[data-testid="dispatch-pr-number"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-7/8/9: review query prefills PR and profiles and shows review notice', async () => {
    const { app } = mountDispatch({ command: 'FIX', repoId: 'repo-1', prNumber: '23', profiles: 'native-codex' })
    await Vue.nextTick()
    await Vue.nextTick()
    expect(app.one('[data-testid="dispatch-pr-number"]')?.props.modelValue).toBe('23')
    expect(app.one('[data-testid="dispatch-profiles"]')?.props.modelValue).toEqual(['native-codex'])
    const notice = app.one('[data-testid="dispatch-prefilled"]')
    if (!notice) throw new Error('review prefill notice did not render')
    expect(app.textOf(notice)).toBe(enI18n().t('fleet.dispatch.prefilledReview'))
    app.unmount()
  })
})
