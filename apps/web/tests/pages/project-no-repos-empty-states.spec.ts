import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import * as Vue from 'vue'
import { defineComponent, h, ref } from 'vue'
import { useField } from 'vee-validate'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'

const threadUiStubs = Object.fromEntries(Object.entries(uiStubs).filter(([name]) => name !== 'FleetNativeSelect'))
const dispatchPage = webFile('pages', '[project]', 'fleet', 'dispatch.vue')
const threadPage = webFile('pages', '[project]', 'threads', 'new.vue')
const jobsPage = webFile('pages', '[project]', 'fleet', 'index.vue')
const repo = { id: 'r1', projectId: 'p1', provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main' }

const slotsStub = defineComponent({
  inheritAttrs: false,
  setup(_props, { attrs, slots }) {
    return () => h('x-test-stub', attrs, [
      ...(slots.default?.() ?? []),
      ...(slots.action?.() ?? []),
      ...(slots.actions?.() ?? []),
    ])
  },
})

const NuxtLinkStub = defineComponent({
  props: { to: { type: String, required: true } },
  inheritAttrs: false,
  setup(props, { attrs, slots }) {
    return () => h('a', { ...attrs, href: props.to }, slots.default?.() ?? [])
  },
})

const EmptyState = defineComponent({
  props: { message: { type: String, required: true } },
  setup(props, { slots }) {
    return () => h('x-empty-state', { 'data-message': props.message }, slots.action?.() ?? [])
  },
})

function settle(): Promise<void> {
  return new Promise((resolve) => {
    const tick = async (): Promise<void> => {
      for (let i = 0; i < 6; i += 1) {
        await new Promise((done) => { setImmediate(done) })
        await Vue.nextTick()
      }
      resolve()
    }
    void tick()
  })
}

function mountDispatch(repos: typeof repo[] = []) {
  const app = mountSfc(dispatchPage, {
    components: { ...uiStubs, EmptyState, FleetBudgetBanner: slotsStub, FormField: slotsStub, FormItem: slotsStub, FormControl: slotsStub, FormLabel: slotsStub, FormMessage: slotsStub, NuxtLink: NuxtLinkStub },
    alias: {
      '~/components/fleet/DispatchSpecPicker.vue': { render: () => null },
      '~/composables/useDispatchSpecs': { useDispatchSpecs: () => ({ files: ref([]), status: ref('idle'), truncated: ref(false), load: async () => undefined, reset: () => undefined }) },
      '~/composables/useProjectDispatchDefaults': { useProjectDispatchDefaults: () => ({ recommendedProfiles: ref([]), load: async () => undefined }) },
    },
    globals: {
      ref: Vue.ref, computed: Vue.computed, onMounted: Vue.onMounted,
      useRoute: () => ({ params: { project: 'koda' }, query: {} }),
      useI18n: () => enI18n(), useAppToast: () => toastRecorder(),
      useFleetDispatchOptions: () => ({ repos: ref(repos), runners: ref([]), moreRepos: ref(false), moreRunners: ref(false), profileOptions: ref([]), profileDescriptions: ref({}), labelOptions: ref([]), load: async () => undefined, repoName: () => '', runnerName: () => '' }),
      useProjectPermissions: () => projectPermissionsStub(['fleet.job.dispatch']),
      useFleetJobs: () => ({ dispatch: jest.fn(), findActiveJob: jest.fn() }),
    },
  })
  return { app, settle }
}

const FormField = defineComponent({
  props: { name: { type: String, required: true } },
  setup(props, { attrs, slots }) {
    const field = useField(() => props.name)
    return () => h('x-field', { ...attrs, 'data-field': props.name }, slots.default?.({
      componentField: {
        modelValue: field.value.value,
        'onUpdate:modelValue': field.handleChange,
        onBlur: field.handleBlur,
      },
    }) as never)
  },
})

function mountThread(repos: typeof repo[] = []) {
  const app = mountSfc(threadPage, {
    components: { ...threadUiStubs, FormField, EmptyState, NuxtLink: NuxtLinkStub, FleetThreadsBackendPicker: slotsStub },
    fleetComponents: ['FleetNativeSelect'],
    alias: {
      '~/components/fleet/threads/BackendPicker.vue': slotsStub,
      '~/components/fleet/threads/AgentReadinessNotice.vue': slotsStub,
      '~/components/fleet/threads/ThreadImageAttach.vue': slotsStub,
      '~/components/fleet/threads/ThreadModeHints.vue': slotsStub,
    },
    globals: {
      ref: Vue.ref, computed: Vue.computed, watch: Vue.watch, onMounted: Vue.onMounted,
      definePageMeta: () => undefined,
      useRoute: () => ({ params: { project: 'koda' }, query: {} }),
      useI18n: () => enI18n(), useAppToast: () => toastRecorder(),
      useApi: () => ({ $api: { get: jest.fn(async () => ({})), post: jest.fn(async () => ({ id: 'thread1' })) } }),
      useFleetDispatchOptions: () => ({ repos: ref(repos), runners: ref([]), moreRepos: ref(false), moreRunners: ref(false), settled: ref(true), load: async () => undefined, profileOptions: ref([]), labelOptions: ref([]), repoName: () => '', runnerName: () => '' }),
      useProjectSkills: () => ({ list: jest.fn(async () => []) }),
      useProjectPermissions: () => projectPermissionsStub(['thread.create']),
      useGlobalPermissions: () => projectPermissionsStub([]),
      useAgentRecheck: () => ({ recheck: jest.fn(), rechecking: ref(null) }),
      navigateTo: jest.fn(async () => undefined),
      useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
    },
  })
  return { app, settle }
}

function mountJobs(keys: string[]) {
  const jobs = ref<unknown[]>([])
  const app = mountSfc(jobsPage, {
    components: {
      ...uiStubs, EmptyState, NuxtLink: NuxtLinkStub,
      Select: slotsStub, SelectTrigger: slotsStub, SelectValue: slotsStub, SelectContent: slotsStub, SelectItem: slotsStub,
      FilterBar: slotsStub, FleetBudgetBanner: slotsStub,
    },
    alias: {
      '~/components/fleet/FleetJobStateBadge.vue': slotsStub,
      '~/components/fleet/config/RepoConfigList.vue': slotsStub,
    },
    globals: {
      ref: Vue.ref, computed: Vue.computed, reactive: Vue.reactive, watch: Vue.watch,
      onMounted: Vue.onMounted, onBeforeUnmount: Vue.onBeforeUnmount,
      useRoute: () => ({ params: { project: 'koda' } }),
      useI18n: () => ({ ...enI18n(), te: () => true }),
      useLocalDates: () => ({ dateTime: () => '' }),
      useAppToast: () => toastRecorder(),
      useFleetJobs: () => ({ jobs, total: ref(0), hasNext: ref(false), load: async () => true }),
      useFleetDispatchOptions: () => ({ repos: ref([]), runners: ref([]), repoName: () => '', runnerName: () => '', load: async () => undefined }),
      useProjectMemberNames: () => ({ members: ref([]), load: async () => undefined, nameOf: () => null }),
      useProjectPermissions: () => projectPermissionsStub(keys),
      useProjectEvents: () => undefined,
      navigateTo: jest.fn(),
    },
  })
  return { app, settle }
}

afterEach(() => {
  jest.restoreAllMocks()
})

describe('project no-repository empty-state guidance', () => {
  test('AC-1: dispatch renders its English no-repositories message and project link', async () => {
    const m = mountDispatch()
    await m.settle()
    expect(m.app.one('[data-testid="dispatch-no-repos"]')).toBeDefined()
    expect(m.app.text()).toContain('No repositories in this project yet.')
    expect(m.app.one('[data-testid="dispatch-no-repos-link"]')?.props.href).toBe('/koda/repos')
    m.app.unmount()
  })

  test('AC-2/3/5: empty-repo thread defaults to REPO; switching to PROJECT hides its notice', async () => {
    const m = mountThread()
    await m.settle()
    expect(m.app.one('[data-testid="thread-new-no-repos"]')).toBeDefined()
    expect(m.app.one('[data-testid="thread-new-no-repos-link"]')?.props.href).toBe('/koda/repos')
    const select = m.app.one('[data-testid="thread-new-scope"]')
    expect(select?.props.value).toBe('REPO')
    ;(select?.props.onChange as (event: unknown) => void)({ target: { value: 'PROJECT' } })
    await Vue.nextTick()
    expect(m.app.one('[data-testid="thread-new-no-repos"]')).toBeUndefined()
    m.app.unmount()
  })

  test('AC-4: a thread page with one repo suppresses the no-repositories notice', async () => {
    const m = mountThread([repo])
    await m.settle()
    expect(m.app.one('[data-testid="thread-new-no-repos"]')).toBeUndefined()
    m.app.unmount()
  })

  test('AC-6/7: empty fleet jobs render project Repositories and permitted Dispatch links', async () => {
    const m = mountJobs(['fleet.job.dispatch'])
    await m.settle()
    expect(m.app.one('[data-testid="fleet-jobs-empty-repos"]')?.props.href).toBe('/koda/repos')
    expect(m.app.one('[data-testid="fleet-jobs-empty-dispatch"]')?.props.href).toBe('/koda/fleet/dispatch')
    m.app.unmount()
  })

  test('AC-8: empty fleet jobs hide Dispatch without its permission', async () => {
    const m = mountJobs([])
    await m.settle()
    expect(m.app.one('[data-testid="fleet-jobs-empty-repos"]')?.props.href).toBe('/koda/repos')
    expect(m.app.one('[data-testid="fleet-jobs-empty-dispatch"]')).toBeUndefined()
    m.app.unmount()
  })

  test('AC-9: new link keys are non-empty in English and Chinese and dispatch copy is updated', () => {
    const en = JSON.parse(readFileLocale('en')) as Record<string, unknown>
    const zh = JSON.parse(readFileLocale('zh')) as Record<string, unknown>
    expect(locale(en, 'fleet.dispatch.noRepos')).toBe('No repositories in this project yet.')
    expectNonEmptyString(locale(zh, 'fleet.dispatch.noRepos'))
    for (const key of ['fleet.dispatch.addRepoLink', 'fleet.jobs.emptyRepos', 'fleet.jobs.emptyDispatch', 'fleet.threads.new.noRepos', 'fleet.threads.new.noReposLink']) {
      expectNonEmptyString(locale(en, key))
      expectNonEmptyString(locale(zh, key))
    }
  })
})

function readFileLocale(localeName: 'en' | 'zh'): string {
  // Keep locale reads rooted at the web package, without machine-specific paths.
  return readFileSync(path.join(__dirname, '../../i18n/locales', `${localeName}.json`), 'utf8')
}

function expectNonEmptyString(value: unknown): void {
  expect(typeof value).toBe('string')
  if (typeof value !== 'string') throw new Error('Expected a localized string')
  expect(value.trim().length).toBeGreaterThan(0)
}

function locale(root: Record<string, unknown>, keyPath: string): unknown {
  return keyPath.split('.').reduce<unknown>((value, key) => {
    if (typeof value !== 'object' || value === null) return undefined
    return (value as Record<string, unknown>)[key]
  }, root)
}
