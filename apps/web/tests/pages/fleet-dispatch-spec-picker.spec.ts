import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { useField } from 'vee-validate'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'

const fields: Record<string, { value: { value: unknown } }> = {}
const specEntry = { path: '.nax/features/login/spec.md', feature: 'login' }
let specApi: { files: Vue.Ref<typeof specEntry[]>; status: Vue.Ref<string>; truncated: Vue.Ref<boolean>; load: jest.Mock; reset: jest.Mock }
let pickerProps: Record<string, unknown> | undefined

function mount(command = 'PLAN') {
  fields.command = undefined as never
  const FormField = {
    props: ['name'],
    setup(props: { name: string }, { slots }: { slots: { default?: (arg: unknown) => unknown } }) {
      const field = useField(() => props.name)
      fields[props.name] = field
      return () => Vue.h('x-field', slots.default?.({ componentField: Vue.computed(() => ({ modelValue: field.value.value, 'onUpdate:modelValue': field.handleChange })).value }) as never)
    },
  }
  const Picker = {
    props: ['files', 'status', 'truncated', 'feature', 'modelValue', 'testId', 'id'],
    emits: ['update:modelValue', 'pick'],
    setup(props: Record<string, unknown>, { emit }: { emit: (name: string, ...args: unknown[]) => void }) {
      pickerProps = props
      return () => Vue.h('x-picker', { 'data-testid': props.testId, id: props.id, onUpdateModelValue: (v: string) => emit('update:modelValue', v), onPick: (v: unknown) => emit('pick', v) })
    },
  }
  const app = mountSfc(webFile('pages', '[project]', 'fleet', 'dispatch.vue'), {
    fleetComponents: ['FleetNativeSelect'],
    components: { FormField, FormItem: { setup: (_: unknown, { slots }: { slots: { default?: () => unknown } }) => () => Vue.h('div', slots.default?.() as never) }, FormControl: 'div', FormLabel: 'label', FormMessage: 'span', Input: 'input', Button: 'button', PageHeader: 'header', ErrorState: 'div', LoadingState: 'div', FleetPlacementResult: 'div', FleetBudgetBanner: 'div', NuxtLink: 'a' },
    alias: {
      '~/components/fleet/FleetTokenListInput.vue': { props: ['testId'], render(this: { testId: string }) { return Vue.h('x-token', { 'data-testid': this.testId }) } },
      '~/components/fleet/TicketPicker.vue': { props: ['testId'], render(this: { testId: string }) { return Vue.h('x-ticket', { 'data-testid': this.testId }) } },
      '~/components/fleet/DispatchSpecPicker.vue': Picker,
      '~/composables/useThreadsEnabled': { useThreadsEnabled: () => ({ enabled: Vue.ref(null), ask: async () => undefined }) },
      '~/composables/useDispatchSpecs': { useDispatchSpecs: () => specApi },
      '~/composables/useProjectDispatchDefaults': { useProjectDispatchDefaults: () => ({ recommendedProfiles: Vue.ref([]), load: async () => undefined }) },
    },
    globals: {
      ref: Vue.ref, computed: Vue.computed, onMounted: Vue.onMounted,
      useRoute: () => ({ params: { project: 'koda' }, query: { command } }), useI18n: () => enI18n(), useAppToast: () => ({ error: jest.fn() }),
      useFleetDispatchOptions: () => ({ repos: Vue.ref([{ id: 'repo-1', owner: 'a', name: 'b', defaultBranch: 'main' }]), runners: Vue.ref([]), moreRepos: Vue.ref(false), moreRunners: Vue.ref(false), profileOptions: Vue.ref([]), profileDescriptions: Vue.ref({}), labelOptions: Vue.ref([]), load: async () => undefined }),
      useProjectPermissions: () => projectPermissionsStub(['fleet.job.dispatch']), useFleetJobs: () => ({ dispatch: async () => null, findActiveJob: async () => null }),
    },
  })
  return app
}

beforeEach(() => {
  jest.useFakeTimers()
  pickerProps = undefined
  specApi = { files: Vue.ref([]), status: Vue.ref('idle'), truncated: Vue.ref(false), load: jest.fn(async () => undefined), reset: jest.fn() }
})
afterEach(() => { jest.useRealTimers() })

describe('dispatch spec picker wiring', () => {
  test('AC-1/2: debounces PLAN spec loading until 500ms', async () => {
    const app = mount()
    await Vue.nextTick(); await Vue.nextTick()
    jest.advanceTimersByTime(499); expect(specApi.load).not.toHaveBeenCalled()
    jest.advanceTimersByTime(1); expect(specApi.load).toHaveBeenCalledWith('repo-1', '')
    app.unmount()
  })
  test('AC-3: resets immediately when repo changes', async () => {
    const app = mount(); await Vue.nextTick(); await Vue.nextTick()
    fields.repoId.value.value = 'repo-2'; await Vue.nextTick()
    expect(specApi.reset).toHaveBeenCalled()
    app.unmount()
  })
  test.each(['repoId', 'ref'])('clears the old spec on %s change while retaining a manual feature', async field => {
    const app = mount()
    await Vue.nextTick(); await Vue.nextTick()
    fields.feature.value.value = 'manual'
    fields.planFrom.value.value = 'old/spec.md'
    await Vue.nextTick()
    fields[field].value.value = 'changed'
    await Vue.nextTick()
    expect(fields.planFrom.value.value).toBe('')
    expect(fields.feature.value.value).toBe('manual')
    app.unmount()
  })

  test('changing specs replaces a generated feature, and clearing the repo drops the suggestion', async () => {
    const app = mount()
    await Vue.nextTick(); await Vue.nextTick()
    const pick = app.one('[data-testid="dispatch-plan-from"]')?.props.onPick as (entry: unknown) => void
    pick(specEntry)
    await Vue.nextTick()
    pick({ feature: 'logout', path: '.nax/features/logout/spec.md' })
    await Vue.nextTick()
    expect(fields.feature.value.value).toBe('logout')
    fields.repoId.value.value = ''
    await Vue.nextTick()
    expect(fields.feature.value.value).toBe('')
    app.unmount()
  })

  test('manual feature paths suggest a name until the user supplies their own', async () => {
    const app = mount()
    await Vue.nextTick(); await Vue.nextTick()
    const setPath = app.one('[data-testid="dispatch-plan-from"]')?.props.onUpdateModelValue as (value: string) => void
    setPath('.nax/features/reports/spec.md')
    await Vue.nextTick()
    expect(fields.feature.value.value).toBe('reports')
    fields.feature.value.value = 'manually-edited'
    setPath('.nax/features/analytics/spec.md')
    await Vue.nextTick()
    expect(fields.feature.value.value).toBe('manually-edited')
    app.unmount()
  })

  test('AC-4: RUN does not load specs', async () => {
    const app = mount('RUN'); await Vue.nextTick(); jest.advanceTimersByTime(600)
    expect(specApi.load).not.toHaveBeenCalled(); app.unmount()
  })
  test('AC-5/6/11: picker receives state/feature/id and Spec label', async () => {
    specApi.files.value = [specEntry]; specApi.status.value = 'ready'; specApi.truncated.value = true
    const app = mount(); await Vue.nextTick(); await Vue.nextTick()
    fields.feature.value.value = 'login'; await Vue.nextTick()
    expect(pickerProps).toMatchObject({ files: [specEntry], status: 'ready', truncated: true, feature: 'login', id: 'dispatch-plan-from' })
    expect(app.one('[for="dispatch-plan-from"]') && app.text()).toContain('Spec')
    app.unmount()
  })
  test('AC-7: picker model updates planFrom', async () => {
    const app = mount(); await Vue.nextTick(); await Vue.nextTick()
    const picker = app.one('[data-testid="dispatch-plan-from"]')
    ;(picker?.props.onUpdateModelValue as (v: string) => void)('.nax/specs/auth.md'); await Vue.nextTick()
    expect(fields.planFrom.value.value).toBe('.nax/specs/auth.md'); app.unmount()
  })
  test('AC-8/12: fills only an empty path when feature spec is available', async () => {
    specApi.files.value = [specEntry]
    const app = mount(); await Vue.nextTick(); await Vue.nextTick()
    fields.feature.value.value = 'login'; await Vue.nextTick(); await Vue.nextTick()
    expect(fields.planFrom.value.value).toBe('.nax/features/login/spec.md')
    app.unmount()
  })
  test('AC-12: preserves typed spec path when matching feature spec arrives', async () => {
    const app = mount(); await Vue.nextTick(); await Vue.nextTick()
    fields.feature.value.value = 'login'; fields.planFrom.value.value = '.nax/specs/typed.md'
    await Vue.nextTick()
    specApi.files.value = [specEntry]
    await Vue.nextTick(); await Vue.nextTick()
    expect(fields.planFrom.value.value).toBe('.nax/specs/typed.md')
    app.unmount()
  })
  test('empty feature and spec values remain safe for the picker', async () => {
    const app = mount(); await Vue.nextTick(); await Vue.nextTick()
    fields.feature.value.value = undefined; fields.planFrom.value.value = undefined
    await Vue.nextTick(); await Vue.nextTick()
    expect(pickerProps?.feature).toBe('')
    expect(pickerProps?.modelValue).toBe('')
    app.unmount()
  })
  test('AC-9/10: picked feature fills only an empty feature', async () => {
    const app = mount(); await Vue.nextTick(); await Vue.nextTick()
    const picker = app.one('[data-testid="dispatch-plan-from"]')
    ;(picker?.props.onPick as (v: unknown) => void)({ path: specEntry.path, feature: 'login' }); await Vue.nextTick()
    expect(fields.feature.value.value).toBe('login')
    fields.feature.value.value = 'other'; await Vue.nextTick()
    ;(picker?.props.onPick as (v: unknown) => void)({ path: specEntry.path, feature: 'login' }); await Vue.nextTick()
    expect(fields.feature.value.value).toBe('other'); app.unmount()
  })
})
