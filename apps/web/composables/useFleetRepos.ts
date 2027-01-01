import { ref } from 'vue'
import { apiPath } from '~/lib/api-path'
import { extractApiError } from '~/composables/useApi'
import { pendingApproval } from '~/lib/approval-requests'
import { mapLimit } from '~/lib/map-limit'
import { FLEET_LIST_SIZE } from '~/lib/fleet-types'
import type { FleetGitlabCredentialsBody, FleetPage, FleetRepo, FleetRepoCheck, FleetReviewSettings, FleetRuleOverride, FleetRuleOverrideBody, NewFleetRepo } from '~/lib/fleet-types'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'

export type AutoReviewBody = ({ enabled: false } | { enabled: true; profiles?: string[]; maxCostUsd?: number }) & { trigger?: 'interval' | 'instant' | null; intervalMinutes?: number | null }
export type GitlabWebhookSecretResult = { url: string; secret: string } | ApprovalRequestSummary
export type AutoReviewResult = { kind: 'saved'; repo: FleetRepo } | { kind: 'pending'; request: ApprovalRequestSummary }
export type RuleOverrideResult = AutoReviewResult
export type CommentCommandsResult = AutoReviewResult
export type ReviewSettingsResult = { kind: 'saved'; settings: FleetReviewSettings } | { kind: 'pending'; request: ApprovalRequestSummary }

export type RepoCheckState =
  | { status: 'checking' }
  | { status: 'pending' }
  | { status: 'done'; result: FleetRepoCheck }
  | { status: 'error'; message: string }

export interface ProjectOption {
  id: string
  slug: string
  name: string
}

/** Reachability checks in flight at once (each one calls the forge). */
export const CHECK_CONCURRENCY = 4

/** Admin Repos page data: the registry, its reachability checks, and project options. */
export function useFleetRepos() {
  const { $api } = useApi()
  const repos = ref<FleetRepo[]>([])
  const hasMore = ref(false)
  const pending = ref(false)
  const checks = ref<Record<string, RepoCheckState>>({})
  const projects = ref<ProjectOption[]>([])
  /** The page `repos` currently holds; `loadMore` reads the next one. */
  let loadedPage = 1

  async function load(): Promise<void> {
    pending.value = true
    try {
      const res = await $api.get<FleetPage<FleetRepo>>('/fleet/repos', { query: { size: String(FLEET_LIST_SIZE) } })
      repos.value = res.records ?? []
      hasMore.value = res.hasNext === true
      loadedPage = 1
    } finally {
      pending.value = false
    }
  }

  /**
   * Append the next page of the registry. `load()` reads page one; a caller that has to offer every
   * repository — the environment form's picker — walks the rest through `loadAllRepoPages`, and reads
   * one more page at a time past its cap, where `hasMore` still says a page is unread. A page that
   * fails throws to the caller and appends nothing, so the registry it already holds stays whole.
   */
  async function loadMore(): Promise<void> {
    if (pending.value || !hasMore.value) return
    const nextPage = loadedPage + 1
    const res = await $api.get<FleetPage<FleetRepo>>('/fleet/repos', {
      query: { size: String(FLEET_LIST_SIZE), current: String(nextPage) },
    })
    const rows = new Map(repos.value.map((repo) => [repo.id, repo]))
    for (const repo of res.records ?? []) rows.set(repo.id, repo)
    repos.value = [...rows.values()]
    hasMore.value = res.hasNext === true
    loadedPage = nextPage
  }

  async function loadProjects(): Promise<void> {
    const rows = await $api.get<ProjectOption[]>('/projects')
    projects.value = (rows ?? []).map(({ id, slug, name }) => ({ id, slug, name }))
  }

  // Repos removed while their check was in flight: a late result must not bring the row's state back.
  let removed: ReadonlySet<string> = new Set()

  function setCheck(id: string, state: RepoCheckState): void {
    if (removed.has(id)) return
    checks.value = { ...checks.value, [id]: state }
  }

  /** Never throws: a failed request is recorded as an `error` state for the row. */
  async function check(id: string): Promise<void> {
    if (checks.value[id]?.status === 'checking') return
    setCheck(id, { status: 'checking' })
    try {
      const result = await $api.post<FleetRepoCheck | ApprovalRequestSummary>(apiPath`/fleet/repos/${id}/check`, {})
      setCheck(id, pendingApproval(result, 'fleet.repo.check') ? { status: 'pending' } : { status: 'done', result })
    } catch (err: unknown) {
      setCheck(id, { status: 'error', message: extractApiError(err) })
    }
  }

  /** Checks every loaded repo; only the admin's explicit "Check all" spends that many forge calls. */
  async function checkAll(): Promise<void> {
    await mapLimit(repos.value.map((r) => r.id), CHECK_CONCURRENCY, check)
  }

  async function create(input: NewFleetRepo): Promise<FleetRepo> {
    const created = await $api.post<FleetRepo>('/fleet/repos', { ...input })
    repos.value = [...repos.value, created]
    return created
  }

  /**
   * US-008: `PATCH /fleet/repos/:id/gitlab-credentials` — the rotation of a repo's stored GitLab
   * tokens. The body carries only what the caller supplied; the API fills the rest back. A 202
   * approval request is distinguished by its `permissionKey` marker, like every other write.
   */
  async function rotateGitlabCredentials(id: string, body: FleetGitlabCredentialsBody): Promise<FleetRepo | ApprovalRequestSummary> {
    const data = await $api.patch<FleetRepo | ApprovalRequestSummary>(apiPath`/fleet/repos/${id}/gitlab-credentials`, { ...body })
    if ('permissionKey' in data) return data
    repos.value = repos.value.map((repo) => repo.id === id ? data : repo)
    return data
  }

  async function createGitlabWebhookSecret(id: string): Promise<GitlabWebhookSecretResult> {
    return await $api.post<GitlabWebhookSecretResult>(apiPath`/fleet/repos/${id}/gitlab-webhook-secret`, {})
  }

  async function getReviewSettings(): Promise<FleetReviewSettings> {
    return await $api.get<FleetReviewSettings>('/fleet/review-settings')
  }

  async function setReviewSettings(body: { trigger?: 'interval' | 'instant'; intervalMinutes?: number }): Promise<ReviewSettingsResult> {
    const data = await $api.patch<FleetReviewSettings | ApprovalRequestSummary>('/fleet/review-settings', body)
    if ('permissionKey' in data) return { kind: 'pending', request: data }
    return { kind: 'saved', settings: data }
  }

  async function setAutoReview(id: string, body: AutoReviewBody): Promise<AutoReviewResult> {
    const data = await $api.patch<FleetRepo | ApprovalRequestSummary>(apiPath`/fleet/repos/${id}/auto-review`, body)
    if ('permissionKey' in data) return { kind: 'pending', request: data }
    repos.value = repos.value.map((repo) => repo.id === id ? data : repo)
    return { kind: 'saved', repo: data }
  }

  async function setFixChecks(id: string, body: { trustDetectedChecks: boolean }): Promise<AutoReviewResult> {
    const data = await $api.patch<FleetRepo | ApprovalRequestSummary>(apiPath`/fleet/repos/${id}/fix-checks`, body)
    if ('permissionKey' in data) return { kind: 'pending', request: data }
    repos.value = repos.value.map((repo) => repo.id === id ? data : repo)
    return { kind: 'saved', repo: data }
  }

  async function setCommentCommands(id: string, body: { enabled: boolean }): Promise<CommentCommandsResult> {
    const data = await $api.patch<FleetRepo | ApprovalRequestSummary>(apiPath`/fleet/repos/${id}/comment-commands`, body)
    if ('permissionKey' in data) return { kind: 'pending', request: data }
    repos.value = repos.value.map((repo) => repo.id === id ? data : repo)
    return { kind: 'saved', repo: data }
  }

  async function setFixUnprotected(id: string, body: { allowUnprotected: boolean }): Promise<AutoReviewResult> {
    const data = await $api.patch<FleetRepo | ApprovalRequestSummary>(apiPath`/fleet/repos/${id}/fix-unprotected`, body)
    if ('permissionKey' in data) return { kind: 'pending', request: data }
    repos.value = repos.value.map((repo) => repo.id === id ? data : repo)
    return { kind: 'saved', repo: data }
  }

  async function setMissionMerge(id: string, body: { enabled: boolean }): Promise<AutoReviewResult> {
    const data = await $api.patch<FleetRepo | ApprovalRequestSummary>(apiPath`/fleet/repos/${id}/mission-merge`, body)
    if ('permissionKey' in data) return { kind: 'pending', request: data }
    repos.value = repos.value.map((repo) => repo.id === id ? data : repo)
    return { kind: 'saved', repo: data }
  }

  async function setCiRerun(id: string, body: { enabled: boolean }): Promise<AutoReviewResult> {
    const data = await $api.patch<FleetRepo | ApprovalRequestSummary>(apiPath`/fleet/repos/${id}/ci-rerun`, body)
    if ('permissionKey' in data) return { kind: 'pending', request: data }
    repos.value = repos.value.map((repo) => repo.id === id ? data : repo)
    return { kind: 'saved', repo: data }
  }

  async function setReleaseWatch(id: string, body: { enabled: boolean; days?: number }): Promise<AutoReviewResult> {
    const data = await $api.patch<FleetRepo | ApprovalRequestSummary>(apiPath`/fleet/repos/${id}/release-watch`, body)
    if ('permissionKey' in data) return { kind: 'pending', request: data }
    repos.value = repos.value.map((repo) => repo.id === id ? data : repo)
    return { kind: 'saved', repo: data }
  }

  async function getRuleOverride(id: string): Promise<FleetRuleOverride | null> {
    return await $api.get<FleetRuleOverride | null>(apiPath`/fleet/repos/${id}/rule-override`)
  }

  async function setRuleOverride(id: string, body: FleetRuleOverrideBody): Promise<RuleOverrideResult> {
    const data = await $api.put<FleetRepo | ApprovalRequestSummary>(apiPath`/fleet/repos/${id}/rule-override`, { ...body })
    if ('permissionKey' in data) return { kind: 'pending', request: data }
    repos.value = repos.value.map((repo) => repo.id === id ? data : repo)
    return { kind: 'saved', repo: data }
  }

  async function clearRuleOverride(id: string): Promise<RuleOverrideResult> {
    const data = await $api.delete<FleetRepo | ApprovalRequestSummary>(apiPath`/fleet/repos/${id}/rule-override`)
    if ('permissionKey' in data) return { kind: 'pending', request: data }
    repos.value = repos.value.map((repo) => repo.id === id ? data : repo)
    return { kind: 'saved', repo: data }
  }

  async function remove(id: string): Promise<void> {
    await $api.delete(apiPath`/fleet/repos/${id}`)
    removed = new Set([...removed, id])
    repos.value = repos.value.filter((r) => r.id !== id)
    checks.value = Object.fromEntries(Object.entries(checks.value).filter(([key]) => key !== id))
  }

  return { repos, hasMore, pending, checks, projects, load, loadMore, loadProjects, check, checkAll, create, rotateGitlabCredentials, createGitlabWebhookSecret, getReviewSettings, setReviewSettings, setAutoReview, setFixChecks, setFixUnprotected, setMissionMerge, setCiRerun, setReleaseWatch, setCommentCommands, getRuleOverride, setRuleOverride, clearRuleOverride, remove }
}
