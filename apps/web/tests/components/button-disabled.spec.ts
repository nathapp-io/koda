import { describe, expect, test } from '@jest/globals'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import { i18nStub, uiStubs } from '../helpers/fleet-harness'
import type { ThreadDetailDto, ThreadWorktreeDto } from '~/lib/thread-types'

const Button = loadSfc(webFile('components', 'ui', 'button', 'Button.vue'))

const thread = (over: Record<string, unknown> = {}): ThreadDetailDto => ({
  id: 't', repoId: 'r', baseRef: 'main', feature: 'f', title: 'title', createdById: 'u', runnerId: 'r',
  backend: { kind: 'native', model: 'x' }, status: 'ACTIVE', archivedAt: null, skills: [], maxCostUsd: '5',
  costUsd: '0', tokens: null, specPath: 'spec.md', pendingQuestion: null, session: null, lastActivityAt: '',
  createdAt: '', activeJob: null, sendRefusal: null, handoff: { plan: null, run: null }, ...over,
})

// thread-grow-in-place US-014: the bar takes the worktree row it acts on, which carries the written paths it counts.
const worktree = (over: Record<string, unknown> = {}): ThreadWorktreeDto => ({
  id: 'tw1', threadId: 't', repoId: 'r1', repo: 'acme/app', feature: 'f', baseRef: 'main', specPath: 'spec.md',
  writtenPaths: ['a.md'], publishedSha: null, mocksAhead: false, mockSkipReason: null, uiMockGap: null, latestSpecUiImpact: null, specPublished: true, lastWrite: null, stale: false, prUrl: null,
  prNumber: null, prError: null, prReviewJobId: null, prReviewError: null, handoff: { plan: null, run: null }, ...over,
})

const mountButton = (variant: string) => mountSfc(webFile('components', 'ui', 'button', 'Button.vue'), {
  props: { variant, disabled: true },
})

const mountActionBar = (value: ThreadDetailDto, worktreeOver: Record<string, unknown> = {}) => mountSfc(webFile('components', 'fleet', 'threads', 'ThreadActionBar.vue'), {
  props: { thread: value, worktree: worktree(worktreeOver), messages: [], isCreator: true },
  components: {
    ...uiStubs,
    Button,
    FleetThreadsThreadPublishDialog: { template: '<div />' },
    FleetThreadsThreadHandoffDialog: { template: '<div />' },
  },
  globals: { useI18n: () => i18nStub() },
})

describe('disabled button styling and thread action reasons', () => {
  test('AC-1 default disabled button has muted disabled classes instead of opacity', () => {
    const app = mountButton('default')
    const classes = String(app.one('button')?.props.class)
    expect(classes).toContain('disabled:bg-muted')
    expect(classes).toContain('disabled:text-muted-foreground')
    expect(classes).toContain('disabled:opacity-100')
    expect(classes).not.toContain('disabled:opacity-50')
    app.unmount()
  })

  test('AC-2 destructive disabled button has muted disabled classes', () => {
    const app = mountButton('destructive')
    const classes = String(app.one('button')?.props.class)
    expect(classes).toContain('disabled:bg-muted')
    expect(classes).toContain('disabled:text-muted-foreground')
    expect(classes).toContain('disabled:opacity-100')
    app.unmount()
  })

  test('AC-3 outline disabled button retains half opacity without muted fill', () => {
    const app = mountButton('outline')
    const classes = String(app.one('button')?.props.class)
    expect(classes).toContain('disabled:opacity-50')
    expect(classes).not.toContain('disabled:bg-muted')
    app.unmount()
  })

  test('AC-4 blocked Publish reason is a paragraph under its button in the same flex column', () => {
    const app = mountActionBar(thread(), { writtenPaths: [] })
    const button = app.one('[data-testid="thread-action-publish"]')
    const reason = app.one('[data-testid="thread-action-publish-reason"]')
    expect(reason?.tag).toBe('p')
    expect(String(reason?.props.class).split(/\s+/)).toEqual(expect.arrayContaining(['text-xs', 'text-muted-foreground']))
    expect(button?.parent).toBe(reason?.parent)
    const wrapper = button?.parent
    expect(wrapper).toBeDefined()
    if (wrapper === undefined || button === undefined || reason === undefined) {
      throw new Error('Expected blocked Publish button and reason to share a wrapper')
    }
    expect(wrapper.props.class).toContain('flex-col')
    expect(wrapper.children.indexOf(button)).toBeLessThan(wrapper.children.indexOf(reason))
    app.unmount()
  })

  test('AC-5 blocked Publish button describes its reason by id', () => {
    const app = mountActionBar(thread(), { writtenPaths: [] })
    const button = app.one('[data-testid="thread-action-publish"]')
    const reason = app.one('[data-testid="thread-action-publish-reason"]')
    expect(reason?.props.id).toBe('thread-action-publish-reason')
    expect(button?.props['aria-describedby']).toBe('thread-action-publish-reason')
    app.unmount()
  })

  test('AC-6 ask-mode Publish has no described-by when it has no reason', () => {
    const app = mountActionBar(thread({ mode: 'ask' }), { writtenPaths: [] })
    const button = app.one('[data-testid="thread-action-publish"]')
    expect(button?.props.disabled).toBe(false)
    expect(button?.props['aria-describedby']).toBeUndefined()
    expect(app.one('[data-testid="thread-action-publish-reason"]')).toBeUndefined()
    app.unmount()
  })
})
