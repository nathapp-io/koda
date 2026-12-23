import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { useThreadSpecVersions } from '~/composables/useThreadSpecVersions'
import type { ThreadSpecVersionDto, ThreadSpecVersionSummary, ThreadWorktreeDto } from '~/lib/thread-types'

/**
 * thread-spec-panel-flow US-009: `useThreadSpecVersions` reads one worktree's stored drafts through the thread's
 * permission-scoped routes. The panel spec drives it over a fake API too; these cases pin the parts a mount cannot
 * show: which reads a selection issues, and what happens when the switcher moves during a slow read.
 */

const g = globalThis as Record<string, unknown>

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
  latestSpecVersion: 2,
  latestSpecSha256: 'b'.repeat(64),
  publishedSpecSha256: 'a'.repeat(64),
  ...over,
})

const summary = (version: number, sha256: string): ThreadSpecVersionSummary =>
  ({ version, sha256, bytes: 4, createdAt: '2026-12-18T00:00:00.000Z' })
const withText = (version: number, sha256: string, content: string): ThreadSpecVersionDto =>
  ({ ...summary(version, sha256), content })

const NEW = withText(2, 'b'.repeat(64), 'new draft')
const OLD = withText(1, 'a'.repeat(64), 'published draft')

/** Answers the list and single-version reads of one worktree from `rows`, recording every path asked for. */
function installApi(rows: ThreadSpecVersionDto[], over: { list?: () => Promise<ThreadSpecVersionSummary[]> } = {}): string[] {
  const calls: string[] = []
  const get = jest.fn(async (path: string): Promise<unknown> => {
    calls.push(path)
    const match = /\/spec-versions(?:\/(\d+))?$/.exec(path)
    if (match === null) throw new Error(`unexpected path ${path}`)
    if (match[1] === undefined) return over.list === undefined ? rows.map(({ content: _content, ...rest }) => rest) : over.list()
    const row = rows.find(candidate => candidate.version === Number(match[1]))
    if (row === undefined) throw new Error(`no stored version ${match[1]}`)
    return row
  })
  g.useApi = () => ({ $api: { get } })
  return calls
}

describe('US-009 useThreadSpecVersions', () => {
  beforeEach(() => {
    g.useApi = undefined
  })

  afterEach(() => {
    g.useApi = undefined
  })

  test('a selection reads the version list, the newest draft and the published baseline', async () => {
    const calls = installApi([NEW, OLD])
    const handle = useThreadSpecVersions('web', 'th1')

    await handle.select(worktree())

    expect(calls).toEqual([
      '/projects/web/threads/th1/worktrees/r1/spec-versions',
      '/projects/web/threads/th1/worktrees/r1/spec-versions/2',
      '/projects/web/threads/th1/worktrees/r1/spec-versions/1',
    ])
    expect(handle.latest.value).toEqual(NEW)
    expect(handle.baseline.value).toEqual(OLD)
    expect(handle.loading.value).toBe(false)
    expect(handle.failed.value).toBe(false)
  })

  test('a published spec that is the newest draft is read once and serves both tabs', async () => {
    const calls = installApi([NEW])
    const handle = useThreadSpecVersions('web', 'th1')

    await handle.select(worktree({ latestSpecVersion: 2, latestSpecSha256: 'b'.repeat(64), publishedSpecSha256: 'b'.repeat(64) }))

    expect(calls).toEqual([
      '/projects/web/threads/th1/worktrees/r1/spec-versions',
      '/projects/web/threads/th1/worktrees/r1/spec-versions/2',
    ])
    expect(handle.baseline.value).toEqual(NEW)
  })

  test('a published hash matching no stored version, and a worktree that never published, leave no baseline', async () => {
    const unstored = installApi([NEW, OLD])
    const ahead = useThreadSpecVersions('web', 'th1')
    await ahead.select(worktree({ publishedSpecSha256: 'f'.repeat(64) }))
    expect(unstored).toEqual([
      '/projects/web/threads/th1/worktrees/r1/spec-versions',
      '/projects/web/threads/th1/worktrees/r1/spec-versions/2',
    ])
    expect(ahead.baseline.value).toBeNull()
    expect(ahead.latest.value).toEqual(NEW)

    const never = installApi([NEW])
    const first = useThreadSpecVersions('web', 'th1')
    await first.select(worktree({ publishedSpecSha256: null }))
    expect(never).toEqual([
      '/projects/web/threads/th1/worktrees/r1/spec-versions',
      '/projects/web/threads/th1/worktrees/r1/spec-versions/2',
    ])
    expect(first.baseline.value).toBeNull()
  })

  test('AC-6: reloading the same repo keeps the displayed latest spec until the new read resolves', async () => {
    let selection = 0
    let release: (value: ThreadSpecVersionDto) => void = () => undefined
    const pending = new Promise<ThreadSpecVersionDto>((resolve) => { release = resolve })
    const get = jest.fn(async (path: string): Promise<unknown> => {
      if (path.endsWith('/spec-versions')) {
        selection += 1
        return selection === 1 ? [summary(2, 'b'.repeat(64)), summary(1, 'a'.repeat(64))] : [summary(3, 'd'.repeat(64)), summary(1, 'a'.repeat(64))]
      }
      if (path.endsWith('/3')) return pending
      if (path.endsWith('/2')) return NEW
      return OLD
    })
    g.useApi = () => ({ $api: { get } })
    const handle = useThreadSpecVersions('web', 'th1')
    await handle.select(worktree())

    const loading = handle.select(worktree({ latestSpecVersion: 3, latestSpecSha256: 'd'.repeat(64) }))

    expect(handle.latest.value).toEqual(NEW)
    release(withText(3, 'd'.repeat(64), 'newer draft'))
    await loading
    expect(handle.latest.value?.content).toBe('newer draft')
  })

  test('AC-7: selecting a different repo clears the displayed spec while its read is pending', async () => {
    installApi([NEW, OLD])
    const handle = useThreadSpecVersions('web', 'th1')
    await handle.select(worktree())
    let release: () => void = () => undefined
    const pending = new Promise<void>((resolve) => { release = resolve })
    g.useApi = () => ({ $api: { get: async () => { await pending; return [] } } })
    const loading = handle.select(worktree({ repoId: 'r2' }))
    expect(handle.latest.value).toBeNull()
    release()
    await loading
  })

  test('an earlier selection that answers late cannot overwrite the worktree selected after it', async () => {
    let release: (rows: ThreadSpecVersionSummary[]) => void = () => undefined
    const slow = new Promise<ThreadSpecVersionSummary[]>((resolve) => { release = resolve })
    const calls: string[] = []
    const get = jest.fn(async (path: string): Promise<unknown> => {
      calls.push(path)
      if (path === '/projects/web/threads/th1/worktrees/r1/spec-versions') return slow
      if (path === '/projects/web/threads/th1/worktrees/r2/spec-versions') return [{ ...summary(1, 'c'.repeat(64)) }]
      return withText(1, 'c'.repeat(64), 'lib draft')
    })
    g.useApi = () => ({ $api: { get } })
    const handle = useThreadSpecVersions('web', 'th1')

    const first = handle.select(worktree())
    await handle.select(worktree({ repoId: 'r2', repo: 'acme/lib' }))
    release([{ ...summary(2, 'b'.repeat(64)) }, { ...summary(1, 'a'.repeat(64)) }])
    await first

    expect(handle.latest.value?.content).toBe('lib draft')
    expect(handle.loading.value).toBe(false)
    expect(calls).not.toContain('/projects/web/threads/th1/worktrees/r1/spec-versions/2')
  })

  test('a failed read leaves no draft and reports the failure instead of throwing', async () => {
    g.useApi = () => ({ $api: { get: jest.fn(async () => { throw new Error('nope') }) } })
    const handle = useThreadSpecVersions('web', 'th1')

    await expect(handle.select(worktree())).resolves.toBeUndefined()

    expect(handle.latest.value).toBeNull()
    expect(handle.baseline.value).toBeNull()
    expect(handle.failed.value).toBe(true)
    expect(handle.loading.value).toBe(false)
  })

  test('selecting another worktree clears the previous draft while the new one loads', async () => {
    installApi([NEW, OLD])
    const handle = useThreadSpecVersions('web', 'th1')
    await handle.select(worktree())
    expect(handle.latest.value).toEqual(NEW)

    let release: () => void = () => undefined
    const pending = new Promise<void>((resolve) => { release = resolve })
    const get = jest.fn(async (): Promise<unknown> => { await pending; return [] })
    g.useApi = () => ({ $api: { get } })
    const loading = handle.select(worktree({ repoId: 'r2' }))

    expect(handle.latest.value).toBeNull()
    expect(handle.loading.value).toBe(true)
    release()
    await loading
    expect(handle.loading.value).toBe(false)
  })
})
