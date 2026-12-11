import { describe, expect, test, jest, beforeAll } from '@jest/globals'
import { nextTick, reactive } from 'vue'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'

const page = webFile('pages', 'projects', 'new.vue')
type ProjectAnswer = { id: string; name: string }

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined
  let reject: (reason?: unknown) => void = () => undefined
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function harness(query: Record<string, unknown> = { project: 'pulse', step: 'people' }, projectCreate = false, fail = false, getImplementation?: (path: string) => Promise<ProjectAnswer>) {
  const route = reactive({ query })
  const replace = jest.fn()
  const push = jest.fn()
  const get = jest.fn(getImplementation ?? (async (path: string) => {
    if (fail) throw new Error('load failed')
    return { id: path.endsWith('/ops') ? 'ops-id' : 'pulse-id', name: path.endsWith('/ops') ? 'Ops' : 'Pulse' }
  }))
  const mounted = mountSfc(page, {
    globals: {
      useRoute: () => route,
      useRouter: () => ({ replace, push }),
      useApi: () => ({ $api: { get } }),
      useI18n: () => ({ t: (key: string) => key }),
      useGlobalPermissions: () => ({ permissions: { value: { has: (key: string) => key === 'project.create' && projectCreate } } }),
      definePageMeta: () => undefined,
    },
    components: {
      PageHeader: { props: ['title'], template: '<header data-stub="page-header">{{ title }}</header>' },
      Input: { template: '<input />' },
      Textarea: { template: '<textarea />' },
      Button: { template: '<button><slot /></button>' },
      ErrorState: { template: '<div><button @click="$emit(\'retry\')">common.retry</button></div>' },
    },
    alias: {
      '~/composables/useCreateProject': { useCreateProject: () => ({ create: jest.fn() }) },
    },
  })
  return { mounted, route, replace, push, get }
}

function clickLabel(mounted: ReturnType<typeof harness>['mounted'], label: string) {
  const node = mounted.find('button').find(item => mounted.textOf(item) === label)
  ;(node?.props.onClick as (() => void) | undefined)?.()
}

function clickTextButton(mounted: ReturnType<typeof harness>['mounted'], label: string) {
  clickLabel(mounted, label)
}

async function settle() {
  await Promise.resolve()
  await nextTick()
  await Promise.resolve()
  await nextTick()
}

beforeAll(() => {
  // Pay the SFC compiler's first-use cost outside the per-test timeout.
  loadSfc(page)
}, 60000)

describe('Project wizard frame', () => {
  test('AC-1 resolved project name is passed to PageHeader', async () => {
    const { mounted } = harness()
    await nextTick()
    const header = mounted.one('[data-stub="page-header"]')
    expect(header).toBeDefined()
    if (!header) throw new Error('Expected PageHeader')
    expect(mounted.textOf(header)).toBe('Pulse')
  })

  test('AC-2 people is current', () => {
    const { mounted } = harness()
    const current = mounted.one('[aria-current="step"]')
    expect(current && mounted.textOf(current)).toBe('projects.wizard.steps.people')
    expect(current?.tag).toBe('button')
  })

  test('AC-3 ready label navigates by replacing the step query', () => {
    const { mounted, replace } = harness()
    clickLabel(mounted, 'projects.wizard.steps.ready')
    expect(replace).toHaveBeenCalledWith({ path: '/projects/new', query: { project: 'pulse', step: 'ready' } })
  })

  test('AC-4 basics label is not a button', () => {
    const { mounted } = harness()
    expect(mounted.find('button').some(item => mounted.textOf(item) === 'projects.wizard.steps.basics')).toBe(false)
  })

  test('AC-5 Continue navigates to the next step', async () => {
    const { mounted, replace } = harness()
    await settle()
    clickTextButton(mounted, 'projects.wizard.continue')
    expect(replace).toHaveBeenCalledWith({ path: '/projects/new', query: { project: 'pulse', step: 'ready' } })
  })

  test('AC-6 Finish later returns to project', async () => {
    const { mounted, push } = harness({ project: 'pulse', step: 'repos' })
    await settle()
    clickTextButton(mounted, 'projects.wizard.finishLater')
    expect(push).toHaveBeenCalledWith('/pulse')
  })

  test('AC-7 Go to project returns to project', async () => {
    const { mounted, push } = harness({ project: 'pulse', step: 'ready' })
    await settle()
    clickTextButton(mounted, 'projects.wizard.goToProject')
    expect(push).toHaveBeenCalledWith('/pulse')
  })

  test('AC-8 Ready step has no Continue button', async () => {
    const { mounted } = harness({ project: 'pulse', step: 'ready' })
    await settle()
    expect(mounted.find('button').some(item => mounted.textOf(item) === 'projects.wizard.continue')).toBe(false)
    expect(mounted.find('button').some(item => mounted.textOf(item) === 'projects.wizard.goToProject')).toBe(true)
  })

  test('AC-9 project query changes load the new slug', async () => {
    const { route, get } = harness()
    await nextTick()
    route.query = { project: 'ops', step: 'people' }
    await nextTick()
    await nextTick()
    expect(get).toHaveBeenCalledWith('/projects/ops')
  })

  test('F2 a late old project response cannot overwrite the current project title', async () => {
    const pulse = deferred<ProjectAnswer>()
    const ops = deferred<ProjectAnswer>()
    const { mounted, route } = harness({ project: 'pulse', step: 'people' }, false, false,
      path => path.endsWith('/ops') ? ops.promise : pulse.promise)
    await nextTick()
    route.query = { project: 'ops', step: 'people' }
    await nextTick()
    ops.resolve({ id: 'ops-id', name: 'Ops' })
    await settle()
    pulse.resolve({ id: 'pulse-id', name: 'Pulse' })
    await settle()
    const header = mounted.one('[data-stub="page-header"]')
    expect(header && mounted.textOf(header)).toBe('Ops')
  })

  test('F2 a late old project failure cannot fail the current project load', async () => {
    const pulse = deferred<ProjectAnswer>()
    const ops = deferred<ProjectAnswer>()
    const { mounted, route } = harness({ project: 'pulse', step: 'people' }, false, false,
      path => path.endsWith('/ops') ? ops.promise : pulse.promise)
    await nextTick()
    route.query = { project: 'ops', step: 'people' }
    await nextTick()
    ops.resolve({ id: 'ops-id', name: 'Ops' })
    await settle()
    pulse.reject(new Error('stale pulse request failed'))
    await settle()
    const header = mounted.one('[data-stub="page-header"]')
    expect(header && mounted.textOf(header)).toBe('Ops')
    expect(mounted.one('[data-testid="project-wizard-load-failed"]')).toBeUndefined()
  })

  test('a project switch does not keep the previous project id on the people step', async () => {
    const pulse = deferred<ProjectAnswer>()
    const ops = deferred<ProjectAnswer>()
    const { mounted, route } = harness({ project: 'pulse', step: 'people' }, false, false,
      path => path.endsWith('/ops') ? ops.promise : pulse.promise)
    await nextTick()
    pulse.resolve({ id: 'pulse-id', name: 'Pulse' })
    await settle()
    const panel = mounted.find('ProjectMembersPanel')
    expect(panel).toHaveLength(1)
    expect(panel[0]?.props['project-id']).toBe('pulse-id')

    route.query = { project: 'ops', step: 'people' }
    await settle()
    // Ops has not answered yet: the previous project's id must not satisfy the members gate.
    expect(mounted.find('ProjectMembersPanel')).toHaveLength(0)

    ops.resolve({ id: 'ops-id', name: 'Ops' })
    await settle()
    expect(mounted.find('ProjectMembersPanel')[0]?.props['project-id']).toBe('ops-id')
  })

  test('clearing the project query drops the resolved project name from the header', async () => {
    const { mounted, route } = harness({ project: 'pulse', step: 'people' })
    await settle()
    const header = mounted.one('[data-stub="page-header"]')
    expect(header && mounted.textOf(header)).toBe('Pulse')

    route.query = {}
    await settle()
    expect(mounted.one('[data-stub="page-header"]') && mounted.textOf(mounted.one('[data-stub="page-header"]') as never)).toBe('projects.wizard.title')
  })

  test('clearing the project query before the lookup answers never shows that name', async () => {
    const pulse = deferred<ProjectAnswer>()
    const { mounted, route } = harness({ project: 'pulse', step: 'people' }, false, false, () => pulse.promise)
    await nextTick()
    route.query = {}
    await settle()
    pulse.resolve({ id: 'pulse-id', name: 'Pulse' })
    await settle()
    const header = mounted.one('[data-stub="page-header"]')
    expect(header && mounted.textOf(header)).toBe('projects.wizard.title')
  })

  test('AC-10 rejected project lookup shows the wizard failure block', async () => {
    const { mounted } = harness({ project: 'pulse' }, false, true)
    await settle()
    expect(mounted.text()).toContain('projects.wizard.loadFailed')
    expect(mounted.one('[data-testid="project-wizard-load-failed"]')).toBeDefined()
  })

  test('AC-11 retry reads the project again', async () => {
    const { mounted, get } = harness({ project: 'pulse' }, false, true)
    await settle()
    clickTextButton(mounted, 'common.retry')
    await settle()
    expect(get).toHaveBeenCalledTimes(2)
    expect(get).toHaveBeenLastCalledWith('/projects/pulse')
  })

  test('AC-12 repos does not require global project creation permission', () => {
    const { mounted } = harness({ project: 'pulse', step: 'repos' })
    expect(mounted.text()).not.toContain('projects.wizard.noPermission')
    expect(mounted.find('button').some(item => mounted.textOf(item) === 'projects.wizard.continue')).toBe(true)
    expect(mounted.find('button').some(item => mounted.textOf(item) === 'projects.wizard.finishLater')).toBe(true)
  })

  test('AC-13 repos is current without global project creation permission', () => {
    const { mounted } = harness({ project: 'pulse', step: 'repos' })
    const current = mounted.one('[aria-current="step"]')
    expect(current && mounted.textOf(current)).toBe('projects.wizard.steps.repos')
    expect(current?.tag).toBe('button')
  })
})
