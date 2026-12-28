import { describe, test, expect, beforeEach, jest } from '@jest/globals'
import { join } from 'path'

const composablePath = join(__dirname, '../..', 'composables', 'useFleetRepos.ts')
const repo = (id: string) => ({ id, projectId: 'p1', provider: 'github', owner: 'acme', name: id, defaultBranch: 'main', githubInstallationId: '7', createdAt: '2026-10-01T00:00:00Z' })
const pageOf = (records: unknown[], over: Record<string, unknown> = {}) => ({ records, total: records.length, current: 1, size: 100, hasNext: false, hasPrev: false, ...over })
const ok = (repoId: string) => ({ repoId, reachable: true, reason: null, checkedAt: '2026-10-01T00:00:00Z' })

function withApi(api: Record<string, jest.Mock>) {
  (globalThis as Record<string, unknown>).useApi = () => ({ $api: api })
}

describe('useFleetRepos', () => {
  beforeEach(() => { (globalThis as Record<string, unknown>).useApi = undefined })

  test('load asks for one page of 100', async () => {
    const get = jest.fn(async () => pageOf([repo('a')], { hasNext: true }))
    withApi({ get })
    const { useFleetRepos } = await import(composablePath)
    const fleet = useFleetRepos()

    await fleet.load()

    expect(get).toHaveBeenCalledWith('/fleet/repos', { query: { size: '100' } })
    expect(fleet.repos.value).toHaveLength(1)
    expect(fleet.hasMore.value).toBe(true)
  })

  test('review settings GET and PATCH use the specified routes and preserve pending approvals', async () => {
    const settings = { trigger: 'interval', intervalMinutes: 5, githubWebhookUrl: null, githubWebhookConfigured: true, webhookBaseUrl: null }
    const get = jest.fn(async () => settings)
    const patch = jest.fn()
      .mockImplementationOnce(async () => settings)
      .mockImplementationOnce(async () => ({ id: 'approval-1', permissionKey: 'fleet.repo.review.configure' }))
    withApi({ get, patch })
    const { useFleetRepos } = await import(composablePath)
    const fleet = useFleetRepos()

    expect(await fleet.getReviewSettings()).toEqual(settings)
    expect(await fleet.setReviewSettings({ trigger: 'instant', intervalMinutes: 5 })).toEqual({ kind: 'saved', settings })
    expect(await fleet.setReviewSettings({ trigger: 'interval', intervalMinutes: 10 })).toEqual({ kind: 'pending', request: { id: 'approval-1', permissionKey: 'fleet.repo.review.configure' } })
    expect(get).toHaveBeenCalledWith('/fleet/review-settings')
    expect(patch).toHaveBeenNthCalledWith(1, '/fleet/review-settings', { trigger: 'instant', intervalMinutes: 5 })
    expect(patch).toHaveBeenNthCalledWith(2, '/fleet/review-settings', { trigger: 'interval', intervalMinutes: 10 })
  })

  test('loadProjects keeps id, slug and name', async () => {
    const get = jest.fn(async () => [{ id: 'p1', slug: 'koda', name: 'Koda', key: 'KODA' }])
    withApi({ get })
    const { useFleetRepos } = await import(composablePath)
    const fleet = useFleetRepos()

    await fleet.loadProjects()

    expect(get).toHaveBeenCalledWith('/projects')
    expect(fleet.projects.value).toEqual([{ id: 'p1', slug: 'koda', name: 'Koda' }])
  })

  test('coalesces repeated checks and distinguishes pending approval from a forge result', async () => {
    const post = jest.fn(async () => ({ id: 'request', status: 'pending', permissionKey: 'fleet.repo.check' }))
    withApi({ post })
    const { useFleetRepos } = await import(composablePath)
    const fleet = useFleetRepos()
    await Promise.all([fleet.check('a'), fleet.check('a')])
    expect(post).toHaveBeenCalledTimes(1)
    expect(fleet.checks.value.a).toEqual({ status: 'pending' })
  })

  test('check records checking, then the result; a failed request becomes an error state', async () => {
    const post = jest.fn()
      .mockImplementationOnce(async () => ok('a'))
      .mockImplementationOnce(async () => { throw new Error('network down') })
    withApi({ get: jest.fn(), post })
    const { useFleetRepos } = await import(composablePath)
    const fleet = useFleetRepos()

    const pending = fleet.check('a')
    expect(fleet.checks.value.a).toEqual({ status: 'checking' })
    await pending
    await fleet.check('b')

    expect(post).toHaveBeenNthCalledWith(1, '/fleet/repos/a/check', {})
    expect(fleet.checks.value.a).toEqual({ status: 'done', result: ok('a') })
    expect(fleet.checks.value.b).toEqual({ status: 'error', message: 'network down' })
  })

  test('checkAll checks every loaded repo with at most CHECK_CONCURRENCY in flight', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    let inFlight = 0
    let peak = 0
    const post = jest.fn(async (path: string) => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 1))
      inFlight -= 1
      return ok(path.split('/')[3])
    })
    withApi({ get: jest.fn(async () => pageOf(ids.map(repo))), post })
    const { useFleetRepos, CHECK_CONCURRENCY } = await import(composablePath)
    const fleet = useFleetRepos()
    await fleet.load()

    await fleet.checkAll()

    expect(post).toHaveBeenCalledTimes(ids.length)
    expect(peak).toBeLessThanOrEqual(CHECK_CONCURRENCY)
    expect(Object.keys(fleet.checks.value).sort()).toEqual(ids)
  })

  test('a check still in flight when its repo is removed does not bring its state back', async () => {
    let release: (value: unknown) => void = () => undefined
    const post = jest.fn(() => new Promise((resolve) => { release = resolve }))
    withApi({ get: jest.fn(async () => pageOf([repo('a')])), post, delete: jest.fn(async () => ({})) })
    const { useFleetRepos } = await import(composablePath)
    const fleet = useFleetRepos()
    await fleet.load()

    const checking = fleet.check('a')
    await fleet.remove('a')
    release(ok('a'))
    await checking

    expect(fleet.checks.value).toEqual({})
  })

  test('setAutoReview returns pending approval summaries and saved repo results', async () => {
    const approval = { id: 'ap1', permissionKey: 'fleet.repo.review.configure' }
    const saved = { ...repo('a'), autoReview: true }
    const patch = jest.fn().mockResolvedValueOnce(approval).mockResolvedValueOnce(saved)
    withApi({ get: jest.fn(async () => pageOf([repo('a')])), patch })
    const { useFleetRepos } = await import(composablePath)
    const fleet = useFleetRepos()
    await fleet.load()
    const pending = await fleet.setAutoReview('a', { enabled: true, profiles: ['native-ds'], maxCostUsd: 2.5 })
    const result = await fleet.setAutoReview('a', { enabled: false })
    expect(pending).toEqual({ kind: 'pending', request: approval })
    expect(result).toEqual({ kind: 'saved', repo: saved })
    expect(patch).toHaveBeenNthCalledWith(1, '/fleet/repos/a/auto-review', { enabled: true, profiles: ['native-ds'], maxCostUsd: 2.5 })
    expect(fleet.repos.value[0]).toEqual(saved)
  })

  test('setCommentCommands PATCHes the opt-in endpoint and handles pending and saved replies', async () => {
    const original = { ...repo('a'), commentCommands: false }
    const saved = { ...original, commentCommands: true, commentCommandsEnabledAt: '2026-12-10T12:30:00.000Z' }
    const approval = { id: 'ap-comment', permissionKey: 'fleet.repo.review.configure' }
    const patch = jest.fn().mockResolvedValueOnce(approval).mockResolvedValueOnce(saved)
    withApi({ get: jest.fn(async () => pageOf([original])), patch })
    const { useFleetRepos } = await import(composablePath)
    const fleet = useFleetRepos()
    await fleet.load()

    expect(await fleet.setCommentCommands('a', { enabled: true })).toEqual({ kind: 'pending', request: approval })
    expect(fleet.repos.value[0]).toEqual(original)
    expect(await fleet.setCommentCommands('a', { enabled: true })).toEqual({ kind: 'saved', repo: saved })
    expect(patch).toHaveBeenNthCalledWith(1, '/fleet/repos/a/comment-commands', { enabled: true })
    expect(fleet.repos.value[0]).toEqual(saved)
  })

  test('setFixChecks returns a pending request without changing repos, then saves and replaces the repo', async () => {
    const original = { ...repo('a'), fixTrustDetectedChecks: false }
    const approval = { id: 'ap2', permissionKey: 'fleet.repo.review.configure' }
    const saved = { ...original, fixTrustDetectedChecks: true }
    const patch = jest.fn().mockResolvedValueOnce(approval).mockResolvedValueOnce(saved)
    withApi({ get: jest.fn(async () => pageOf([original])), patch })
    const { useFleetRepos } = await import(composablePath)
    const fleet = useFleetRepos()
    await fleet.load()

    const pending = await fleet.setFixChecks('a', { trustDetectedChecks: true })
    expect(pending).toEqual({ kind: 'pending', request: approval })
    expect(fleet.repos.value[0]).toEqual(original)
    const result = await fleet.setFixChecks('a', { trustDetectedChecks: true })
    expect(result).toEqual({ kind: 'saved', repo: saved })
    expect(patch).toHaveBeenNthCalledWith(1, '/fleet/repos/a/fix-checks', { trustDetectedChecks: true })
    expect(patch).toHaveBeenNthCalledWith(2, '/fleet/repos/a/fix-checks', { trustDetectedChecks: true })
    expect(fleet.repos.value[0]).toEqual(saved)
  })

  test('AC-8: setMissionMerge patches the mission merge endpoint with its body', async () => {
    const patch = jest.fn(async () => ({ ...repo('a'), missionMerge: true }))
    withApi({ get: jest.fn(async () => pageOf([repo('a')])), patch })
    const { useFleetRepos } = await import(composablePath)
    const fleet = useFleetRepos()
    await fleet.load()

    expect(await fleet.setMissionMerge('a', { enabled: true })).toEqual({ kind: 'saved', repo: { ...repo('a'), missionMerge: true } })
    expect(patch).toHaveBeenCalledWith('/fleet/repos/a/mission-merge', { enabled: true })
  })

  test('setFixUnprotected returns a pending request without changing repos, then saves and replaces the repo', async () => {
    const original = { ...repo('a'), fixAllowUnprotected: false }
    const approval = { id: 'ap3', permissionKey: 'fleet.repo.review.configure' }
    const saved = { ...original, fixAllowUnprotected: true }
    const patch = jest.fn().mockResolvedValueOnce(approval).mockResolvedValueOnce(saved)
    withApi({ get: jest.fn(async () => pageOf([original])), patch })
    const { useFleetRepos } = await import(composablePath)
    const fleet = useFleetRepos()
    await fleet.load()

    const pending = await fleet.setFixUnprotected('a', { allowUnprotected: true })
    expect(pending).toEqual({ kind: 'pending', request: approval })
    expect(fleet.repos.value[0]).toEqual(original)
    const result = await fleet.setFixUnprotected('a', { allowUnprotected: true })
    expect(result).toEqual({ kind: 'saved', repo: saved })
    expect(patch).toHaveBeenNthCalledWith(1, '/fleet/repos/a/fix-unprotected', { allowUnprotected: true })
    expect(patch).toHaveBeenNthCalledWith(2, '/fleet/repos/a/fix-unprotected', { allowUnprotected: true })
    expect(fleet.repos.value[0]).toEqual(saved)
  })

  test('rule overrides get, set and clear use their endpoints and distinguish approval responses', async () => {
    const saved = { ...repo('a'), ruleOverride: { sha256: 'a'.repeat(64), ruleFiles: 1, rulesMode: 'merge', contextMode: null, updatedAt: '2026-01-01' } }
    const override = { rules: [{ path: 'api.md', content: 'x' }], rulesMode: 'merge', context: null, sha256: 'a'.repeat(64), updatedAt: '2026-01-01' }
    const get = jest.fn(async () => override)
    const put = jest.fn().mockResolvedValueOnce({ id: 'ap1', permissionKey: 'fleet.repo.rules.configure' }).mockResolvedValueOnce(saved)
    const del = jest.fn(async () => saved)
    withApi({ get, put, delete: del })
    const { useFleetRepos } = await import(composablePath)
    const fleet = useFleetRepos()
    expect(await fleet.getRuleOverride('r1')).toEqual(override)
    const body = { rules: [{ path: 'api.md', content: 'x' }], rulesMode: 'merge' as const, context: null }
    expect(await fleet.setRuleOverride('r1', body)).toEqual({ kind: 'pending', request: { id: 'ap1', permissionKey: 'fleet.repo.rules.configure' } })
    expect(await fleet.setRuleOverride('r1', body)).toEqual({ kind: 'saved', repo: saved })
    expect(await fleet.clearRuleOverride('r1')).toEqual({ kind: 'saved', repo: saved })
    expect(get).toHaveBeenCalledWith('/fleet/repos/r1/rule-override')
    expect(put).toHaveBeenCalledWith('/fleet/repos/r1/rule-override', body)
    expect(del).toHaveBeenCalledWith('/fleet/repos/r1/rule-override')
  })

  test('rotateGitlabCredentials patches the rotation route with only the given body and replaces the repo', async () => {
    const original = { ...repo('a'), gitlab: null }
    const saved = {
      ...repo('a'),
      gitlab: {
        projectId: 42,
        readToken: { username: 'koda-bot', expiresAt: null, status: 'ok' },
        writeToken: { username: 'koda-bot', expiresAt: null, status: 'ok', isBot: true },
        warnings: [],
      },
    }
    const patch = jest.fn(async () => saved)
    withApi({ get: jest.fn(async () => pageOf([original])), patch })
    const { useFleetRepos } = await import(composablePath)
    const fleet = useFleetRepos()
    await fleet.load()

    const result = await fleet.rotateGitlabCredentials('a', { writeToken: 'glpat-new' })

    expect(patch).toHaveBeenCalledWith('/fleet/repos/a/gitlab-credentials', { writeToken: 'glpat-new' })
    expect(result).toEqual(saved)
    expect(fleet.repos.value[0]).toEqual(saved)
  })

  test('create posts the body and appends; remove deletes, drops the row and its check', async () => {
    const post = jest.fn()
      .mockImplementationOnce(async () => repo('b'))
      .mockImplementationOnce(async () => ok('a'))
    const del = jest.fn(async () => ({}))
    withApi({ get: jest.fn(async () => pageOf([repo('a')])), post, delete: del })
    const { useFleetRepos } = await import(composablePath)
    const fleet = useFleetRepos()
    await fleet.load()

    await fleet.create({ projectSlug: 'koda', provider: 'github', owner: 'acme', name: 'b' })
    await fleet.check('a')
    await fleet.remove('a')

    expect(post).toHaveBeenNthCalledWith(1, '/fleet/repos', { projectSlug: 'koda', provider: 'github', owner: 'acme', name: 'b' })
    expect(del).toHaveBeenCalledWith('/fleet/repos/a')
    expect(fleet.repos.value.map((x: { id: string }) => x.id)).toEqual(['b'])
    expect(fleet.checks.value).toEqual({})
  })
})
