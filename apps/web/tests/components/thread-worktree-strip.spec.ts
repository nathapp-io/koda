import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { createThreadController } from '~/lib/thread-controller'
import type { ChatMessageDto, ThreadDetailDto, ThreadHandoffJob, ThreadWorktreeDto } from '~/lib/thread-types'

/**
 * thread-grow-in-place US-014: the worktree strip on the thread page.
 *
 * The strip renders one `ThreadWorktreeRow` per worktree of a thread and each row carries its own checkout state —
 * repository, branch, written-file count, PR status, stale banner and its own Publish, Discard, Plan and Run. Every
 * action addresses the row's repository (`repoId`, the FleetRepo id), never the ThreadWorktree row id, so these mounts
 * drive the real row components and a real thread controller over a fake API and assert what reached the API client.
 */

const THREAD_PATH = '/projects/web/threads/th1'

const job = (state: string): ThreadHandoffJob => ({ jobId: 'hj1', state, stateReason: null })

const worktree = (over: Partial<ThreadWorktreeDto> = {}): ThreadWorktreeDto => ({
  id: 'tw1',
  threadId: 'th1',
  repoId: 'r1',
  repo: 'acme/app',
  feature: 'f',
  baseRef: 'main',
  specPath: '.nax/features/f/spec.md',
  writtenPaths: [],
  publishedSha: null, mocksAhead: false, mockSkipReason: null, uiMockGap: null, latestSpecUiImpact: null,
  specPublished: false,
  lastWrite: null,
  stale: false,
  prUrl: null,
  prNumber: null,
  prError: null,
  prReviewJobId: null,
  prReviewError: null,
  handoff: { plan: null, run: null },
  ...over,
})

const thread = (over: Record<string, unknown> = {}): ThreadDetailDto => ({
  id: 'th1',
  // Two worktrees is a PROJECT thread: it starts with none and its agent opens one per repository.
  kind: 'PROJECT',
  mode: 'ask',
  repoId: null,
  baseRef: null,
  feature: null,
  title: 'Bundle the two repos',
  createdById: 'u1',
  runnerId: 'rn1',
  backend: { kind: 'native', model: 'gpt-5' },
  status: 'ACTIVE',
  archivedAt: null,
  skills: [],
  maxCostUsd: '5',
  costUsd: '0',
  tokens: null,
  specPath: null,
  pendingQuestion: null,
  session: null,
  lastActivityAt: '2026-10-14T00:00:00.000Z',
  createdAt: '2026-10-14T00:00:00.000Z',
  activeJob: null,
  sendRefusal: null,
  writtenPaths: [],
  publishedSha: null, mocksAhead: false, mockSkipReason: null, uiMockGap: null, latestSpecUiImpact: null,
  specPublished: false,
  lastWrite: null,
  handoff: { plan: null, run: null },
  worktrees: [worktree(), worktree({ id: 'tw2', repoId: 'r2', repo: 'acme/lib', feature: 'g' })],
  ...over,
})

/** The real strip and every real child it renders, under the contract and Nuxt auto-import names. */
function realComponents(i18n: () => { t: (key: string, named?: Record<string, unknown>) => string; te: (key: string) => boolean } = () => enI18n()): Record<string, unknown> {
  const globals = { useI18n: i18n }
  const strip = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadWorktreeStrip.vue'), globals)
  const row = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadWorktreeRow.vue'), globals)
  const actionBar = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadActionBar.vue'), globals)
  const staleBanner = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadStaleBanner.vue'), globals)
  const prStatus = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadPrStatus.vue'), globals)
  const publishDialog = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadPublishDialog.vue'), globals)
  const handoffDialog = loadSfc(webFile('components', 'fleet', 'threads', 'ThreadHandoffDialog.vue'), globals)
  const tokenList = loadSfc(webFile('components', 'fleet', 'FleetTokenListInput.vue'), globals)
  return {
    ...uiStubs,
    FleetThreadsThreadWorktreeStrip: strip,
    ThreadWorktreeStrip: strip,
    FleetThreadsThreadWorktreeRow: row,
    ThreadWorktreeRow: row,
    FleetThreadsThreadActionBar: actionBar,
    ThreadActionBar: actionBar,
    FleetThreadsThreadStaleBanner: staleBanner,
    ThreadStaleBanner: staleBanner,
    FleetThreadsThreadPrStatus: prStatus,
    ThreadPrStatus: prStatus,
    FleetThreadsThreadPublishDialog: publishDialog,
    ThreadPublishDialog: publishDialog,
    FleetThreadsThreadHandoffDialog: handoffDialog,
    ThreadHandoffDialog: handoffDialog,
    FleetTokenListInput: tokenList,
  }
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => { setImmediate(resolve) })
    await Vue.nextTick()
  }
}

interface StripMount {
  app: ReturnType<typeof mountSfc>
  post: jest.Mock
  rows: () => FakeNode[]
  row: (index: number) => FakeNode
}

/**
 * Mounts the strip over a real thread controller. The strip's four action events are wired to the controller exactly
 * as the thread page wires them, so a click in a row is observed where it lands: as the POST the API client sent.
 */
function mountStrip(over: { thread?: ThreadDetailDto; isCreator?: boolean; messages?: ChatMessageDto[] } = {}): StripMount {
  const post = jest.fn(async () => ({}))
  const controller = createThreadController({
    api: { get: jest.fn(async () => over.thread ?? thread()), post, patch: jest.fn() },
    slug: 'web',
    threadId: 'th1',
    openStream: () => ({ close: () => undefined }),
    setTimer: () => null,
    clearTimer: () => undefined,
    now: () => 0,
  })
  const app = mountSfc(webFile('components', 'fleet', 'threads', 'ThreadWorktreeStrip.vue'), {
    props: {
      thread: over.thread ?? thread(),
      messages: over.messages ?? [],
      isCreator: over.isCreator ?? true,
      slug: 'web',
      // The page's wiring: the controller takes the repository first and the rest of the payload second.
      onPublish: (payload: { repoId: string; openPr: boolean }): void => { void controller.publish(payload.repoId, payload.openPr) },
      onDiscard: (payload: { repoId: string }): void => { void controller.discard(payload.repoId) },
      onPlan: (payload: { repoId: string } & Record<string, unknown>): void => {
        const { repoId, ...body } = payload
        void controller.plan(repoId, body)
      },
      onRun: (payload: { repoId: string } & Record<string, unknown>): void => {
        const { repoId, ...body } = payload
        void controller.run(repoId, body)
      },
    },
    components: realComponents(),
    globals: { useI18n: () => enI18n(), useRoute: () => ({ params: { project: 'web', id: 'th1' } }) },
  })
  const rows = (): FakeNode[] => app.find('[data-testid="thread-worktree-row"]')
  return { app, post, rows, row: (index: number) => rows()[index] as FakeNode }
}

const click = (node: FakeNode | undefined): void => {
  if (typeof node?.props.onClick === 'function') (node.props.onClick as () => void)()
}

/** The story's fixture: a PROJECT thread with acme/app and acme/lib. */
const twoWorktrees = (): ThreadDetailDto => thread({
  worktrees: [
    worktree({
      id: 'tw1', repoId: 'r1', repo: 'acme/app', feature: 'f', writtenPaths: ['a.md', 'b.md', 'c.md'],
      specPublished: true, handoff: { plan: job('COMPLETED'), run: null },
    }),
    worktree({
      id: 'tw2', repoId: 'r2', repo: 'acme/lib', feature: 'g', writtenPaths: ['x.md', 'y.md'],
      stale: true, prUrl: 'https://github.com/acme/lib/pull/5', prNumber: 5,
    }),
  ],
})

describe('US-014 ThreadWorktreeStrip', () => {
  test('compact layout: two or more worktrees cap the strip height and scroll inside it', () => {
    const { app } = mountStrip({ thread: twoWorktrees() })
    const strip = app.one('[data-testid="thread-worktree-strip"]')
    expect(String(strip?.props.class)).toContain('overflow-y-auto')
    expect(String(strip?.props.class)).toContain('max-h-')
    app.unmount()
  })

  test('compact layout: a single worktree is not capped', () => {
    const { app } = mountStrip({ thread: thread({ worktrees: [worktree()] }) })
    const strip = app.one('[data-testid="thread-worktree-strip"]')
    expect(String(strip?.props.class)).not.toContain('overflow-y-auto')
    app.unmount()
  })

  test('compact layout: a disabled action keeps its visible reason and also shows it as its tooltip', () => {
    const { app, row } = mountStrip({ thread: thread({ worktrees: [worktree({ specPublished: false })] }) })
    const plan = app.find('[data-testid="thread-action-plan"]', row(0))[0]
    const reason = app.find('[data-testid="thread-action-plan-reason"]', row(0))[0]
    expect(reason).toBeDefined()
    expect(String(reason?.props.class)).not.toContain('sr-only')
    expect(plan?.props.title).toBe(reason && app.textOf(reason).trim())
    app.unmount()
  })

  test('compact layout: the stale banner takes its own full-width line in the row', () => {
    const { app, row } = mountStrip({ thread: twoWorktrees() })
    const stale = app.find('[data-testid="thread-stale-banner"]', row(1))[0]
    expect(stale).toBeDefined()
    expect(String(stale?.props.class)).toContain('basis-full')
    app.unmount()
  })

  test('AC-1: two worktrees render two rows showing acme/app with feat/f and acme/lib with feat/g', () => {
    const m = mountStrip({ thread: twoWorktrees() })
    const rows = m.rows()
    expect(rows).toHaveLength(2)
    expect(m.app.textOf(rows[0])).toContain('acme/app')
    expect(m.app.textOf(rows[0])).toContain('feat/f')
    expect(m.app.textOf(rows[1])).toContain('acme/lib')
    expect(m.app.textOf(rows[1])).toContain('feat/g')
    m.app.unmount()
  })

  test('AC-2: each row shows its own written-file count', () => {
    const m = mountStrip({ thread: twoWorktrees() })
    const rows = m.rows()
    expect(m.app.textOf(rows[0])).toContain('3 written files')
    expect(m.app.textOf(rows[1])).toContain('2 written files')
    m.app.unmount()
  })

  test('AC-3: clicking Publish in the acme/lib row posts publish with acme/lib repository id', async () => {
    const m = mountStrip({ thread: twoWorktrees() })
    const libRow = m.row(1)
    click(m.app.one('[data-testid="thread-action-publish"]', libRow))
    await settle()
    click(m.app.one('[data-testid="thread-publish-confirm"]', libRow))
    await settle()
    expect(m.post).toHaveBeenCalledWith(`${THREAD_PATH}/publish`, { repoId: 'r2' })
    m.app.unmount()
  })

  test('AC-4: clicking Discard in the stale acme/lib row posts discard with acme/lib repository id', async () => {
    const m = mountStrip({ thread: twoWorktrees() })
    const libRow = m.row(1)
    click(m.app.one('[data-testid="thread-stale-discard"]', libRow))
    await settle()
    click(m.app.one('[data-testid="thread-discard-confirm"]', libRow))
    await settle()
    expect(m.post).toHaveBeenCalledWith(`${THREAD_PATH}/discard`, { repoId: 'r2' })
    m.app.unmount()
  })

  test('AC-5: submitting Plan in the acme/app row posts the handoff body with acme/app repository id', async () => {
    const m = mountStrip({ thread: twoWorktrees() })
    const appRow = m.row(0)
    click(m.app.one('[data-testid="thread-action-plan"]', appRow))
    await settle()
    click(m.app.one('[data-testid="thread-handoff-submit"]', appRow))
    await settle()
    expect(m.post).toHaveBeenCalledWith(`${THREAD_PATH}/plan`, { maxCostUsd: 5, repoId: 'r1' })
    m.app.unmount()
  })

  test('AC-6: submitting Run in the acme/app row posts the handoff body with acme/app repository id', async () => {
    const m = mountStrip({ thread: twoWorktrees() })
    const appRow = m.row(0)
    click(m.app.one('[data-testid="thread-action-run"]', appRow))
    await settle()
    click(m.app.one('[data-testid="thread-handoff-submit"]', appRow))
    await settle()
    expect(m.post).toHaveBeenCalledWith(`${THREAD_PATH}/run`, { maxCostUsd: 5, bashMode: 'raw', repoId: 'r1' })
    m.app.unmount()
  })

  test('AC-7: the stale banner renders in the stale row and not in the other row', () => {
    const m = mountStrip({ thread: twoWorktrees() })
    const rows = m.rows()
    expect(m.app.find('[data-testid="thread-stale-banner"]')).toHaveLength(1)
    expect(m.app.find('[data-testid="thread-stale-banner"]', rows[0])).toHaveLength(0)
    expect(m.app.find('[data-testid="thread-stale-banner"]', rows[1])).toHaveLength(1)
    m.app.unmount()
  })

  test('AC-8: each row renders its own PR status link and number', () => {
    const m = mountStrip({
      thread: thread({
        worktrees: [
          worktree({ id: 'tw1', repoId: 'r1', repo: 'acme/app', feature: 'f', prUrl: 'https://github.com/acme/app/pull/3', prNumber: 3 }),
          worktree({ id: 'tw2', repoId: 'r2', repo: 'acme/lib', feature: 'g', prUrl: 'https://github.com/acme/lib/pull/5', prNumber: 5 }),
        ],
      }),
    })
    const rows = m.rows()
    const first = m.app.one('[data-testid="thread-pr-link"]', rows[0])
    const second = m.app.one('[data-testid="thread-pr-link"]', rows[1])
    expect(first?.props.href).toBe('https://github.com/acme/app/pull/3')
    expect(m.app.textOf(first as FakeNode)).toContain('Draft PR #3')
    expect(second?.props.href).toBe('https://github.com/acme/lib/pull/5')
    expect(m.app.textOf(second as FakeNode)).toContain('Draft PR #5')
    m.app.unmount()
  })

  test('AC-10: the publish dialog opened from a row whose worktree has a PR link shows that link', async () => {
    const m = mountStrip({
      thread: thread({
        worktrees: [worktree({ id: 'tw2', repoId: 'r2', repo: 'acme/lib', feature: 'g', writtenPaths: ['x.md'], prUrl: 'https://github.com/acme/lib/pull/8', prNumber: 8 })],
      }),
    })
    const libRow = m.row(0)
    click(m.app.one('[data-testid="thread-action-publish"]', libRow))
    await settle()
    const link = m.app.one('[data-testid="thread-publish-pr-link"]', libRow)
    expect(link).toBeDefined()
    expect(link?.props.href).toBe('https://github.com/acme/lib/pull/8')
    expect(m.app.textOf(link as FakeNode)).toContain('Draft PR #8')
    m.app.unmount()
  })

  // branch fix B6: a PROJECT worktree row offers the PR switch its dialog was hiding, so confirming Publish posts
  // that row's repository together with `openPr: true` instead of a local-only publish.
  test('B6: publishing an acme/app row of a PROJECT thread with the PR switch posts its repoId with openPr true', async () => {
    const m = mountStrip({
      thread: thread({
        mode: 'full',
        publishPrSupported: true,
        worktrees: [worktree({ id: 'tw1', repoId: 'r1', repo: 'acme/app', feature: 'f', writtenPaths: ['a.md'] })],
      }),
    })
    const appRow = m.row(0)
    click(m.app.one('[data-testid="thread-action-publish"]', appRow))
    await settle()
    const toggle = m.app.one('[data-testid="thread-publish-open-pr"]', appRow)
    expect(toggle).toBeDefined()
    const update = toggle?.props['onUpdate:checked']
    if (typeof update === 'function') (update as (value: boolean) => void)(true)
    click(m.app.one('[data-testid="thread-publish-confirm"]', appRow))
    await settle()
    expect(m.post).toHaveBeenCalledWith(`${THREAD_PATH}/publish`, { repoId: 'r1', openPr: true })
    m.app.unmount()
  })

  test('a row of a thread whose creator is not the viewer offers no actions', () => {
    const m = mountStrip({ thread: twoWorktrees(), isCreator: false })
    expect(m.rows()).toHaveLength(2)
    expect(m.app.find('[data-testid="thread-action-bar"]')).toHaveLength(0)
    m.app.unmount()
  })

  test('a worktree read without its repository falls back to its repository id', () => {
    const m = mountStrip({ thread: thread({ worktrees: [worktree({ repoId: 'r9', repo: null })] }) })
    expect(m.app.textOf(m.row(0))).toContain('r9')
    m.app.unmount()
  })
})

/**
 * worktree-cleanup US-009: the row's draft banner and its removed state.
 *
 * A live worktree the server marks `unpublished` shows a "Draft not published" banner beside the row's existing
 * Publish and Discard, unless a thread job is active — the banner is about work nobody has published, and a running
 * job is the moment it is being added to. A removed worktree (the runner reported it gone after a merged PR or the
 * idle TTL) shows why it went and offers no action at all, including the Discard its stale banner would otherwise
 * delegate.
 */
const removedWorktree = (over: Partial<ThreadWorktreeDto> = {}): ThreadWorktreeDto => worktree({
  id: 'tw1',
  repoId: 'r1',
  repo: 'owner/r1',
  feature: 'f',
  writtenPaths: ['a.ts'],
  specPublished: true,
  stale: true,
  handoff: { plan: job('COMPLETED'), run: null },
  unpublished: false,
  removedAt: '2026-10-10T00:00:00.000Z',
  removedReason: 'pr_done',
  ...over,
})

describe('US-006 worktree refusal notice', () => {
  test('AC-6: displays localized too-large refusal text with rounded KiB', () => {
    const m = mountStrip({ thread: thread({ worktrees: [worktree({ specRefusal: { reason: 'too_large', bytes: 300000, at: '2026-12-19T08:00:00.000Z' } })] }) })
    const notice = m.app.one('[data-testid="thread-worktree-spec-refused"]')
    expect(notice).toBeDefined()
    expect(m.app.textOf(notice as FakeNode)).toBe('The spec file is too large to show (293 KiB, limit 256 KiB).')
    // #702 W-L4: the notice is a status line.
    expect(notice?.props.role).toBe('status')
    m.app.unmount()
  })

  test('AC-7: renders a refusal only on the row that has one', () => {
    const m = mountStrip({ thread: thread({ worktrees: [
      worktree({ specRefusal: { reason: 'too_large', bytes: 300000, at: '2026-12-19T08:00:00.000Z' } }),
      worktree({ id: 'tw2', repoId: 'r2', repo: 'acme/lib' }),
    ] }) })
    expect(m.app.find('[data-testid="thread-worktree-spec-refused"]')).toHaveLength(1)
    expect(m.app.one('[data-testid="thread-worktree-spec-refused"]', m.row(1))).toBeUndefined()
    m.app.unmount()
  })
})

describe('worktree-cleanup US-009: the worktree row states', () => {
  test('AC-9: an unpublished worktree on an idle thread shows the Draft not published banner beside Publish and Discard', () => {
    const m = mountStrip({
      thread: thread({
        activeJob: null,
        worktrees: [worktree({ repoId: 'r1', repo: 'owner/r1', unpublished: true, stale: true, writtenPaths: ['src/a.ts'] })],
      }),
    })
    const row = m.row(0)

    const banner = m.app.one('[data-testid="thread-draft-banner"]', row)
    expect(banner).toBeDefined()
    expect(m.app.textOf(row)).toContain('Draft not published')
    // The banner adds a warning; the row's own actions stay exactly as they were.
    expect(m.app.one('[data-testid="thread-action-publish"]', row)).toBeDefined()
    expect(m.app.one('[data-testid="thread-stale-discard"]', row)).toBeDefined()
    m.app.unmount()
  })

  test('AC-10: the same unpublished row on a thread with an active job shows no draft banner', () => {
    const m = mountStrip({
      thread: thread({
        activeJob: { id: 'j1', state: 'RUNNING' },
        worktrees: [worktree({ repoId: 'r1', repo: 'owner/r1', unpublished: true, stale: true, writtenPaths: ['src/a.ts'] })],
      }),
    })
    const row = m.row(0)

    expect(m.app.textOf(row)).not.toContain('Draft not published')
    expect(m.app.one('[data-testid="thread-draft-banner"]', row)).toBeUndefined()
    // The banner is what an active job hides — not the row's ordinary eligibility.
    expect(m.app.one('[data-testid="thread-action-publish"]', row)).toBeDefined()
    m.app.unmount()
  })

  // Branch fix B5: an ordinary unpublished worktree — no stale flag — is the common case, and it must still offer
  // Discard from its own row. The stale banner was the only place Discard lived, and it needs `stale: true`.
  test('B5: an unpublished row that is not stale offers its own confirmed Discard beside Publish', async () => {
    const m = mountStrip({
      thread: thread({
        activeJob: null,
        worktrees: [worktree({ repoId: 'r1', repo: 'owner/r1', unpublished: true, stale: false, writtenPaths: ['src/a.ts'] })],
      }),
    })
    const row = m.row(0)

    expect(m.app.one('[data-testid="thread-draft-banner"]', row)).toBeDefined()
    expect(m.app.one('[data-testid="thread-action-publish"]', row)).toBeDefined()
    // No stale banner, so the draft banner carries the row's one Discard.
    expect(m.app.one('[data-testid="thread-stale-banner"]', row)).toBeUndefined()
    const discard = m.app.one('[data-testid="thread-draft-discard"]', row)
    expect(discard).toBeDefined()

    click(discard)
    await settle()
    click(m.app.one('[data-testid="thread-discard-confirm"]', row))
    await settle()
    expect(m.post).toHaveBeenCalledWith(`${THREAD_PATH}/discard`, { repoId: 'r1' })
    m.app.unmount()
  })

  test('B5: the draft banner offers no Discard to a caller who may not act, and the stale row still shows only one', () => {
    const notCreator = mountStrip({
      isCreator: false,
      thread: thread({ activeJob: null, worktrees: [worktree({ repoId: 'r1', repo: 'owner/r1', unpublished: true, stale: false })] }),
    })
    expect(notCreator.app.one('[data-testid="thread-draft-banner"]', notCreator.row(0))).toBeDefined()
    expect(notCreator.app.one('[data-testid="thread-draft-discard"]', notCreator.row(0))).toBeUndefined()
    notCreator.app.unmount()

    const stale = mountStrip({
      thread: thread({ activeJob: null, worktrees: [worktree({ repoId: 'r1', repo: 'owner/r1', unpublished: true, stale: true })] }),
    })
    // The stale banner already carries the Discard; the draft banner beside it does not add a second one.
    expect(stale.app.find('[data-testid="thread-stale-discard"]', stale.row(0))).toHaveLength(1)
    expect(stale.app.find('[data-testid="thread-draft-discard"]', stale.row(0))).toHaveLength(0)
    stale.app.unmount()
  })

  test('AC-11: a row removed after a merged PR says so and offers no Publish, Discard, Plan or Run', () => {
    const m = mountStrip({ thread: thread({ worktrees: [removedWorktree({ removedReason: 'pr_done' })] }) })
    const row = m.row(0)

    expect(m.app.textOf(row)).toContain('Removed: feature done')
    for (const testId of ['thread-action-publish', 'thread-action-plan', 'thread-action-run', 'thread-stale-discard']) {
      expect(m.app.one(`[data-testid="${testId}"]`, row)).toBeUndefined()
    }
    // The stale banner is gone with them: its Discard is one of the actions a removed row must not offer.
    expect(m.app.one('[data-testid="thread-stale-banner"]', row)).toBeUndefined()
    m.app.unmount()
  })

  test('AC-12: a row removed by the idle TTL names the TTL', () => {
    const m = mountStrip({ thread: thread({ worktrees: [removedWorktree({ removedReason: 'idle' })] }) })
    const row = m.row(0)

    expect(m.app.textOf(row)).toContain('Removed: idle 14 days')
    // #702 W-L4: the removed notice is a status line.
    expect(m.app.one('[data-testid="thread-worktree-removed"]', row)?.props.role).toBe('status')
    expect(m.app.textOf(row)).not.toContain('Removed: feature done')
    m.app.unmount()
  })

  test('a live worktree shows neither the draft banner nor a removed notice', () => {
    const m = mountStrip({ thread: thread({ worktrees: [worktree({ unpublished: false })] }) })
    const row = m.row(0)

    expect(m.app.textOf(row)).not.toContain('Draft not published')
    expect(m.app.textOf(row)).not.toContain('Removed:')
    expect(m.app.one('[data-testid="thread-action-publish"]', row)).toBeDefined()
    m.app.unmount()
  })
})

describe('mock-publish: the draft banner for a mock-only change', () => {
  const bannerText = (over: Record<string, unknown>): string => {
    const m = mountStrip({ thread: thread({ activeJob: null, worktrees: [worktree({ repoId: 'r1', repo: 'owner/r1', unpublished: true, ...over })] }) })
    const banner = m.app.one('[data-testid="thread-draft-banner"]', m.row(0))
    const text = banner ? m.app.textOf(banner) : ''
    m.app.unmount()
    return text
  }

  test('names the mock when only the mocks are ahead', () => {
    const text = bannerText({ mocksAhead: true, writtenPaths: [] })
    expect(text).toContain('Mock not published')
    expect(text).toContain('An approved mock has not been published to this repository.')
    expect(text).not.toContain('Draft not published')
  })

  test.each([
    ['there are written files', { mocksAhead: true, writtenPaths: ['src/a.ts'] }],
    ['the spec is ahead', { mocksAhead: true, writtenPaths: [], latestSpecSha256: 'a'.repeat(64) }],
  ])('keeps the draft wording when %s', (_name, over) => {
    expect(bannerText(over)).toContain('Draft not published')
  })
})

describe('mock-publish: the worktree row publishes a mock-only change', () => {
  const mountRow = (over: Record<string, unknown>) => mountStrip({
    thread: thread({ mode: 'read', activeJob: null, worktrees: [worktree({ repoId: 'r1', repo: 'owner/r1', writtenPaths: [], ...over })] }),
  })

  test('Publish is enabled beside "Mock not published"', () => {
    const m = mountRow({ unpublished: true, mocksAhead: true })
    expect(m.app.textOf(m.row(0))).toContain('Mock not published')
    expect(m.app.one('[data-testid="thread-action-publish"]', m.row(0))?.props.disabled).toBe(false)
    expect(m.app.one('[data-testid="thread-worktree-mock-skip"]', m.row(0))).toBeUndefined()
    m.app.unmount()
  })

  test.each([
    ['fetch_failed', 'The runner could not fetch the approved mocks, so they were not committed. Publish again.', false],
    ['not_committed', 'The repository ignores .nax/, so the mocks were not committed. Change the ignore rule, then publish again.', false],
    ['a_newer_reason', 'The mocks were not committed at the last publish.', true],
  ])('shows the %s skip line', (mockSkipReason, text, publishDisabled) => {
    const m = mountRow({ mockSkipReason })
    const note = m.app.one('[data-testid="thread-worktree-mock-skip"]', m.row(0))
    expect(note ? m.app.textOf(note) : '').toBe(text)
    expect(m.app.one('[data-testid="thread-action-publish"]', m.row(0))?.props.disabled).toBe(publishDisabled)
    m.app.unmount()
  })
})

describe('mock-flow-checks: the UI impact chip of a row', () => {
  const chips = (latestSpecUiImpact: unknown): string[] => {
    const { app } = mountStrip({ thread: thread({ worktrees: [worktree({ latestSpecUiImpact: latestSpecUiImpact as 'none' | null })] }) })
    const texts = app.find('[data-testid="thread-worktree-ui-impact"]').map(node => app.textOf(node))
    app.unmount()
    return texts
  }

  test.each(['changes', 'none'])('shows no chip for %s on a removed worktree', (value) => {
    const row = worktree({ latestSpecUiImpact: value as 'none' | 'changes', removedAt: '2026-12-01T00:00:00.000Z' })
    const { app } = mountStrip({ thread: thread({ worktrees: [row] }) })
    expect(app.one('[data-testid="thread-worktree-removed"]')).toBeDefined()
    expect(app.find('[data-testid="thread-worktree-ui-impact"]')).toHaveLength(0)
    app.unmount()
  })

  test.each([['changes', 'UI: changes'], ['none', 'UI: none']])('shows %s as text', (value, text) => {
    expect(chips(value)).toEqual([text])
  })

  test.each([['nothing is set', null], ['an older answer lacks the field', undefined], ['the value is newer than the page', 'maybe']])(
    'shows no chip when %s', (_name, value) => {
      expect(chips(value)).toEqual([])
    })
})
