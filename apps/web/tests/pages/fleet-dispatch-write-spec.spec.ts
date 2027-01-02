/**
 * US-007 — the dispatch page's spec field offers "Write a spec from {ref}" when the form is a PLAN
 * for a chosen ticket with no spec picked yet and the viewer may create a thread.
 */
import { beforeAll, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { useField } from 'vee-validate'
import * as apiModule from '../../composables/useApi'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'

const dispatchPage = webFile('pages', '[project]', 'fleet', 'dispatch.vue')

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) { await new Promise(resolve => setImmediate(resolve)); await Vue.nextTick() }
}

function mountDispatch(opts: { keys?: string[]; query?: Record<string, unknown>; threads?: () => unknown } = {}) {
  const get = jest.fn(async (path: string) => {
    if (path !== '/projects/koda/threads') throw new Error(`unexpected ${path}`)
    return opts.threads?.()
  })
  const fields: Record<string, { value: { value: unknown } }> = {}
  const FormField = {
    props: ['name'],
    setup(props: { name: string }, { slots }: { slots: { default?: (arg: unknown) => unknown } }) {
      const field = useField(() => props.name)
      fields[props.name] = field
      const componentField = Vue.computed(() => ({
        modelValue: field.value.value,
        'onUpdate:modelValue': field.handleChange,
        onBlur: field.handleBlur,
      }))
      return () => Vue.h('x-field', slots.default?.({ componentField: componentField.value }) as never)
    },
  }
  const app = mountSfc(dispatchPage, {
    components: {
      FormField,
      FormItem: { setup: (_p: unknown, { slots }: { slots: { default?: () => unknown } }) => () => Vue.h('div', slots.default?.() as never) },
      FormControl: { setup: (_p: unknown, { slots }: { slots: { default?: () => unknown } }) => () => Vue.h('div', slots.default?.() as never) },
      FormLabel: 'label', FormMessage: 'span', Input: 'input', Button: 'button', Label: 'label',
      PageHeader: 'header', ErrorState: 'div', LoadingState: 'x-loading-state', FleetPlacementResult: 'div', FleetBudgetBanner: 'div', NuxtLink: 'a',
    },
    fleetComponents: ['FleetNativeSelect'],
    alias: {
      '~/composables/useApi': { ...apiModule, useApi: () => ({ $api: { get } }) },
      '~/components/fleet/FleetTokenListInput.vue': { render: () => Vue.h('x-token-input') },
      '~/components/fleet/TicketPicker.vue': { props: ['testId'], render(this: { testId: string }) { return Vue.h('x-ticket-picker', { 'data-testid': this.testId }) } },
      '~/components/fleet/DispatchSpecPicker.vue': { render: () => null },
      '~/composables/useDispatchSpecs': { useDispatchSpecs: () => ({ files: Vue.ref([]), status: Vue.ref('idle'), truncated: Vue.ref(false), load: async () => undefined, reset: () => undefined }) },
      '~/composables/useProjectDispatchDefaults': { useProjectDispatchDefaults: () => ({ recommendedProfiles: Vue.ref([]), load: async () => undefined }) },
    },
    globals: {
      ref: Vue.ref, computed: Vue.computed, onMounted: Vue.onMounted,
      useRoute: () => ({ params: { project: 'koda' }, query: opts.query ?? {} }),
      useI18n: () => enI18n(), useAppToast: () => ({ error: () => undefined }),
      useFleetDispatchOptions: () => ({
        repos: Vue.ref([{ id: 'repo-1', owner: 'acme', name: 'app', defaultBranch: 'main' }]),
        runners: Vue.ref([]), moreRepos: Vue.ref(false), moreRunners: Vue.ref(false),
        profileOptions: Vue.ref([]), profileDescriptions: Vue.ref({}), labelOptions: Vue.ref([]), runnerName: () => '', load: async () => undefined,
      }),
      useProjectPermissions: () => projectPermissionsStub(opts.keys ?? ['fleet.job.dispatch']),
      useFleetJobs: () => ({ dispatch: async () => null, findActiveJob: async () => { jest.fn(); return null } }),
    },
  })
  return { app, fields, get }
}

/**
 * The first mount of the real page compiles it and every module it imports, which costs about 300 ms
 * alone but over the 5 s default test budget on the gate's loaded machine. The warm-up pays that
 * cost in a hook with its own budget, so no test's budget carries it.
 */
beforeAll(async () => {
  const warm = mountDispatch({ keys: ['fleet.job.dispatch', 'thread.create'], query: { command: 'PLAN', tickets: 'WEB-3' } })
  await settle()
  warm.app.unmount()
}, 60_000)

describe('dispatch page: Write a spec from the ticket (US-007)', () => {
  test('AC-9: a PLAN for WEB-3 with thread.create links to the ticket-prefilled new-thread page', async () => {
    const { app } = mountDispatch({ keys: ['fleet.job.dispatch', 'thread.create'], query: { command: 'PLAN', tickets: 'WEB-3' } })
    await settle()
    const link = app.one('[data-testid="dispatch-write-spec"]')
    expect(link).toBeDefined()
    expect(link?.props.to).toEqual({ path: '/koda/threads/new', query: { ticket: 'WEB-3' } })
    expect(link ? app.textOf(link) : '').toBe('Write a spec from WEB-3')
    app.unmount()
  })

  test('with chat threads switched off there is no link, and with them on there is', async () => {
    const keys = ['fleet.job.dispatch', 'thread.create', 'thread.read']
    const query = { command: 'PLAN', tickets: 'WEB-3' }
    for (const [threads, shown] of [
      [() => ({ items: [], threadsEnabled: true }), true],
      [() => ({ items: [], threadsEnabled: false }), false],
      [() => { throw new Error('offline') }, false],
    ] as const) {
      const { app, get } = mountDispatch({ keys, query, threads })
      await settle()
      expect(get).toHaveBeenCalledTimes(1)
      expect(app.one('[data-testid="dispatch-write-spec"]') !== undefined).toBe(shown)
      app.unmount()
    }
  })

  test('AC-10: without thread.create there is no Write a spec link', async () => {
    // The same page and query with the key does render the link, so the difference is the key alone.
    const allowed = mountDispatch({ keys: ['fleet.job.dispatch', 'thread.create'], query: { command: 'PLAN', tickets: 'WEB-3' } })
    await settle()
    expect(allowed.app.one('[data-testid="dispatch-write-spec"]')).toBeDefined()
    allowed.app.unmount()

    const { app } = mountDispatch({ keys: ['fleet.job.dispatch'], query: { command: 'PLAN', tickets: 'WEB-3' } })
    await settle()
    expect(app.one('[data-testid="dispatch-write-spec"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-11: once a spec is chosen there is no Write a spec link', async () => {
    const { app, fields } = mountDispatch({ keys: ['fleet.job.dispatch', 'thread.create'], query: { command: 'PLAN', tickets: 'WEB-3' } })
    await settle()
    expect(app.one('[data-testid="dispatch-write-spec"]')).toBeDefined()
    const planFrom = fields.planFrom
    if (!planFrom) throw new Error('Missing planFrom field')
    planFrom.value.value = '.nax/features/web-3/spec.md'
    await settle()
    expect(app.one('[data-testid="dispatch-write-spec"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-12: with the command RUN there is no Write a spec link', async () => {
    // The same ticket and keys on a PLAN render the link; the command alone takes it away.
    const plan = mountDispatch({ keys: ['fleet.job.dispatch', 'thread.create'], query: { command: 'PLAN', tickets: 'WEB-3' } })
    await settle()
    expect(plan.app.one('[data-testid="dispatch-write-spec"]')).toBeDefined()
    plan.app.unmount()

    const { app } = mountDispatch({ keys: ['fleet.job.dispatch', 'thread.create'], query: { command: 'RUN', tickets: 'WEB-3' } })
    await settle()
    expect(app.one('[data-testid="dispatch-write-spec"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-13: a PLAN with no ticket has no Write a spec link', async () => {
    // The same command and keys with a chosen ticket render the link; the ticket alone adds it.
    const withTicket = mountDispatch({ keys: ['fleet.job.dispatch', 'thread.create'], query: { command: 'PLAN', tickets: 'WEB-3' } })
    await settle()
    expect(withTicket.app.one('[data-testid="dispatch-write-spec"]')).toBeDefined()
    withTicket.app.unmount()

    const { app } = mountDispatch({ keys: ['fleet.job.dispatch', 'thread.create'], query: { command: 'PLAN' } })
    await settle()
    expect(app.one('[data-testid="dispatch-write-spec"]')).toBeUndefined()
    app.unmount()
  })
})
