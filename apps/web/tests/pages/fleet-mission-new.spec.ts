import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { defineComponent, h, ref } from 'vue'
import { useField } from 'vee-validate'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'
import * as apiModule from '../../composables/useApi'
import { ApiError } from '../../composables/useApi'
import { toMissionStartBody } from '~/lib/mission-start'
import type { MissionStartValues } from '~/lib/mission-start'
import type { FleetRepo } from '~/lib/fleet-types'
import zhJson from '../../i18n/locales/zh.json'

/**
 * missions-from-web US-006: pages/[project]/missions/new.vue and its form
 * (`components/fleet/missions/MissionStartForm.vue`).
 *
 * The page is mounted for real and the form is the real component: the vee-validate binding is
 * exercised through a FormField stub that registers each field with the form's own `useForm` (the
 * `tests/pages/threads-new-page.spec.ts` probe), so a validation message a person sees is the one
 * this spec asserts.
 */

const pageFile = webFile('pages', '[project]', 'missions', 'new.vue')

const en = require('../../i18n/locales/en.json') as Record<string, unknown>
/** The English copy of a key, as the browser renders it. */
function copy(key: string): string {
  const value = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], en)
  if (typeof value !== 'string') throw new Error(`en.json has no copy at ${key}`)
  return value
}

// ── fixtures ─────────────────────────────────────────────────────────────────

const repo = (over: Record<string, unknown> = {}): FleetRepo => ({
  id: 'r1', projectId: 'p1', provider: 'github', owner: 'acme', name: 'app', host: 'https://github.com',
  defaultBranch: 'main', githubInstallationId: '7', missionMerge: false, ...over,
} as unknown as FleetRepo)

const runner = (models: string[], over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'n1', name: 'mac-1', os: 'linux', arch: 'x64', labels: [], enabled: true, online: true, profiles: [],
  threadBackends: { native: models, acp: [] }, projectThreads: false, workspaceThreads: false, ...over,
})

// ── stubs (create-user-dialog / threads-new-page pattern: real vee-validate, real page, fake DOM) ──

const FormField = defineComponent({
  name: 'TestFormField',
  props: { name: { type: String, required: true } },
  setup(props, { attrs, slots }) {
    const { value, handleChange, handleBlur, errorMessage } = useField<string>(() => props.name)
    return () => h('div', { ...attrs, 'data-field': props.name }, [
      ...(slots.default?.({ componentField: {
        modelValue: value.value,
        'onUpdate:modelValue': handleChange,
        onBlur: handleBlur,
      } }) ?? []),
      errorMessage.value ? h('p', { 'data-field-error': props.name }, errorMessage.value) : null,
    ])
  },
})

const Input = defineComponent({
  name: 'TestInput',
  props: { modelValue: [String, Number] },
  emits: ['update:modelValue'],
  setup(props, { attrs, emit }) {
    return () => h('input', {
      ...attrs,
      value: props.modelValue,
      onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLInputElement).value),
    })
  },
})

const Textarea = defineComponent({
  name: 'TestTextarea',
  props: { modelValue: [String, Number] },
  emits: ['update:modelValue'],
  setup(props, { attrs, emit }) {
    return () => h('textarea', {
      ...attrs,
      value: props.modelValue,
      onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLTextAreaElement).value),
    })
  },
})

const passthrough = (tag: string) => defineComponent({
  name: `Test${tag}`,
  setup(_props, { attrs, slots }) {
    return () => h(tag, attrs, (slots.default?.() ?? []) as never)
  },
})

const { Input: _inputStub, Textarea: _textareaStub, ...restStubs } = uiStubs
const stubs = {
  ...restStubs,
  FormField,
  FormItem: passthrough('div'),
  FormControl: passthrough('div'),
  FormLabel: passthrough('label'),
  FormMessage: passthrough('p'),
  Input,
  Textarea,
  NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
  LoadingState: { name: 'StubLoading', template: '<div data-stub="loading-state" />' },
}

// ── the mount harness ────────────────────────────────────────────────────────

interface PageOver {
  /** The project keys the viewer holds; the default may start a mission. */
  permissions?: string[]
  /** The project's repositories, as `useProjectRepos` reports them. */
  repos?: FleetRepo[]
  /** The repositories of page one and of the pages after it; `repos` is used when this is absent. */
  repoPages?: FleetRepo[][]
  /** The failure `useProjectRepos.load()` rejects with. */
  reposError?: unknown
  /** The runner summaries model suggestions come from. */
  runners?: Record<string, unknown>[]
  /** The failure `useProjectRunnerSummaries.load()` rejects with. */
  runnersError?: unknown
  /** The plan files `planFiles` answers, per repository id; a function may answer anything. */
  planFiles?: (repoId: string) => Promise<{ ref: string; files: string[]; truncated: boolean }>
  /** What `start` answers. */
  start?: (body: Record<string, unknown>) => Promise<unknown>
  threadQuery?: { thread?: string; repo?: string }
  apiGet?: (path: string) => Promise<unknown>
  useI18n?: () => { t: (key: string, named?: Record<string, unknown>) => string; te: (key: string) => boolean }
}

async function mountPage(over: PageOver = {}) {
  const toast = toastRecorder()
  const start = jest.fn(async (body: Record<string, unknown>) =>
    (over.start ? over.start(body) : { kind: 'done', value: { id: 'm1', name: 'search' } }))
  const planFiles = jest.fn(async (repoId: string) =>
    (over.planFiles ? over.planFiles(repoId) : { ref: 'main', files: [] as string[], truncated: false }))
  const nav = jest.fn(async (_to: string) => undefined)
  // The repositories the API lists page by page: `load` reads page one, `loadMore` appends the next.
  const repoPages = over.repoPages ?? [over.repos ?? [repo()]]
  const repoList = ref<FleetRepo[]>([])
  const repoHasMore = ref(false)
  let repoPage = 0
  const loadRepos = jest.fn(async () => {
    if (over.reposError !== undefined) throw over.reposError
    repoPage = 1
    repoList.value = [...(repoPages[0] ?? [])]
    repoHasMore.value = repoPages.length > 1
  })
  const loadMoreRepos = jest.fn(async () => {
    repoPage += 1
    repoList.value = [...repoList.value, ...(repoPages[repoPage - 1] ?? [])]
    repoHasMore.value = repoPages.length > repoPage
  })
  const loadRunners = jest.fn(async (_slug: string) => {
    if (over.runnersError !== undefined) throw over.runnersError
  })
  const app = mountSfc(pageFile, {
    components: stubs,
    alias: {
      '~/composables/useApi': { ApiError: apiModule.ApiError, extractApiError: apiModule.extractApiError, useApi: () => ({ $api: { get: (path: string) => over.apiGet ? over.apiGet(path) : Promise.reject(new Error('unexpected API read')) } }) },
      '~/composables/useProjectRepos': {
        useProjectRepos: () => ({
          repos: repoList, hasMore: repoHasMore, loadFailed: ref(false), pending: ref(false), loadingMore: ref(false),
          load: loadRepos, loadMore: loadMoreRepos, append: () => undefined,
        }),
      },
    },
    globals: {
      useRoute: () => ({ params: { project: 'web' }, query: over.threadQuery ?? {} }),
      useApi: () => ({ $api: { get: (path: string) => over.apiGet ? over.apiGet(path) : Promise.reject(new Error('unexpected API read')) } }),
      useI18n: () => over.useI18n?.() ?? enI18n(),
      useAppToast: () => toast,
      useProjectPermissions: () => projectPermissionsStub(over.permissions ?? ['fleet.mission.create']),
      useFleetMissions: () => ({ start, planFiles }),
      useProjectRunnerSummaries: () => ({ runners: ref(over.runners ?? []), load: loadRunners }),
      navigateTo: nav,
    },
  })
  const microtasks = async (): Promise<void> => {
    for (let i = 0; i < 4; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await Vue.nextTick()
    }
  }
  const settle = async (): Promise<void> => {
    await microtasks()
    // vee-validate batches schema validation in a 5 ms timer (`debounceAsync(_validateSchema, 5)`), so a
    // test that looks at the form while a submit is in flight has to let that timer fire.
    await new Promise((resolve) => { setTimeout(resolve, 15) })
    await microtasks()
  }
  await settle()
  return { app, start, planFiles, nav, loadRepos, loadMoreRepos, loadRunners, toast, settle }
}

// ── tree helpers ─────────────────────────────────────────────────────────────

const must = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new Error(`missing ${what}`)
  return value
}

/** The control inside the FormField named `field`, or undefined when the field is not rendered. */
const field = (app: Mounted, name: string): FakeNode | undefined => app.one(`[data-field="${name}"]`)

const selectIn = (app: Mounted, name: string): FakeNode | undefined => {
  const scope = field(app, name)
  return scope ? app.find('[data-stub="fleet-select"]', scope)[0] : undefined
}

const inputIn = (app: Mounted, name: string): FakeNode | undefined => {
  const scope = field(app, name)
  return scope ? app.find('input', scope)[0] : undefined
}

/** The error message a field currently shows, if any. */
const errorOf = (app: Mounted, name: string): string | undefined => {
  const node = app.one(`[data-field-error="${name}"]`)
  return node ? app.textOf(node) : undefined
}

const optionValues = (node: FakeNode | undefined): string[] =>
  ((node?.props.options as Array<{ value: string }> | undefined) ?? []).map(option => option.value)

const pick = (node: FakeNode | undefined, value: string): void => {
  const onUpdate = must(node, 'select').props['onUpdate:modelValue'] as (next: string) => void
  onUpdate(value)
}

const typeInto = (node: FakeNode | undefined, value: string): void => {
  const onInput = must(node, 'input').props.onInput as (event: unknown) => void
  onInput({ target: { value } })
}

const repoSelect = (app: Mounted): FakeNode | undefined => selectIn(app, 'repoId')

/** The model suggestions the fields offer (the datalist's options). */
const suggestionValues = (app: Mounted): string[] =>
  app.find('option').map(option => String(option.props.value ?? ''))

/** The plan-file picker, and the files it offers (the trailing "another path" choice is not a file). */
const OTHER_PATH = '__other__'
const planSelect = (app: Mounted): FakeNode | undefined => selectIn(app, 'planPath')
const planOptions = (app: Mounted): string[] =>
  optionValues(planSelect(app)).filter(value => value !== OTHER_PATH)

/** A repository to choose, then the settle that lets its plan files arrive. */
async function chooseRepo(m: Awaited<ReturnType<typeof mountPage>>, repoId: string): Promise<void> {
  pick(repoSelect(m.app), repoId)
  await m.settle()
}

const PLAN_FILES = ['docs/PLAN.md', 'docs/search.md']
const planFiles = async () => ({ ref: 'main', files: PLAN_FILES, truncated: false })

/** The submit handler the form registered, driven as a browser submit would drive it. */
async function submitForm(m: Awaited<ReturnType<typeof mountPage>>): Promise<void> {
  const form = must(m.app.one('[data-testid="mission-start-form"]'), 'start form')
  const submit = must(form.props.onSubmit as ((event: unknown) => Promise<void>) | undefined, 'submit handler')
  await submit({ preventDefault: () => undefined })
  await m.settle()
}

const submitButton = (app: Mounted): FakeNode | undefined =>
  app.find('[data-stub="button"]').find(button => button.props.type === 'submit')

/** The values the valid fixture fills, as `toMissionStartBody` reads them. */
const VALID: MissionStartValues = {
  repoId: 'r1', planPath: 'docs/search.md', name: 'search',
  model: 'opencode-go/deepseek-v4.1-flash', reviewModel: 'openai-codex/gpt-6-luna',
  costCapUsd: 10, maxPhases: 50, minutesPerPhase: 60, protectedPaths: '',
}

/** Chooses the repository and the plan file, and types the two models the API requires. */
async function fillValid(m: Awaited<ReturnType<typeof mountPage>>): Promise<void> {
  await chooseRepo(m, 'r1')
  pick(planSelect(m.app), 'docs/search.md')
  await m.settle()
  typeInto(inputIn(m.app, 'model'), VALID.model)
  typeInto(inputIn(m.app, 'reviewModel'), VALID.reviewModel)
  await m.settle()
}

// ── the page ─────────────────────────────────────────────────────────────────

const threadData = {
  id: 't1', kind: 'REPO', title: 'Thread title', worktrees: [{ repoId: 'r1', feature: 'feat/search-ui', latestSpecVersion: 3 }],
}
const storedSpec = { version: 3, content: '<b>x</b>' }
const threadRead = async (path: string): Promise<unknown> => path.includes('spec-versions/3') ? storedSpec
  : path.includes('spec-versions') ? [{ version: 3 }] : threadData

 describe('mission start from thread', () => {
  test('AC-7 and AC-8: displays the title, repo, exact version and unsafe spec as text, without plan/repo controls', async () => {
    const m = await mountPage({ threadQuery: { thread: 't1', repo: 'r1' }, apiGet: threadRead })
    expect(m.app.text()).toContain('Thread title')
    expect(m.app.text()).toContain('app')
    expect(m.app.text()).toContain('Version 3')
    expect(m.app.text()).toContain('<b>x</b>')
    expect(m.app.find('b')).toHaveLength(0)
    expect(field(m.app, 'repoId')).toBeUndefined()
    expect(field(m.app, 'planPath')).toBeUndefined()
    m.app.unmount()
  })

  test('renders one form-owned spec preview and retains the thread-title link', async () => {
    const m = await mountPage({ threadQuery: { thread: 't1', repo: 'r1' }, apiGet: threadRead })
    const specExpanders = m.app.find('details').filter(details =>
      m.app.find('summary', details).some(summary => m.app.textOf(summary) === copy('fleet.missions.start.spec')))
    expect(specExpanders.length).toBe(1)
    const form = must(m.app.one('[data-testid="mission-start-form"]'), 'start form')
    expect(m.app.find('details', form)).toContain(specExpanders[0])
    expect(m.app.find('pre', specExpanders[0]).map(pre => m.app.textOf(pre))).toEqual([storedSpec.content])
    const titleLink = must(m.app.find('a').find(link => link.props.href === '/web/threads/t1'), 'thread-title link')
    expect(m.app.textOf(titleLink)).toBe('Thread title')
    for (const text of ['Version 3', copy('fleet.missions.start.versionNote'), copy('fleet.missions.start.noThreadCode')]) {
      expect(m.app.text().split(text)).toHaveLength(2)
    }
    m.app.unmount()
  })

  test('AC-10 and AC-15: uses the worktree feature for name and omits model suggestions after runner read failure', async () => {
    const m = await mountPage({ threadQuery: { thread: 't1', repo: 'r1' }, apiGet: threadRead, runnersError: new ApiError(403, 'forbidden') })
    expect(must(inputIn(m.app, 'name'), 'name field').value).toBe('search-ui')
    expect(suggestionValues(m.app)).toEqual([])
    m.app.unmount()
  })

  test('AC-11: unavailable thread, version or repository worktree shows no form', async () => {
    for (const apiGet of [async () => { throw new Error('unavailable') }, async (path: string) => path.includes('spec-versions') ? [] : threadData]) {
      const m = await mountPage({ threadQuery: { thread: 't1', repo: 'r1' }, apiGet })
      expect(m.app.text()).toContain(copy('fleet.missions.start.threadUnavailable'))
      expect(m.app.one('[data-testid="mission-start-form"]')).toBeUndefined()
      m.app.unmount()
    }
    const noWorktree = await mountPage({ threadQuery: { thread: 't1', repo: 'missing' }, apiGet: threadRead })
    expect(noWorktree.app.text()).toContain(copy('fleet.missions.start.threadUnavailable'))
    expect(noWorktree.app.one('[data-testid="mission-start-form"]')).toBeUndefined()
    noWorktree.app.unmount()
  })

  // B4: a thread whose worktree names a repository past the first page must not be called unavailable.
  test('B4: shows the form for a thread whose repository is on the second page', async () => {
    const twoThread = {
      id: 't1', kind: 'REPO', title: 'Thread title',
      worktrees: [{ repoId: 'r2', feature: 'feat/two', latestSpecVersion: 1 }],
    }
    const apiGet = async (path: string): Promise<unknown> => path.includes('spec-versions/1') ? { version: 1, content: '# spec' }
      : path.includes('spec-versions') ? [{ version: 1 }] : twoThread
    const m = await mountPage({
      threadQuery: { thread: 't1', repo: 'r2' },
      apiGet,
      repoPages: [
        [repo({ id: 'g1', provider: 'gitlab', owner: 'acme', name: 'billing', host: 'https://gitlab.com' })],
        [repo({ id: 'r2', owner: 'acme', name: 'app-two' })],
      ],
    })
    expect(m.app.text()).not.toContain(copy('fleet.missions.start.threadUnavailable'))
    expect(m.app.one('[data-testid="mission-start-form"]')).toBeDefined()
    expect(m.app.text()).toContain('app-two')
    m.app.unmount()
  })

  test('AC-9: submitting sends the displayed thread version and no plan path', async () => {
    const m = await mountPage({ threadQuery: { thread: 't1', repo: 'r1' }, apiGet: threadRead })
    typeInto(inputIn(m.app, 'model'), VALID.model)
    typeInto(inputIn(m.app, 'reviewModel'), VALID.reviewModel)
    await m.settle()
    await submitForm(m)
    expect(m.start.mock.calls[0]?.[0]).toMatchObject({ repoId: 'r1', planThread: { threadId: 't1', version: 3 } })
    expect(m.start.mock.calls[0]?.[0]).not.toHaveProperty('planPath')
    m.app.unmount()
  })
})

describe('project mission start page', () => {
  test('US-005 AC-9: a refused name shows Chinese validation copy after switching locale', async () => {
    const locale = ref<'en' | 'zh'>('en')
    const i18n = () => ({
      t: (key: string) => {
        const bundle: Record<string, unknown> = locale.value === 'en' ? en : zhJson
        return key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], bundle) as string ?? key
      },
      te: () => true,
    })
    const mounted = await mountPage({ useI18n: i18n })
    typeInto(inputIn(mounted.app, 'name'), 'Not Valid')
    await submitForm(mounted)
    expect(errorOf(mounted.app, 'name')).toBe(copy('fleet.missions.start.errors.name'))

    locale.value = 'zh'
    await mounted.settle()
    expect(errorOf(mounted.app, 'name')).toBe(zhJson.fleet.missions.start.errors.name)
  })

  test('AC-2: a viewer without fleet.mission.create sees notAllowed and no form', async () => {
    const m = await mountPage({ permissions: [] })
    expect(m.app.text()).toContain(copy('fleet.missions.start.notAllowed'))
    expect(m.app.one('[data-testid="mission-start-form"]')).toBeUndefined()
    m.app.unmount()
  })

  test('AC-15: repositories that cannot be read show reposUnavailable in place of the form', async () => {
    const m = await mountPage({ reposError: new ApiError(403, 'forbidden') })
    expect(m.app.text()).toContain(copy('fleet.missions.start.reposUnavailable'))
    expect(m.app.one('[data-testid="mission-start-form"]')).toBeUndefined()
    m.app.unmount()
  })

  test('AC-3: the form offers the project GitHub repositories and not the GitLab ones', async () => {
    const m = await mountPage({
      repos: [
        repo(),
        repo({ id: 'r2', provider: 'gitlab', owner: 'acme', name: 'billing', host: 'https://gitlab.com' }),
      ],
    })
    expect(m.app.one('[data-testid="mission-start-form"]')).toBeDefined()
    const select = repoSelect(m.app)
    expect(select?.props.options).toEqual([{ value: 'r1', label: 'acme/app' }])
    m.app.unmount()
  })

  // B4: `useProjectRepos.load()` reads one page of repositories, so a GitHub repository on a later page has
  // to be read too — a mission may target it.
  test('B4: offers a GitHub repository that is on the second page', async () => {
    const m = await mountPage({
      repoPages: [
        [repo({ id: 'g1', provider: 'gitlab', owner: 'acme', name: 'billing', host: 'https://gitlab.com' })],
        [repo({ id: 'r2', owner: 'acme', name: 'app-two' })],
      ],
    })
    expect(m.loadRepos).toHaveBeenCalledTimes(1)
    expect(m.loadMoreRepos).toHaveBeenCalledTimes(1)
    expect(optionValues(repoSelect(m.app))).toEqual(['r2'])
    m.app.unmount()
  })

  test('a project with no GitHub repository says so and shows nothing else', async () => {
    const m = await mountPage({
      repos: [repo({ id: 'r2', provider: 'gitlab', owner: 'acme', name: 'billing', host: 'https://gitlab.com' })],
    })
    expect(m.app.text()).toContain(copy('fleet.missions.start.noRepos'))
    expect(repoSelect(m.app)).toBeUndefined()
    m.app.unmount()
  })
})

describe('the plan file of a repository', () => {
  test('AC-4: choosing a repository reads its plan files and offers the ones it answers', async () => {
    const m = await mountPage({
      planFiles: async () => ({ ref: 'main', files: ['docs/PLAN.md', 'docs/search.md'], truncated: false }),
    })
    await chooseRepo(m, 'r1')
    expect(m.planFiles).toHaveBeenCalledWith('r1')
    expect(planOptions(m.app)).toEqual(['docs/PLAN.md', 'docs/search.md'])
    m.app.unmount()
  })

  test('AC-5: a failed read shows plansUnavailable and only the path field', async () => {
    const m = await mountPage({ planFiles: async () => { throw new ApiError(503, 'forge unavailable') } })
    await chooseRepo(m, 'r1')
    expect(m.app.text()).toContain(copy('fleet.missions.start.plansUnavailable'))
    expect(planSelect(m.app)).toBeUndefined()
    expect(inputIn(m.app, 'planPath')).toBeDefined()
    m.app.unmount()
  })

  test('AC-6: a truncated answer says so', async () => {
    const m = await mountPage({
      planFiles: async () => ({ ref: 'main', files: ['docs/PLAN.md'], truncated: true }),
    })
    await chooseRepo(m, 'r1')
    expect(m.app.text()).toContain(copy('fleet.missions.start.plansTruncated'))
    m.app.unmount()
  })

  test('AC-7: an answer for a repository that is no longer chosen does not change the offered files', async () => {
    let releaseFirst: (answer: { ref: string; files: string[]; truncated: boolean }) => void = () => undefined
    const planFiles = (repoId: string): Promise<{ ref: string; files: string[]; truncated: boolean }> => {
      if (repoId === 'r1') {
        return new Promise((resolve) => { releaseFirst = resolve })
      }
      return Promise.resolve({ ref: 'main', files: ['docs/PLAN.md'], truncated: false })
    }
    const m = await mountPage({
      repos: [repo(), repo({ id: 'r2', owner: 'acme', name: 'billing' })],
      planFiles,
    })
    pick(repoSelect(m.app), 'r1')
    await m.settle()
    pick(repoSelect(m.app), 'r2')
    await m.settle()
    expect(planOptions(m.app)).toEqual(['docs/PLAN.md'])

    releaseFirst({ ref: 'main', files: ['docs/old.md'], truncated: false })
    await m.settle()
    expect(planOptions(m.app)).toEqual(['docs/PLAN.md'])
    m.app.unmount()
  })

  test('the person searches the list, or types a path the list does not hold', async () => {
    const m = await mountPage({ planFiles })
    await chooseRepo(m, 'r1')
    const search = must(m.app.one('[data-testid="mission-plan-search"]'), 'plan search')
    ;(search.props.onInput as (event: unknown) => void)({ target: { value: 'search' } })
    await m.settle()
    expect(planOptions(m.app)).toEqual(['docs/search.md'])

    pick(planSelect(m.app), OTHER_PATH)
    await m.settle()
    expect(inputIn(m.app, 'planPath')).toBeDefined()
    typeInto(inputIn(m.app, 'planPath'), 'docs/my-own-plan.md')
    await m.settle()
    expect(must(inputIn(m.app, 'planPath'), 'plan path').value).toBe('docs/my-own-plan.md')
    m.app.unmount()
  })
})

describe('the mission name', () => {
  test('AC-8: picking docs/search.md names it search, and another file after an edit leaves the name alone', async () => {
    const m = await mountPage({
      planFiles: async () => ({ ref: 'main', files: ['docs/PLAN.md', 'docs/search.md'], truncated: false }),
    })
    await chooseRepo(m, 'r1')
    pick(planSelect(m.app), 'docs/search.md')
    await m.settle()
    expect(must(inputIn(m.app, 'name'), 'name field').value).toBe('search')

    typeInto(inputIn(m.app, 'name'), 'my-own-name')
    await m.settle()
    pick(planSelect(m.app), 'docs/PLAN.md')
    await m.settle()
    expect(must(inputIn(m.app, 'name'), 'name field').value).toBe('my-own-name')
    m.app.unmount()
  })
})

describe('the notes before the button', () => {
  test('AC-9: koda merges for a repository with missionMerge true, and a person merges otherwise', async () => {
    const koda = await mountPage({ repos: [repo({ missionMerge: true })] })
    await chooseRepo(koda, 'r1')
    expect(koda.app.text()).toContain(copy('fleet.missions.start.kodaMerges'))
    expect(koda.app.text()).not.toContain(copy('fleet.missions.start.personMerges'))
    koda.app.unmount()

    const person = await mountPage({ repos: [repo({ missionMerge: false })] })
    await chooseRepo(person, 'r1')
    expect(person.app.text()).toContain(copy('fleet.missions.start.personMerges'))
    expect(person.app.text()).not.toContain(copy('fleet.missions.start.kodaMerges'))
    person.app.unmount()

    // A repository that never set the flag is a repository koda does not merge.
    const unset = await mountPage({ repos: [repo({ missionMerge: undefined })] })
    await chooseRepo(unset, 'r1')
    expect(unset.app.text()).toContain(copy('fleet.missions.start.personMerges'))
    unset.app.unmount()
  })
})

// ── starting the mission ─────────────────────────────────────────────────────

describe('starting a mission', () => {
  test('AC-10: a submit calls start once with the body of toMissionStartBody, and a second while it runs does not', async () => {
    let release: (answer: unknown) => void = () => undefined
    const m = await mountPage({
      planFiles,
      start: () => new Promise((resolve) => { release = resolve }),
    })
    await fillValid(m)

    const form = must(m.app.one('[data-testid="mission-start-form"]'), 'start form')
    const submit = must(form.props.onSubmit as ((event: unknown) => Promise<void>) | undefined, 'submit handler')
    const first = submit({ preventDefault: () => undefined })
    await m.settle()
    expect(m.start).toHaveBeenCalledTimes(1)
    expect(m.start.mock.calls[0]?.[0]).toEqual(toMissionStartBody(VALID, null))
    expect(submitButton(m.app)?.props.disabled).toBe(true)

    // One click starts one mission: a second submit while the first is in flight sends nothing.
    await submit({ preventDefault: () => undefined })
    await m.settle()
    expect(m.start).toHaveBeenCalledTimes(1)

    release({ kind: 'done', value: { id: 'm1' } })
    await first
    await m.settle()
    m.app.unmount()
  })

  test('AC-11: after start answers a mission the page goes to its page', async () => {
    const m = await mountPage({
      planFiles,
      start: async () => ({ kind: 'done', value: { id: 'm7', name: 'search' } }),
    })
    await fillValid(m)
    await submitForm(m)
    expect(m.nav).toHaveBeenCalledWith('/web/missions/m7')
    m.app.unmount()
  })

  test('AC-12: after start answers a pending approval request the page links to it', async () => {
    const m = await mountPage({
      planFiles,
      start: async () => ({ kind: 'pending', request: { id: 'req-1', permissionKey: 'fleet.mission.create', status: 'pending' } }),
    })
    await fillValid(m)
    await submitForm(m)
    const link = m.app.find('a').find(node => node.props.href === '/web/approvals?id=req-1')
    expect(link).toBeDefined()
    expect(m.app.text()).toContain(copy('fleet.missions.start.pendingApproval'))
    expect(m.nav).not.toHaveBeenCalled()
    m.app.unmount()
  })

  test('AC-13: a refusal shows the API text and keeps what was typed', async () => {
    const m = await mountPage({
      planFiles,
      start: async () => { throw new ApiError(409, 'A mission named search already exists') },
    })
    await fillValid(m)
    await submitForm(m)
    expect(m.app.text()).toContain('A mission named search already exists')
    expect(must(inputIn(m.app, 'name'), 'name field').value).toBe('search')
    expect(must(inputIn(m.app, 'model'), 'model field').value).toBe(VALID.model)
    expect(must(inputIn(m.app, 'reviewModel'), 'review field').value).toBe(VALID.reviewModel)
    expect(planOptions(m.app)).toEqual(PLAN_FILES)
    m.app.unmount()
  })

  test('AC-14: submitting an empty form shows the validation errors and calls no start', async () => {
    const m = await mountPage()
    await submitForm(m)
    expect(errorOf(m.app, 'repoId')).toBe(copy('fleet.missions.start.errors.repoId'))
    expect(errorOf(m.app, 'planPath')).toBe(copy('fleet.missions.start.errors.planPath'))
    expect(errorOf(m.app, 'name')).toBe(copy('fleet.missions.start.errors.name'))
    expect(errorOf(m.app, 'model')).toBe(copy('fleet.missions.start.errors.model'))
    expect(errorOf(m.app, 'reviewModel')).toBe(copy('fleet.missions.start.errors.reviewModel'))
    expect(m.start).not.toHaveBeenCalled()
    m.app.unmount()
  })

  test('the budget and the more-options fields are sent in the body', async () => {
    const m = await mountPage({ planFiles, start: async () => ({ kind: 'done', value: { id: 'm1' } }) })
    await fillValid(m)
    typeInto(inputIn(m.app, 'costCapUsd'), '12.5')
    typeInto(must(m.app.one('[data-testid="mission-max-phases"]'), 'phases field'), '20')
    typeInto(must(m.app.one('[data-testid="mission-minutes"]'), 'minutes field'), '30')
    typeInto(must(m.app.one('[data-testid="mission-protected"]'), 'protected paths'), 'deploy/**\nkoda.yml\n')
    await m.settle()
    await submitForm(m)
    expect(m.start.mock.calls[0]?.[0]).toEqual(toMissionStartBody(
      { ...VALID, costCapUsd: 12.5, maxPhases: 20, minutesPerPhase: 30, protectedPaths: 'deploy/**\nkoda.yml\n' },
      null,
    ))
    m.app.unmount()
  })
})

describe('the model fields', () => {
  test('offer the native models of the runners that can run now, and accept any text', async () => {
    const m = await mountPage({
      runners: [
        runner(['opencode-go/deepseek-v4.1-flash', 'openai-codex/gpt-6-luna']),
        runner(['offline/model'], { id: 'n2', online: false }),
        runner(['disabled/model'], { id: 'n3', enabled: false }),
      ],
    })
    expect(must(inputIn(m.app, 'model'), 'model field').props.list).toBe('mission-models')
    expect(suggestionValues(m.app)).toEqual(['openai-codex/gpt-6-luna', 'opencode-go/deepseek-v4.1-flash'])
    expect(must(inputIn(m.app, 'reviewModel'), 'review field').props.list).toBe('mission-models')
    // Any text is accepted: no list membership is required.
    typeInto(inputIn(m.app, 'model'), 'my-own/model')
    await m.settle()
    expect(must(inputIn(m.app, 'model'), 'model field').value).toBe('my-own/model')
    m.app.unmount()
  })

  test('runners that cannot be read cost only the suggestions: the form still works', async () => {
    const m = await mountPage({ planFiles, runnersError: new ApiError(403, 'forbidden') })
    expect(suggestionValues(m.app)).toEqual([])
    await fillValid(m)
    expect(must(inputIn(m.app, 'model'), 'model field').value).toBe(VALID.model)
    m.app.unmount()
  })
})
