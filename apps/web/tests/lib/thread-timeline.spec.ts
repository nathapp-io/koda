import { describe, expect, test } from '@jest/globals'
import {
  buildThreadTimeline,
  commitHref,
  safePrHref,
  workflowOutcomeKey,
  writeMarkerView,
} from '~/lib/thread-timeline'
import type { HandoffJobs, ThreadTimelineEntry } from '~/lib/thread-timeline'
import type { FleetJobDto } from '~/lib/fleet-types'
import type { ChatMessageDto, ThreadDetailDto, ThreadWorktreeDto, ThreadWriteResult } from '~/lib/thread-types'

/**
 * US-004 AC1-AC7: the pure timeline builder and the write-marker view.
 *
 * Anchored markers (a write at `write.at`, a job at `job.queuedAt`) go before the first message
 * created strictly later than the anchor; unanchored markers go after every message.
 */

const at = (hhmm: string): string => `2026-10-14T${hhmm}:00.000Z`

const message = (id: string, createdAt: string): ChatMessageDto => ({
  id,
  seq: 1,
  jobId: null,
  turnId: null,
  role: 'user',
  authorUserId: 'u1',
  clientMessageId: null,
  content: id,
  toolSummary: null,
  status: 'complete',
  errorReason: null,
  usage: null,
  costUsd: null,
  costSource: null,
  createdAt,
})

const thread = (over: Record<string, unknown> = {}): ThreadDetailDto => ({
  id: 'th1',
  repoId: 'r1',
  baseRef: 'main',
  feature: 'add-auth',
  title: 'Auth spec',
  createdById: 'u1',
  runnerId: 'r1',
  backend: { kind: 'native', model: 'gpt-5' },
  status: 'ACTIVE',
  archivedAt: null,
  skills: [],
  maxCostUsd: '5',
  costUsd: '0',
  tokens: null,
  specPath: '.nax/features/add-auth/prd.json',
  pendingQuestion: null,
  session: null,
  lastActivityAt: at('00:00'),
  createdAt: at('00:00'),
  activeJob: null,
  sendRefusal: null,
  handoff: { plan: null, run: null },
  ...over,
})

/**
 * thread-grow-in-place US-015: a thread's last Publish or Discard is its worktree's, so these tests hand the write to
 * the worktree row (a REPO thread carries exactly one).
 */
const worktree = (over: Partial<ThreadWorktreeDto> = {}): ThreadWorktreeDto => ({
  id: 'tw1',
  threadId: 'th1',
  repoId: 'r1',
  repo: 'acme/app',
  feature: 'add-auth',
  baseRef: 'main',
  specPath: '.nax/features/add-auth/spec.md',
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

/** A REPO thread whose one worktree last wrote `lastWrite`. */
const threadWithWrite = (lastWrite: ThreadWriteResult, over: Record<string, unknown> = {}): ThreadDetailDto =>
  thread({ worktrees: [worktree({ lastWrite, ...(over.handoff ? { handoff: over.handoff as ThreadWorktreeDto['handoff'] } : {}) })], ...over })

const job = (over: Partial<FleetJobDto> = {}): FleetJobDto => ({
  id: 'p1',
  projectId: 'p',
  repoId: 'r1',
  ref: 'feat/add-auth',
  command: 'PLAN',
  feature: 'add-auth',
  planFrom: null,
  profiles: [],
  maxCostUsd: '5',
  bashMode: 'raw',
  approvalTimeoutSec: 600,
  pendingApprovals: 0,
  selectorLabels: [],
  pinnedRunnerId: null,
  runnerId: null,
  leaseEpoch: 0,
  state: 'COMPLETED',
  stateReason: null,
  requestedById: 'u1',
  queuedAt: at('10:06'),
  assignedAt: null,
  startedAt: null,
  finishedAt: null,
  cancelRequestedAt: null,
  naxRunId: null,
  naxLogRunId: null,
  naxCostRunId: null,
  progress: null,
  currentStoryId: null,
  currentPhase: null,
  costSpentUsd: '0.1200',
  lastHeartbeatAt: null,
  finishResult: null,
  escalationReason: null,
  exitCode: null,
  resultBranch: null,
  resultSha: null,
  resultPrUrl: null,
  wipPush: null,
  stories: null,
  storiesTruncated: false,
  postRun: null,
  scheduleId: null,
  coalescedCount: 0,
  workflow: null,
  ...over,
})

const NO_JOBS: HandoffJobs = { plan: null, run: null }

const kinds = (entries: ThreadTimelineEntry[]): string[] => entries.map(entry => entry.kind)

describe('US-004 AC1-AC7: buildThreadTimeline and writeMarkerView', () => {
  test('opening a second worktree preserves PLAN cards and shows subsequent RUN detail cards', () => {
    const plan = { jobId: 'p1', state: 'COMPLETED', stateReason: null }
    const run = { jobId: 'r2', state: 'RUNNING', stateReason: null }
    const first = worktree({ handoff: { plan, run: null } })
    const second = worktree({ id: 'tw2', repoId: 'r2' })
    const p1 = job()
    const r2 = job({ id: 'r2', repoId: 'r2', command: 'RUN' })
    const jobs = { plan: null, run: null, byId: { p1, r2 } }
    const cards = (worktrees: ThreadWorktreeDto[]) => buildThreadTimeline([], thread({
      kind: 'PROJECT', handoff: { plan: null, run: null }, worktrees,
    }), jobs).filter(entry => entry.kind === 'job')
    expect(cards([first]).map(entry => entry.job)).toEqual([p1])
    expect(cards([first, second]).map(entry => entry.job)).toEqual([p1])
    expect(cards([first, { ...second, handoff: { plan: null, run } }]).map(entry => entry.job)).toEqual([p1, r2])
    expect(new Set(cards([first, { ...second, handoff: { plan: null, run } }]).map(entry => entry.key)).size).toBe(2)
  })
  test('AC-1: buildThreadTimeline of messages created at 10:00 and 10:05 and a thread whose lastWrite is a published result at 10:02 returns entries whose kinds are [message, write, message]', () => {
    const write: ThreadWriteResult = { kind: 'published', jobId: 'w1', at: at('10:02'), sha: 'abcdef1', paths: ['a.md'], ignored: [] }
    const entries = buildThreadTimeline(
      [message('m1', at('10:00')), message('m2', at('10:05'))],
      threadWithWrite(write),
      NO_JOBS,
    )

    expect(kinds(entries)).toEqual(['message', 'write', 'message'])
  })

  test('AC-2: buildThreadTimeline of messages created at 10:00 and 10:05, a thread whose handoff.plan.jobId is p1, and jobs.plan with id p1 and queuedAt 10:06 returns entries whose kinds are [message, message, job]', () => {
    const entries = buildThreadTimeline(
      [message('m1', at('10:00')), message('m2', at('10:05'))],
      thread({ handoff: { plan: { jobId: 'p1', state: 'COMPLETED', stateReason: null }, run: null } }),
      { plan: job({ id: 'p1', queuedAt: at('10:06') }), run: null },
    )

    expect(kinds(entries)).toEqual(['message', 'message', 'job'])
  })

  test('AC-3: buildThreadTimeline of a thread whose handoff.run.jobId is r1 and jobs.run null returns a last entry with kind job, command RUN and job null', () => {
    const entries = buildThreadTimeline(
      [message('m1', at('10:00'))],
      thread({ handoff: { plan: null, run: { jobId: 'r1', state: 'RUNNING', stateReason: null } } }),
      NO_JOBS,
    )

    const last = entries[entries.length - 1]
    expect(last.kind).toBe('job')
    expect(last.kind === 'job' && last.command).toBe('RUN')
    expect(last.kind === 'job' && last.job).toBeNull()
  })

  test('AC-4: buildThreadTimeline of a thread whose handoff.plan.jobId is p2 and jobs.plan with id p1 returns the PLAN entry with job null', () => {
    const entries = buildThreadTimeline(
      [],
      thread({ handoff: { plan: { jobId: 'p2', state: 'RUNNING', stateReason: null }, run: null } }),
      { plan: job({ id: 'p1' }), run: null },
    )

    const plan = entries.find(entry => entry.kind === 'job' && entry.command === 'PLAN')
    expect(plan).toBeDefined()
    expect(plan && plan.kind === 'job' && plan.job).toBeNull()
  })

  test('AC-5: writeMarkerView of a published result with sha abcdef1234567, paths [a.md, b.md] and no ignored paths returns key fleet.threads.handoff.marker.published and params { sha: abcdef1, count: 2 }', () => {
    const view = writeMarkerView({
      kind: 'published',
      jobId: 'w1',
      at: at('10:02'),
      sha: 'abcdef1234567',
      paths: ['a.md', 'b.md'],
      ignored: [],
    })

    expect(view.key).toBe('fleet.threads.handoff.marker.published')
    expect(view.params).toEqual({ sha: 'abcdef1', count: 2 })
    expect(view.paths).toEqual(['a.md', 'b.md'])
    expect(view.ignored).toEqual([])
  })

  test('AC-6: writeMarkerView of a publish_failed result with reason branch_moved returns key fleet.threads.handoff.marker.publishFailedBranchMoved', () => {
    const view = writeMarkerView({ kind: 'publish_failed', jobId: 'w1', at: at('10:02'), reason: 'branch_moved' })

    expect(view.key).toBe('fleet.threads.handoff.marker.publishFailedBranchMoved')
    expect(view.params).toEqual({})
    expect(view.paths).toEqual([])
    expect(view.ignored).toEqual([])
  })

  test('AC-7: writeMarkerView of a publish_failed result with reason repo_busy returns key fleet.threads.handoff.marker.publishFailed and params { reason: repo_busy }', () => {
    const view = writeMarkerView({ kind: 'publish_failed', jobId: 'w1', at: at('10:02'), reason: 'repo_busy' })

    expect(view.key).toBe('fleet.threads.handoff.marker.publishFailed')
    expect(view.params).toEqual({ reason: 'repo_busy' })
  })
})

describe('buildThreadTimeline keys, anchors and order', () => {
  test('a message keeps its id as key, a write is keyed write:<repoId>:<jobId>, a job is keyed job:<jobId>', () => {
    const entries = buildThreadTimeline(
      [message('m1', at('10:00'))],
      threadWithWrite(
        { kind: 'discarded', jobId: 'w9', at: at('10:02'), sha: 'abc1234' },
        { handoff: { plan: { jobId: 'p1', state: 'COMPLETED', stateReason: null }, run: null } },
      ),
      { plan: job({ id: 'p1' }), run: null },
    )

    expect(entries.map(entry => entry.key)).toEqual(['m1', 'write:r1:w9', 'job:p1'])
  })

  // branch fix B7: two worktrees can publish on one turn of a SESSION, so both carry the same `lastWrite.jobId`;
  // the worktree's repository in the key keeps their entries distinct for Vue.
  test('B7: two worktrees whose writes share one job id get distinct keys', () => {
    const shared: ThreadWriteResult = { kind: 'published', jobId: 'same-turn', at: at('10:02'), sha: 'abc1234', paths: ['a.md'], ignored: [] }
    const entries = buildThreadTimeline(
      [message('m1', at('10:00'))],
      thread({
        worktrees: [
          worktree({ id: 'tw1', repoId: 'r1', lastWrite: shared }),
          worktree({ id: 'tw2', repoId: 'r2', repo: 'acme/lib', feature: 'g', lastWrite: shared }),
        ],
      }),
      NO_JOBS,
    )

    const writes = entries.filter(entry => entry.kind === 'write')
    expect(writes.map(entry => entry.key)).toEqual(['write:r1:same-turn', 'write:r2:same-turn'])
    expect(new Set(writes.map(entry => entry.key)).size).toBe(2)
  })

  test('a write with no later message goes after every message', () => {
    const entries = buildThreadTimeline(
      [message('m1', at('10:00')), message('m2', at('10:05'))],
      threadWithWrite({ kind: 'discarded', jobId: 'w1', at: at('10:09'), sha: 'abc1234' }),
      NO_JOBS,
    )

    expect(kinds(entries)).toEqual(['message', 'message', 'write'])
  })

  test('markers at the same position are ordered by anchor ascending, then write before PLAN before RUN', () => {
    const entries = buildThreadTimeline(
      [message('m1', at('10:00')), message('m2', at('10:05'))],
      threadWithWrite(
        { kind: 'discarded', jobId: 'w1', at: at('10:01'), sha: 'abc1234' },
        {
          handoff: {
            plan: { jobId: 'p1', state: 'COMPLETED', stateReason: null },
            run: { jobId: 'r1', state: 'RUNNING', stateReason: null },
          },
        },
      ),
      { plan: job({ id: 'p1', queuedAt: at('10:01') }), run: job({ id: 'r1', command: 'RUN', queuedAt: at('10:01') }) },
    )

    expect(entries.map(entry => entry.key)).toEqual(['m1', 'write:r1:w1', 'job:p1', 'job:r1', 'm2'])
  })

  test('a PLAN anchored earlier than the write sorts before it at the same position', () => {
    const entries = buildThreadTimeline(
      [message('m1', at('10:00')), message('m2', at('10:05'))],
      threadWithWrite(
        { kind: 'discarded', jobId: 'w1', at: at('10:03'), sha: 'abc1234' },
        { handoff: { plan: { jobId: 'p1', state: 'COMPLETED', stateReason: null }, run: null } },
      ),
      { plan: job({ id: 'p1', queuedAt: at('10:01') }), run: null },
    )

    expect(entries.map(entry => entry.key)).toEqual(['m1', 'job:p1', 'write:r1:w1', 'm2'])
  })

  test('an unanchored RUN goes after every message, even after a write anchored in the middle', () => {
    const entries = buildThreadTimeline(
      [message('m1', at('10:00')), message('m2', at('10:05'))],
      threadWithWrite(
        { kind: 'discarded', jobId: 'w1', at: at('10:02'), sha: 'abc1234' },
        { handoff: { plan: null, run: { jobId: 'r1', state: 'QUEUED', stateReason: null } } },
      ),
      NO_JOBS,
    )

    expect(entries.map(entry => entry.key)).toEqual(['m1', 'write:r1:w1', 'm2', 'job:r1'])
  })

  test('a thread with no lastWrite and no handoff yields only the messages in their given order', () => {
    const entries = buildThreadTimeline([message('m1', at('10:05')), message('m2', at('10:00'))], thread(), NO_JOBS)

    expect(entries.map(entry => entry.key)).toEqual(['m1', 'm2'])
  })

  test('a job whose queuedAt cannot be parsed has no anchor and goes after every message', () => {
    const entries = buildThreadTimeline(
      [message('m1', at('10:00'))],
      thread({ handoff: { plan: { jobId: 'p1', state: 'COMPLETED', stateReason: null }, run: null } }),
      { plan: job({ id: 'p1', queuedAt: 'not-a-date' }), run: null },
    )

    expect(entries.map(entry => entry.key)).toEqual(['m1', 'job:p1'])
  })
})

describe('writeMarkerView for every write kind', () => {
  test('published with ignored paths carries them through', () => {
    const view = writeMarkerView({
      kind: 'published',
      jobId: 'w1',
      at: at('10:02'),
      sha: 'abcdef1234567',
      paths: ['a.md'],
      ignored: ['node_modules/x.md'],
    })

    expect(view.paths).toEqual(['a.md'])
    expect(view.ignored).toEqual(['node_modules/x.md'])
  })

  test('discarded returns the discarded key with the short sha', () => {
    const view = writeMarkerView({ kind: 'discarded', jobId: 'w1', at: at('10:02'), sha: 'abcdef1234567' })

    expect(view.key).toBe('fleet.threads.handoff.marker.discarded')
    expect(view.params).toEqual({ sha: 'abcdef1' })
    expect(view.paths).toEqual([])
  })

  test('discard_failed returns the discardFailed key with its reason', () => {
    const view = writeMarkerView({ kind: 'discard_failed', jobId: 'w1', at: at('10:02'), reason: 'repo_busy' })

    expect(view.key).toBe('fleet.threads.handoff.marker.discardFailed')
    expect(view.params).toEqual({ reason: 'repo_busy' })
  })
})

describe('US-016 steered messages and move marker', () => {
  test('AC-4: steered message is directly before assistant message with matching turnId regardless of seq', () => {
    const steered = { ...message('steer', at('10:02')), seq: 8, role: 'user', status: 'steered', turnId: 't1' }
    const assistant = { ...message('reply', at('10:01')), seq: 5, role: 'assistant', turnId: 't1' }
    const entries = buildThreadTimeline([assistant, steered], thread(), NO_JOBS)
    expect(entries.map(entry => entry.key)).toEqual(['steer', 'reply'])
  })

  test('AC-5: steered message without turnId remains in seq order', () => {
    const entries = buildThreadTimeline([
      { ...message('steer', at('10:01')), seq: 3, status: 'steered', turnId: null },
      { ...message('later', at('10:02')), seq: 2, status: 'complete' },
    ], thread(), NO_JOBS)
    expect(entries.map(entry => entry.key)).toEqual(['later', 'steer'])
  })

  test('AC-7: move marker follows the message with movedAfterSeq', () => {
    const entries = buildThreadTimeline([
      { ...message('m4', at('10:00')), seq: 4 },
      { ...message('m5', at('10:01')), seq: 5 },
    ], thread({ movedAt: at('10:02'), movedAfterSeq: 4 }), NO_JOBS)
    expect(entries.map(entry => entry.key)).toEqual(['m4', 'move', 'm5'])
  })

  test('AC-8: no movedAt produces no move marker', () => {
    const entries = buildThreadTimeline([message('m1', at('10:00'))], thread(), NO_JOBS)
    expect(entries.some(entry => entry.kind === 'move')).toBe(false)
  })
})

describe('workflowOutcomeKey and safePrHref', () => {
  test('the wire outcome local-only maps to the localOnly locale key; the others pass through', () => {
    expect(workflowOutcomeKey('ready')).toBe('ready')
    expect(workflowOutcomeKey('draft')).toBe('draft')
    expect(workflowOutcomeKey('local-only')).toBe('localOnly')
  })

  test('an http(s) PR URL is kept; a null, script or relative URL is not linked', () => {
    expect(safePrHref('https://github.com/acme/app/pull/9')).toBe('https://github.com/acme/app/pull/9')
    expect(safePrHref('http://example.test/pr/1')).toBe('http://example.test/pr/1')
    expect(safePrHref(null)).toBeNull()
    expect(safePrHref('javascript:alert(1)')).toBeNull()
    expect(safePrHref('/relative/pull/1')).toBeNull()
  })
})

/**
 * US-006: the web knows a repository's address only through its pull request, so the commit link is built from that
 * address. Anything else — http, a script scheme, a URL without a pull request number, a sha that is not hex of 7 to
 * 64 digits — gives no link at all rather than a broken or unsafe one.
 */
describe('US-006 commitHref', () => {
  const sha = 'abcdef1234567'

  test('AC-7: commitHref of a GitHub pull request answers the commit address of the same repository', () => {
    expect(commitHref('https://github.com/acme/app/pull/42', sha)).toBe('https://github.com/acme/app/commit/abcdef1234567')
  })

  test('AC-8: commitHref of a GitLab merge request answers the commit address under the project path', () => {
    expect(commitHref('https://gitlab.lan/team/sub/app/-/merge_requests/7', sha))
      .toBe('https://gitlab.lan/team/sub/app/-/commit/abcdef1234567')
  })

  test('AC-9: commitHref answers null for a null address, an http address, a script scheme and an address with no pull request', () => {
    expect(commitHref(null, sha)).toBeNull()
    expect(commitHref('http://github.com/acme/app/pull/42', sha)).toBeNull()
    expect(commitHref('javascript:alert(1)', sha)).toBeNull()
    expect(commitHref('https://github.com/acme/app', sha)).toBeNull()
  })

  test('AC-10: commitHref answers null for a sha that is not hexadecimal', () => {
    expect(commitHref('https://github.com/acme/app/pull/42', '../x')).toBeNull()
  })

  test('a sha shorter than 7 or longer than 64 hexadecimal digits gives no link, a 7 and a 64 digit one does', () => {
    expect(commitHref('https://github.com/acme/app/pull/42', 'abcdef')).toBeNull()
    expect(commitHref('https://github.com/acme/app/pull/42', 'a'.repeat(65))).toBeNull()
    expect(commitHref('https://github.com/acme/app/pull/42', 'abcdef1')).toBe('https://github.com/acme/app/commit/abcdef1')
    expect(commitHref('https://github.com/acme/app/pull/42', 'A'.repeat(64))).toBe(`https://github.com/acme/app/commit/${'A'.repeat(64)}`)
  })

  test('B4: malformed hosts give no commit link', () => {
    expect(commitHref('https://github.com:99999/acme/app/pull/42', sha)).toBeNull()
    expect(commitHref('https://user@github.com/acme/app/pull/42', sha)).toBeNull()
    expect(commitHref('https://github.com/acme/app/pull/42?x=1', sha)).toBeNull()
    expect(commitHref('https://github.com/acme/app/pull/42#top', sha)).toBeNull()
    expect(commitHref('https:///acme/app/pull/42', sha)).toBeNull()
  })

  test('B4: hosts the URL parser accepts but are not a valid host give no commit link', () => {
    // Empty hostname labels, a dot-only host and a trailing dot: the WHATWG parser keeps all of these.
    expect(commitHref('https://git..example.com/acme/app/pull/42', sha)).toBeNull()
    expect(commitHref('https://.github.com/acme/app/pull/42', sha)).toBeNull()
    expect(commitHref('https://github.com./acme/app/pull/42', sha)).toBeNull()
    expect(commitHref('https://./acme/app/pull/42', sha)).toBeNull()
    expect(commitHref('https://../acme/app/pull/42', sha)).toBeNull()
    expect(commitHref('https://.acme/app/pull/42', sha)).toBeNull()
    expect(commitHref('https://gitlab.lan../team/-/merge_requests/7', sha)).toBeNull()
    // A label that starts or ends with a hyphen, and one that is longer than 63 characters.
    expect(commitHref('https://-bad.example.com/acme/app/pull/42', sha)).toBeNull()
    expect(commitHref('https://bad-.example.com/acme/app/pull/42', sha)).toBeNull()
    expect(commitHref(`https://${'a'.repeat(64)}.example.com/acme/app/pull/42`, sha)).toBeNull()
  })

  test('B4: an IPv4 address, an IPv6 literal, a punycode host and a single-label host stay supported', () => {
    expect(commitHref('https://127.0.0.1/acme/app/pull/42', sha)).toBe('https://127.0.0.1/acme/app/commit/abcdef1234567')
    expect(commitHref('https://[::1]:8443/acme/app/pull/42', sha)).toBe('https://[::1]:8443/acme/app/commit/abcdef1234567')
    expect(commitHref('https://münchen.example/acme/app/pull/42', sha)).toBe('https://xn--mnchen-3ya.example/acme/app/commit/abcdef1234567')
    expect(commitHref('https://gitlab/acme/app/pull/42', sha)).toBe('https://gitlab/acme/app/commit/abcdef1234567')
  })

  test.each([
    ['https://github.com/acme/my%2Eapp/pull/42', 'https://github.com/acme/my%2Eapp/commit/'],
    ['https://gitlab.lan/team/my%2egroup/sub/-/merge_requests/7', 'https://gitlab.lan/team/my%2egroup/sub/-/commit/'],
  ])('preserves encoded periods in names in %s', (prUrl, commitBase) => {
    expect(commitHref(prUrl, sha)).toBe(`${commitBase}${sha}`)
  })

  test.each(['%2E', '.%2e', '%2E.'])('rejects a complete dot segment %s', (segment) => {
    expect(commitHref(`https://gitlab.lan/team/${segment}/app/-/merge_requests/7`, sha)).toBeNull()
  })

  test('B4: malformed repository paths give no commit link', () => {
    expect(commitHref('https://github.com/acme/../pull/42', sha)).toBeNull()
    expect(commitHref('https://github.com/./acme/app/pull/42', sha)).toBeNull()
    expect(commitHref('https://github.com/acme/%2e%2e/app/pull/42', sha)).toBeNull()
    expect(commitHref('https://github.com/acme/%2E%2E/pull/42', sha)).toBeNull()
    expect(commitHref('https://github.com/acme\\..\\pull/42', sha)).toBeNull()
    expect(commitHref('https://gitlab.lan/team//app/-/merge_requests/7', sha)).toBeNull()
    expect(commitHref('https://gitlab.lan/team/../app/-/merge_requests/7', sha)).toBeNull()
    expect(commitHref('https://gitlab.lan/team/%2e%2e/app/-/merge_requests/7', sha)).toBeNull()
    expect(commitHref('https://gitlab.lan/team\\app/-/merge_requests/7', sha)).toBeNull()
    expect(commitHref('https://gitlab.lan/-/merge_requests/7', sha)).toBeNull()
    expect(commitHref('https://github.com/acme/app/pull/42/', sha)).toBeNull()
    expect(commitHref('https://github.com/acme/pull/42', sha)).toBeNull()
    expect(commitHref('https://github.com/acme/app/pull/x', sha)).toBeNull()
  })

  test('a single-segment GitLab group path stays supported, and an explicit port is kept', () => {
    expect(commitHref('https://gitlab.lan/team/-/merge_requests/7', sha))
      .toBe('https://gitlab.lan/team/-/commit/abcdef1234567')
    expect(commitHref('https://github.com:8443/acme/app/pull/42', sha))
      .toBe('https://github.com:8443/acme/app/commit/abcdef1234567')
  })
})

describe('US-006 the published marker with one path and the entry commit link', () => {
  test('AC-6: writeMarkerView of a published result with one path answers the publishedOne key', () => {
    const view = writeMarkerView({ kind: 'published', jobId: 'w1', at: at('10:02'), sha: 'abcdef1234567', paths: ['a.md'], ignored: [] })

    expect(view.key).toBe('fleet.threads.handoff.marker.publishedOne')
    expect(view.params).toEqual({ sha: 'abcdef1' })
    expect(view.paths).toEqual(['a.md'])
  })

  test('every other path count keeps the published key with its count', () => {
    const none = writeMarkerView({ kind: 'published', jobId: 'w1', at: at('10:02'), sha: 'abcdef1234567', paths: [], ignored: [] })
    const three = writeMarkerView({ kind: 'published', jobId: 'w1', at: at('10:02'), sha: 'abcdef1234567', paths: ['a.md', 'b.md', 'c.md'], ignored: [] })

    expect(none.key).toBe('fleet.threads.handoff.marker.published')
    expect(none.params).toEqual({ sha: 'abcdef1', count: 0 })
    expect(three.key).toBe('fleet.threads.handoff.marker.published')
    expect(three.params).toEqual({ sha: 'abcdef1', count: 3 })
  })

  test('AC-13: buildThreadTimeline answers a null commitHref for a discarded result of a worktree with a prUrl', () => {
    const entries = buildThreadTimeline(
      [],
      thread({
        worktrees: [worktree({
          prUrl: 'https://github.com/acme/app/pull/42',
          lastWrite: { kind: 'discarded', jobId: 'w1', at: at('10:02'), sha: 'abcdef1234567' },
        })],
      }),
      NO_JOBS,
    )

    const write = entries.find(entry => entry.kind === 'write')
    expect(write).toBeDefined()
    expect(write?.kind === 'write' ? write.commitHref : 'missing').toBeNull()
  })

  test('a published result carries the commit link made from its own worktree prUrl', () => {
    const entries = buildThreadTimeline(
      [],
      thread({
        worktrees: [worktree({
          prUrl: 'https://github.com/acme/app/pull/42',
          lastWrite: { kind: 'published', jobId: 'w1', at: at('10:02'), sha: 'abcdef1234567', paths: ['a.md'], ignored: [] },
        })],
      }),
      NO_JOBS,
    )

    const write = entries.find(entry => entry.kind === 'write')
    expect(write?.kind === 'write' ? write.commitHref : 'missing').toBe('https://github.com/acme/app/commit/abcdef1234567')
  })

  test('a published result of a worktree without a prUrl carries no commit link', () => {
    const entries = buildThreadTimeline(
      [],
      thread({
        worktrees: [worktree({
          prUrl: null,
          lastWrite: { kind: 'published', jobId: 'w1', at: at('10:02'), sha: 'abcdef1234567', paths: ['a.md'], ignored: [] },
        })],
      }),
      NO_JOBS,
    )

    const write = entries.find(entry => entry.kind === 'write')
    expect(write?.kind === 'write' ? write.commitHref : 'missing').toBeNull()
  })
})
