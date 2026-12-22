import { describe, test, expect, jest } from '@jest/globals'
import * as Vue from 'vue'
import { ref, computed } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { uiStubs, enI18n } from '../helpers/fleet-harness'
import type { HomeSnapshot } from '../../lib/home-types'

const indexPage = webFile('pages', 'index.vue')

/** Minimal Nuxt useAsyncData: resolves data/pending/error from the fetch result, with a working refresh. */
function useAsyncDataStub<T>(run: () => Promise<T>) {
  const data = ref<T | null>(null)
  const pending = ref(true)
  const error = ref<unknown>(null)
  const load = (result: Promise<T>) => {
    pending.value = true
    error.value = null
    result.then(
      (value) => { data.value = value; pending.value = false },
      (err) => { error.value = err; pending.value = false },
    )
  }
  load(run())
  return { data, pending, error, refresh: () => load(run()) }
}

/** Captures the props the page hands each home section; the sections themselves have component tests. */
function sectionStub(tag: string, prop: string, seen: Array<Record<string, unknown>>) {
  return {
    name: `Stub${tag}`,
    props: [prop, 'now'],
    emits: ['dismissed'],
    setup(props: Record<string, unknown>, { emit }: { emit: (event: string) => void }) {
      seen.push({ stub: tag, ...props, dismiss: () => emit('dismissed') })
      return () => Vue.h('x-stub-stub', { 'data-stub': tag })
    },
  }
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => { setImmediate(resolve) })
    await Vue.nextTick()
  }
}

const snapshot: HomeSnapshot = {
  generatedAt: '2026-10-06T12:00:00Z',
  needsYou: {
    tickets: [], ticketsTotal: 2,
    approvals: [], approvalsTotal: 1,
    jobs: [], jobsTotal: 0,
  },
  projects: [{
    id: 'p1', name: 'Acme', key: 'ACME', slug: 'acme', description: null, openTickets: 2, attentionJobs: 1,
  }],
  activity: [],
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

function mountPage(getResult: Promise<HomeSnapshot> | (() => Promise<HomeSnapshot>), canCreate = true) {
  const seen: Array<Record<string, unknown>> = []
  const get = jest.fn(async () => typeof getResult === 'function' ? getResult() : getResult)
  const navigateTo = jest.fn()
  const app = mountSfc(indexPage, {
    components: {
      ...uiStubs,
      EmptyState: { props: ['message'], setup: (props: { message: string }, { slots }: { slots: Record<string, (() => unknown) | undefined> }) => () => Vue.h('x-stub-stub', { 'data-stub': 'empty-state', message: props.message }, [props.message, ...(slots.action?.() as never[] ?? [])]) },
      HomeNeedsYou: sectionStub('home-needs-you', 'needsYou', seen),
      HomeProjectList: sectionStub('home-projects', 'projects', seen),
      HomeActivityList: sectionStub('home-activity', 'activity', seen),
    },
    globals: {
      ref, computed,
      onMounted: Vue.onMounted,
      onBeforeUnmount: Vue.onBeforeUnmount,
      definePageMeta: () => undefined,
      useI18n: () => enI18n(),
      useGlobalPermissions: () => ({ permissions: { value: { has: (key: string) => key === 'project.create' && canCreate } } }),
      navigateTo,
      useApi: () => ({ $api: { get } }),
      useAsyncData: (_key: string, run: () => Promise<HomeSnapshot>) => useAsyncDataStub(run),
    },
  })
  return { app, seen, get, navigateTo }
}

describe('home dashboard page', () => {
  test('fetches GET /home once and hands each section its slice', async () => {
    const { app, seen, get } = mountPage(Promise.resolve(snapshot))
    await settle()
    expect(get).toHaveBeenCalledWith('/home')
    const byStub = new Map(seen.map((s) => [s.stub, s]))
    expect(byStub.get('home-needs-you')?.needsYou).toEqual(snapshot.needsYou)
    expect(byStub.get('home-projects')?.projects).toEqual(snapshot.projects)
    expect(byStub.get('home-activity')?.activity).toEqual(snapshot.activity)
    expect(byStub.get('home-needs-you')?.now).toBeInstanceOf(Date)
    const buttons = app.find('[data-stub="button"]')
    expect(buttons.some((b) => app.textOf(b).includes('New Project'))).toBe(true)
    app.unmount()
  })

  test('AC-8/15: dismissed refreshes /home and preserves existing job rows while reload is pending', async () => {
    const rowSnapshot: HomeSnapshot = {
      ...snapshot,
      needsYou: {
        ...snapshot.needsYou,
        jobs: [{
          id: 'job-retained', projectId: 'p1', projectSlug: 'acme', feature: 'feat-row', threadTitle: null,
          command: 'RUN', state: 'FAILED', stateReason: null, pendingApprovals: 0, costSpentUsd: '0',
          resultPrUrl: null, queuedAt: '2026-10-06T09:00:00Z', finishedAt: '2026-10-06T10:00:00Z',
          reason: 'failed', canDismiss: true,
        }],
        jobsTotal: 1,
      },
    }
    const reloading = deferred<HomeSnapshot>()
    let requestCount = 0
    const { app, seen, get } = mountPage(() => ++requestCount === 1 ? Promise.resolve(rowSnapshot) : reloading.promise)
    await settle()
    const homeSection = seen.find(item => item.stub === 'home-needs-you')
    ;(homeSection?.dismiss as (() => void) | undefined)?.()
    expect(get).toHaveBeenCalledTimes(2)
    await Vue.nextTick()
    expect(app.one('[data-stub="home-needs-you"]')).toBeDefined()
    expect(app.one('[data-stub="loading-state"]')).toBeUndefined()
    const latestHomeSection = seen.filter(item => item.stub === 'home-needs-you').at(-1)
    expect((latestHomeSection?.needsYou as HomeSnapshot['needsYou']).jobs.map(job => job.id)).toEqual(['job-retained'])
    reloading.resolve(rowSnapshot)
    await settle()
    app.unmount()
  })

  test('a new workspace collapses to one primary Create project action', async () => {
    const { app } = mountPage(Promise.resolve({ ...snapshot, projects: [] }))
    await settle()
    expect(app.one('[data-stub="empty-state"]')).toBeDefined()
    expect(app.find('[data-stub="home-needs-you"]')).toEqual([])
    expect(app.one('[data-stub="empty-state"]')?.props.message).toBe('Create your first project to get started')
    app.unmount()
  })

  test('AC-9 page-header New Project navigates to the wizard when globally permitted', async () => {
    const { app, navigateTo } = mountPage(Promise.resolve(snapshot))
    await settle()
    const button = app.find('[data-stub="button"]').find((item) => app.textOf(item).includes('New Project'))
    ;(button?.props.onClick as (() => void) | undefined)?.()
    expect(navigateTo).toHaveBeenCalledWith('/projects/new')
    app.unmount()
  })

  test('AC-10 empty-workspace New Project navigates to the wizard when globally permitted', async () => {
    const { app, navigateTo } = mountPage(Promise.resolve({ ...snapshot, projects: [] }))
    await settle()
    const empty = app.one('[data-stub="empty-state"]')
    const button = app.find('[data-stub="button"]', empty).find((item) => app.textOf(item).includes('New Project'))
    ;(button?.props.onClick as (() => void) | undefined)?.()
    expect(navigateTo).toHaveBeenCalledWith('/projects/new')
    app.unmount()
  })

  test('AC-11 global permission absence hides the page-header New Project button', async () => {
    const { app } = mountPage(Promise.resolve(snapshot), false)
    await settle()
    expect(app.find('[data-stub="button"]').some((item) => app.textOf(item).includes('New Project'))).toBe(false)
    app.unmount()
  })

  test('AC-12 global permission absence hides the EmptyState New Project button', async () => {
    const { app } = mountPage(Promise.resolve({ ...snapshot, projects: [] }), false)
    await settle()
    expect(app.find('[data-stub="button"]').some((item) => app.textOf(item).includes('New Project'))).toBe(false)
    app.unmount()
  })

  test('pending renders the loading state and an error renders retry', async () => {
    const { app: loadingApp } = mountPage(new Promise<HomeSnapshot>(() => undefined))
    await settle()
    expect(loadingApp.one('[data-stub="loading-state"]')).toBeDefined()
    loadingApp.unmount()

    const seen: Array<Record<string, unknown>> = []
    const get = jest.fn(async () => Promise.reject(new Error('boom')))
    const app = mountSfc(indexPage, {
      components: {
        ...uiStubs,
        HomeNeedsYou: sectionStub('home-needs-you', 'needsYou', seen),
        HomeProjectList: sectionStub('home-projects', 'projects', seen),
        HomeActivityList: sectionStub('home-activity', 'activity', seen),
      },
      globals: {
        ref, computed,
        onMounted: Vue.onMounted,
        onBeforeUnmount: Vue.onBeforeUnmount,
        definePageMeta: () => undefined,
        useI18n: () => enI18n(),
        useGlobalPermissions: () => ({ permissions: { value: { has: (key: string) => key === 'project.create' } } }),
        navigateTo: jest.fn(),
        useApi: () => ({ $api: { get } }),
        useAsyncData: (_key: string, run: () => Promise<HomeSnapshot>) => useAsyncDataStub(run),
      },
    })
    await settle()
    expect(app.one('[data-stub="error-state"]')).toBeDefined()
    app.unmount()
  })
})
