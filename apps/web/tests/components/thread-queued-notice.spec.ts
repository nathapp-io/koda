import { describe, expect, test } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { i18nStub } from '../helpers/fleet-harness'
import type { ThreadDetailDto, ThreadSlotHolder } from '~/lib/thread-types'
import en from '../../i18n/locales/en.json'
import zh from '../../i18n/locales/zh.json'

const thread = (queuedTurn?: ThreadDetailDto['queuedTurn']): ThreadDetailDto => ({
  id: 't', kind: 'REPO', repoId: 'r', baseRef: 'main', feature: 'f', title: 'Thread', createdById: 'u',
  runnerId: null, backend: { kind: 'native' }, status: 'ACTIVE', archivedAt: null, skills: [], maxCostUsd: '5',
  costUsd: '0', tokens: null, specPath: null, pendingQuestion: null, session: null, lastActivityAt: '', createdAt: '',
  activeJob: null, writtenPaths: [], publishedSha: null, specPublished: false, lastWrite: null, preApproval: null,
  sendRefusal: null, handoff: { plan: null, run: null }, ...(queuedTurn === undefined ? {} : { queuedTurn }),
})
const reason = { runnerName: 'r1', reason: 'thread_backend' }
const queued = { jobId: 'j', queuedAt: '2026-01-01T00:00:00.000Z', verdict: 'no_fit', reasons: [reason] }

/** US-007: a slot holder as the API sends it — it always carries its creator now. */
const holder = (over: Partial<ThreadSlotHolder> = {}): ThreadSlotHolder => ({
  id: 't2', title: 'Visible thread', jobId: 'j2', turnId: 'turn1', createdById: 'u2', ...over,
})

/** A queued turn whose one runner reason lists `holders` (and the optional hidden count). */
const withHolders = (holders: ThreadSlotHolder[], hiddenHolders?: number): ThreadDetailDto['queuedTurn'] => ({
  jobId: 'j', queuedAt: '2026-01-01T00:00:00.000Z', verdict: 'no_fit',
  reasons: [{ runnerName: 'r1', reason: 'thread_capacity', holders, ...(hiddenHolders === undefined ? {} : { hiddenHolders }) }],
})

/**
 * The component's `t`: `reasonOn` interpolates as the real locale does, and any key called with params
 * renders `key(name=value,…)` so a test can read both the key and the values it was translated with.
 */
const translate = (key: string, params?: Record<string, unknown>): string => {
  if (key === 'fleet.threads.queued.reasonOn') return `${params?.runner}: ${params?.reason}`
  if (params === undefined) return key
  const named = Object.entries(params).map(([name, value]) => `${name}=${String(value)}`).join(',')
  return `${key}(${named})`
}

const mount = (value: ThreadDetailDto, options: { project?: string; canStop?: (holder: ThreadSlotHolder) => boolean; busy?: boolean } = {}) => mountSfc(webFile('components', 'fleet', 'threads', 'ThreadQueuedNotice.vue'), {
  props: {
    thread: value,
    canStop: options.canStop ?? (() => false),
    ...(options.project === undefined ? {} : { project: options.project }),
    ...(options.busy === undefined ? {} : { busy: options.busy }),
  },
  globals: { useI18n: () => ({ ...i18nStub(), t: translate }) },
})

/** How many times the hidden-holders key was rendered. */
const hiddenCount = (text: string): number => text.split('fleet.threads.queued.hiddenHolders').length - 1

describe('FleetThreadsThreadQueuedNotice', () => {
  test('AC-12, AC-13: both locales define non-empty queued verdict and misfit copy', () => {
    const threadReasons = ['thread_capacity', 'thread_backend', 'thread_modes', 'threads_disabled', 'thread_write', 'project_threads', 'workspace_threads']
    const verdicts = ['never', 'waiting_capacity', 'runners_paused', 'no_fit', 'no_runners', 'budget_paused']
    for (const locale of [en, zh]) {
      const fleet = locale.fleet as unknown as { misfit: Record<string, string>; threads: { queued: { title: string; reasonOn: string; verdict: Record<string, string> } } }
      for (const key of threadReasons) expect(fleet.misfit[key]?.trim()).not.toBe('')
      expect(fleet.threads.queued.title.trim()).not.toBe('')
      expect(fleet.threads.queued.reasonOn.trim()).not.toBe('')
      for (const verdict of verdicts) expect(fleet.threads.queued.verdict[verdict]?.trim()).not.toBe('')
    }
  })

  test('US-007 AC-12: fleet.threads.queued.hiddenHolders resolves with a {count} parameter in both locales', () => {
    for (const locale of [en, zh]) {
      const fleet = locale.fleet as unknown as { threads: { queued: Record<string, unknown> } }
      const copy = fleet.threads.queued.hiddenHolders
      expect(typeof copy).toBe('string')
      expect(String(copy).trim()).not.toBe('')
      expect(String(copy)).toContain('{count}')
    }
  })

  test('slot holder titles are visible but only a holder canStop lets the viewer interrupt a turn', () => {
    const value = thread({ ...queued, reasons: [{ runnerName: 'r1', reason: 'thread_capacity',
      holders: [holder()] }] })
    for (const options of [{}, { project: 'demo' }, { project: 'demo', canStop: () => true }]) {
      const app = mount(value, options)
      expect(app.text()).toContain('Visible thread')
      expect(app.find('button')).toHaveLength(options.canStop === undefined ? 0 : 1)
      app.unmount()
    }
  })

  test('US-007 AC-1: renders a Start now button for a holder with a turnId whose canStop returns true, with or without a project slug', () => {
    const value = thread(withHolders([holder()]))
    // The predicate, not the project slug, is what offers the button: a workspace thread has no project.
    for (const project of [undefined, 'demo']) {
      const app = mount(value, { ...(project === undefined ? {} : { project }), canStop: h => h.id === 't2' })
      const buttons = app.find('button')
      expect(buttons).toHaveLength(1)
      const button = buttons[0]
      expect(app.textOf(button)).toContain('fleet.threads.queued.startNow')
      expect(button?.props['aria-label']).toBe('fleet.threads.queued.startFor(title=Visible thread)')
      app.unmount()
    }
  })

  test('US-007 AC-2: renders no Start now button for a holder whose canStop returns false', () => {
    // One allowed holder as the control: the single button proves the refused one rendered none of its own.
    const value = thread(withHolders([holder({ id: 't2', jobId: 'j2', title: 'Allowed' }), holder({ id: 't3', jobId: 'j3', title: 'Refused' })]))
    const asked: string[] = []
    const app = mount(value, {
      project: 'demo',
      canStop: (h) => { asked.push(h.id); return h.id === 't2' },
    })

    expect(app.find('button')).toHaveLength(1)
    // The predicate answers for each listed holder, so a false one is a decision rather than a skipped check.
    expect(asked.sort()).toEqual(['t2', 't3'])
    // The refused holder's row is still listed; only its button is gone.
    expect(app.text()).toContain('Refused')
    app.unmount()
  })

  test('US-007 AC-3: renders no Start now button for a holder without a turnId, even when canStop returns true', () => {
    const noTurn = holder({ id: 't4', jobId: 'j4', title: 'No turn' })
    delete noTurn.turnId
    const value = thread(withHolders([noTurn, holder({ id: 't2', jobId: 'j2', title: 'With turn' })]))
    const app = mount(value, { project: 'demo', canStop: () => true })

    expect(app.find('button')).toHaveLength(1)
    expect(app.textOf(app.find('button')[0])).toContain('fleet.threads.queued.startNow')
    expect(app.text()).toContain('No turn')
    app.unmount()
  })

  test('US-007 AC-4: a reason with hiddenHolders: 2 translates fleet.threads.queued.hiddenHolders with { count: 2 }', () => {
    const app = mount(thread(withHolders([holder()], 2)), { canStop: () => false })

    expect(app.text()).toContain('fleet.threads.queued.hiddenHolders(count=2)')
    app.unmount()
  })

  test('US-007 AC-5: a reason with hiddenHolders: 0 renders no hidden-holders text', () => {
    // One reason with a hidden count and one with none: only the first may render the text.
    const value: ThreadDetailDto['queuedTurn'] = {
      jobId: 'j', queuedAt: '2026-01-01T00:00:00.000Z', verdict: 'no_fit',
      reasons: [
        { runnerName: 'r1', reason: 'thread_capacity', holders: [holder()], hiddenHolders: 2 },
        { runnerName: 'r2', reason: 'thread_capacity', holders: [holder({ id: 't3', jobId: 'j3' })], hiddenHolders: 0 },
      ],
    }
    const app = mount(thread(value), { canStop: () => false })

    expect(hiddenCount(app.text())).toBe(1)
    expect(app.text()).toContain('fleet.threads.queued.hiddenHolders(count=2)')
    app.unmount()
  })

  test('AC-1: renders nothing when queuedTurn is null', () => {
    const app = mount(thread(null))
    expect(app.one('[data-testid="thread-queued-notice"]')).toBeUndefined()
    app.unmount()
  })
  test('AC-2: renders nothing when queuedTurn is absent', () => {
    const app = mount(thread())
    expect(app.one('[data-testid="thread-queued-notice"]')).toBeUndefined()
    app.unmount()
  })
  test('AC-3..5: localizes title, verdict and one interpolation-safe reason per runner', () => {
    const app = mount(thread(queued))
    const notice = app.one('[data-testid="thread-queued-notice"]')
    expect(notice?.props.role).toBe('status')
    expect(app.text()).toContain('fleet.threads.queued.title')
    expect(app.text()).toContain('fleet.threads.queued.verdict.no_fit')
    const items = app.find('li')
    expect(items).toHaveLength(1)
    const firstItem = items[0]
    expect(firstItem).toBeDefined()
    expect(firstItem === undefined ? '' : app.textOf(firstItem)).toContain('r1')
    expect(firstItem === undefined ? '' : app.textOf(firstItem)).toContain('fleet.misfit.thread_backend')
    app.unmount()
  })
})
