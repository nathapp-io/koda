import { beforeAll, describe, expect, test } from '@jest/globals'
import * as Vue from 'vue'
import { useField } from 'vee-validate'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'

const page = webFile('pages', '[project]', 'fleet', 'dispatch.vue')
const defaultsSpecifier = '~/composables/useProjectDispatchDefaults'

function mountProfiles(options: { pending?: Promise<void>; recommended?: string[]; query?: Record<string, unknown>; descriptions?: Record<string, string> } = {}) {
  const fields: Record<string, ReturnType<typeof useField>> = {}
  let defaultsLoadCalls = 0
  const tokenInput = {
    props: ['modelValue', 'suggestions', 'placeholder', 'testId', 'groupByPrefix', 'descriptions', 'collapsible'],
    setup(props: Record<string, unknown>) {
      return () => Vue.h('x-profile-input', {
        'data-testid': props.testId,
        'data-model': JSON.stringify(props.modelValue),
        'data-descriptions': JSON.stringify(props.descriptions),
        'data-collapsible': String(props.collapsible !== undefined && props.collapsible !== false),
      })
    },
  }
  const app = mountSfc(page, {
    components: {
      FormField: {
        props: ['name'],
        setup(props: { name: string }, { slots }: { slots: { default?: (arg: unknown) => unknown } }) {
          const field = useField(() => props.name)
          fields[props.name] = field
          const componentField = Vue.computed(() => ({ modelValue: field.value.value, 'onUpdate:modelValue': field.handleChange, onBlur: field.handleBlur }))
          return () => Vue.h('x-field', slots.default?.({ componentField: componentField.value }) as never)
        },
      },
      FormItem: { setup: (_p: unknown, { slots }: { slots: { default?: () => unknown } }) => () => Vue.h('div', slots.default?.() as never) },
      FormControl: { setup: (_p: unknown, { slots }: { slots: { default?: () => unknown } }) => () => Vue.h('div', slots.default?.() as never) },
      FormLabel: 'label', FormMessage: 'span', Input: 'input', Button: 'button', PageHeader: 'header', ErrorState: 'div', LoadingState: 'div', FleetPlacementResult: 'div', FleetBudgetBanner: 'div', NuxtLink: 'a',
    },
    fleetComponents: ['FleetNativeSelect'],
    alias: {
      '~/components/fleet/FleetTokenListInput.vue': tokenInput,
      '~/components/fleet/TicketPicker.vue': { props: ['testId'], render(this: { testId: string }) { return Vue.h('x-ticket-picker', { 'data-testid': this.testId }) } },
      '~/components/fleet/DispatchSpecPicker.vue': { render: () => null },
      '~/composables/useThreadsEnabled': { useThreadsEnabled: () => ({ enabled: Vue.ref(null), ask: async () => undefined }) },
      '~/composables/useDispatchSpecs': { useDispatchSpecs: () => ({ files: Vue.ref([]), status: Vue.ref('idle'), truncated: Vue.ref(false), load: async () => undefined, reset: () => undefined }) },
      [defaultsSpecifier]: { useProjectDispatchDefaults: () => ({ recommendedProfiles: Vue.ref(options.recommended ?? []), load: async () => { defaultsLoadCalls += 1; if (options.pending) await options.pending } }) },
    },
    globals: {
      useRoute: () => ({ params: { project: 'web' }, query: options.query ?? {} }),
      useI18n: () => enI18n(), useAppToast: () => ({ error: () => undefined }),
      useFleetDispatchOptions: () => ({
        repos: Vue.ref([{ id: 'repo-1', owner: 'acme', name: 'app', defaultBranch: 'main' }]), runners: Vue.ref([]), moreRepos: Vue.ref(false), moreRunners: Vue.ref(false),
        profileOptions: Vue.ref([]), profileDescriptions: Vue.ref(options.descriptions ?? {}), labelOptions: Vue.ref([]), runnerName: () => '', load: async () => undefined,
      }),
      useProjectPermissions: () => projectPermissionsStub(['fleet.job.dispatch']),
      useFleetJobs: () => ({ dispatch: async () => null, findActiveJob: async () => null }),
    },
  })
  return { app, fields, defaultsLoadCalls: () => defaultsLoadCalls }
}

beforeAll(() => {
  const warm = mountProfiles()
  warm.app.unmount()
}, 60000)

describe('dispatch profile chain', () => {
  test('AC-3: initializes an empty profile field from project recommendations', async () => {
    const { app, fields } = mountProfiles({ recommended: ['native', 'codex'] })
    await Vue.nextTick(); await Vue.nextTick()
    expect(fields.profiles.value.value).toEqual(['native', 'codex'])
    app.unmount()
  })

  test('AC-4: query profiles take precedence over project recommendations', async () => {
    const { app, fields, defaultsLoadCalls } = mountProfiles({ recommended: ['native'], query: { profiles: 'codex' } })
    await Vue.nextTick(); await Vue.nextTick()
    expect(defaultsLoadCalls()).toBe(1)
    expect(fields.profiles.value.value).toEqual(['codex'])
    app.unmount()
  })

  test('AC-5: keeps profiles empty when there are no recommendations', async () => {
    const { app, fields, defaultsLoadCalls } = mountProfiles()
    await Vue.nextTick(); await Vue.nextTick()
    expect(defaultsLoadCalls()).toBe(1)
    expect(fields.profiles.value.value).toEqual([])
    app.unmount()
  })

  test('AC-6: renders the recommendation note for an exact non-empty ordered match', async () => {
    const { app, fields } = mountProfiles({ recommended: ['native', 'codex'] })
    await new Promise(resolve => setTimeout(resolve, 0))
    await Vue.nextTick(); await Vue.nextTick()
    expect(fields.profiles.value.value).toEqual(['native', 'codex'])
    expect(app.one('[data-testid="dispatch-profiles"]')?.props['data-model']).toBe('["native","codex"]')
    expect(app.one('[data-testid="dispatch-profiles-recommended"]')).toBeDefined()
    app.unmount()
  })

  test('AC-7: removes the recommendation note when the chosen chain changes', async () => {
    const { app, fields } = mountProfiles({ recommended: ['native'] })
    await new Promise(resolve => setTimeout(resolve, 0))
    await Vue.nextTick(); await Vue.nextTick()
    expect(app.one('[data-testid="dispatch-profiles-recommended"]')).toBeDefined()
    fields.profiles.value.value = ['other']
    await Vue.nextTick()
    expect(app.one('[data-testid="dispatch-profiles-recommended"]')).toBeUndefined()
    app.unmount()
  })

  test('AC-8: passes collapsible to the profile token input', async () => {
    const { app } = mountProfiles()
    await Vue.nextTick()
    expect(app.one('[data-testid="dispatch-profiles"]')?.props['data-collapsible']).toBe('true')
    app.unmount()
  })

  test("AC-9: passes profile descriptions to the profile token input", async () => {
    const { app } = mountProfiles({ descriptions: { native: 'Native Opus' } })
    await Vue.nextTick()
    expect(app.one('[data-testid="dispatch-profiles"]')?.props['data-descriptions']).toBe('{"native":"Native Opus"}')
    app.unmount()
  })
})

test('a late recommendation respects an explicitly emptied profile chain', async () => {
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const { app, fields } = mountProfiles({ recommended: ['native'], pending })
  await Vue.nextTick()
  fields.profiles.value.value = ['codex']
  fields.profiles.value.value = []
  finish()
  await pending
  await Vue.nextTick()
  expect(fields.profiles.value.value).toEqual([])
  app.unmount()
})
