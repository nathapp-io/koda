import { ciFailureReasonKey } from '~/lib/ci-targets'
import { ageParts } from '~/lib/fleet-age'
import type { AgeParts } from '~/lib/fleet-age'
import { usd } from '~/lib/fleet-analytics-format'
import type { ChipTone } from '~/lib/fleet-capabilities'
import { CI_RUN_ATTENTION_STATES, CREDENTIAL_WHY, SECRET_STORE_STATES, UNPLACEABLE_VERDICTS } from '~/lib/fleet-dashboard-types'
import type {
  AttentionItem, DashboardCounts, DashboardCredential, RunnerCondition, ScopeKind, Severity, TileId,
} from '~/lib/fleet-dashboard-types'

/** Spec §4.1 / B2: one snapshot request per 10 s while the tab is visible. */
export const DASHBOARD_POLL_MS = 10_000
/** D416: the client clock that advances ages between polls. */
export const CLOCK_TICK_MS = 1_000

/** Section anchors the tiles link to (D423). */
export const SECTION_IDS = {
  attention: 'fleet-dashboard-attention',
  active: 'fleet-dashboard-active',
  runners: 'fleet-dashboard-runners',
  recent: 'fleet-dashboard-recent',
} as const

/**
 * D416: server time now = generatedAt + client time elapsed since the snapshot arrived, never before generatedAt.
 * The browser clock is never compared with server time, so skew between them cannot distort an age.
 */
export function serverNow(generatedAt: string, receivedAtMs: number, clientNowMs: number): Date {
  return new Date(Date.parse(generatedAt) + Math.max(0, clientNowMs - receivedAtMs))
}

/** D417: seconds in the largest whole unit (190 s -> 3 m), the form `ageParts` uses. */
export function secParts(sec: number): AgeParts {
  const s = Math.max(0, Math.floor(sec))
  if (s >= 86_400) return { n: Math.floor(s / 86_400), unit: 'd' }
  if (s >= 3_600) return { n: Math.floor(s / 3_600), unit: 'h' }
  if (s >= 60) return { n: Math.floor(s / 60), unit: 'm' }
  return { n: s, unit: 's' }
}

/** D416: an age the server measured at generatedAt (silentSec, oldestSec), advanced to `now`. */
export function liveSec(baseSec: number | undefined, generatedAt: string, now: Date): number {
  const ms = now.getTime() - Date.parse(generatedAt)
  const elapsed = Number.isNaN(ms) ? 0 : Math.max(0, Math.floor(ms / 1000))
  return Math.max(0, baseSec ?? 0) + elapsed
}

const pad2 = (n: number): string => String(n).padStart(2, '0')

/** D420: the local wall-clock time of a client timestamp, for "showing data from HH:MM". */
export function hhmm(ms: number): string {
  const d = new Date(ms)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** The project job page (same form as pages/[project]/fleet/index.vue). */
export function jobPath(slug: string, id: string): string {
  return `/${slug}/fleet/jobs/${id}`
}

/** "3/5"; "-" when the API could not count (no stories, or the list was truncated). */
export function storiesText(done: number | null, total: number | null): string {
  return done === null || total === null ? '-' : `${done}/${total}`
}

/** Money as the API sent it, against the job's cap. */
export function costText(spent: string, max: string): string {
  return `${usd(spent)} / ${usd(max)}`
}

/** How long a finished job ran; null without a start time or with an unreadable finish time. */
export function durationParts(startedAt: string | null, finishedAt: string): AgeParts | null {
  const end = Date.parse(finishedAt)
  if (startedAt === null || Number.isNaN(end)) return null
  return ageParts(startedAt, new Date(end))
}

/** D419: a link target only for http(s) URLs. */
export function safeHttpUrl(url: string | null): string | null {
  if (url === null) return null
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? url : null
  } catch {
    return null
  }
}

/**
 * US-013: a link target for an https URL only, and nothing else: a CI run's page (a url GitHub
 * answered) is followed only over https, and so is the url an operator recorded on a rerun.
 */
export function httpsUrl(url: string | null | undefined): string | null {
  const safe = safeHttpUrl(typeof url === 'string' ? url : null)
  return safe !== null && safe.startsWith('https://') ? safe : null
}

export interface DashboardTile {
  id: TileId
  value: string
  href: string
  tone: 'ok' | 'warn' | 'bad'
  hint?: string
}

/** D423: the four count tiles, each linking to its section. */
export function dashboardTiles(c: DashboardCounts): DashboardTile[] {
  return [
    { id: 'runners', value: `${c.runnersOnline}/${c.runnersTotal}`, href: `#${SECTION_IDS.runners}`, tone: c.runnersOnline < c.runnersTotal ? 'warn' : 'ok' },
    { id: 'queued', value: String(c.queued), href: `#${SECTION_IDS.active}`, tone: 'ok', hint: 'fleet.dashboard.activeListHint' },
    { id: 'running', value: String(c.running), href: `#${SECTION_IDS.active}`, tone: 'ok', hint: 'fleet.dashboard.activeListHint' },
    { id: 'attention', value: String(c.attention), href: `#${SECTION_IDS.attention}`, tone: c.attention > 0 ? 'bad' : 'ok' },
  ]
}

/** D418: one translatable line. `ages` render through fleet.common.duration.*; `labels` are keys translated first. */
export interface I18nText {
  key: string
  params?: Readonly<Record<string, string | number>>
  ages?: Readonly<Record<string, AgeParts>>
  labels?: Readonly<Record<string, string>>
  /** Keys translated one by one, then joined into one param. */
  lists?: Readonly<Record<string, readonly string[]>>
  /** Names shown as they are (a dot in one is not a key path), joined into one param. */
  names?: Readonly<Record<string, readonly string[]>>
}

export type Translate = (key: string, named?: Record<string, unknown>) => string
export type HasKey = (key: string) => boolean

/** A label key with no translation shows its last segment: the raw server code (same rule as `codeLabel`, D126). */
const labelText = (key: string, t: Translate, te: HasKey): string => (te(key) ? t(key) : key.slice(key.lastIndexOf('.') + 1))

export function renderText(text: I18nText, t: Translate, te: HasKey): string {
  const ages = Object.entries(text.ages ?? {}).map(([name, age]) => [name, t(`fleet.common.duration.${age.unit}`, { n: age.n })] as const)
  const labels = Object.entries(text.labels ?? {}).map(([name, key]) => [name, labelText(key, t, te)] as const)
  const lists = Object.entries(text.lists ?? {}).map(([name, keys]) =>
    [name, keys.map((key) => labelText(key, t, te)).join(t('fleet.dashboard.attention.listSeparator'))] as const)
  const names = Object.entries(text.names ?? {}).map(([name, values]) => [name, values.join(t('fleet.dashboard.attention.listSeparator'))] as const)
  return t(text.key, {
    ...(text.params ?? {}), ...Object.fromEntries(ages), ...Object.fromEntries(labels), ...Object.fromEntries(lists),
    ...Object.fromEntries(names),
  })
}

export interface AttentionMessage {
  /** Replaces the subject name on the first line, for an item whose name alone says nothing. */
  title?: I18nText
  /** The line under the subject; null for a runner item, whose conditions are the message. */
  summary: I18nText | null
  details: I18nText[]
  /** Misfit runners beyond the ones listed (reasonsTotal minus the shown reasons). */
  more: number
}

const A = 'fleet.dashboard.attention'
const known = (list: readonly string[], value: string | undefined): value is string => value !== undefined && list.includes(value)

/** The runner name, or the translated "Unknown" when the API had none (a deleted runner). */
const runnerArg = (name: string | null | undefined): Pick<I18nText, 'params' | 'labels'> =>
  name ? { params: { runner: name } } : { labels: { runner: 'fleet.common.unknown' } }

function conditionText(c: RunnerCondition): I18nText {
  switch (c.type) {
    case 'offline':
      return (c.jobsHeld ?? 0) > 0 ? { key: `${A}.condition.offlineHolding`, params: { n: c.jobsHeld ?? 0 } } : { key: `${A}.condition.offline` }
    case 'credential':
      return { key: `${A}.condition.credential.${known(CREDENTIAL_WHY, c.why) ? c.why : 'unavailable'}`, params: { provider: c.providerId ?? '-' } }
    case 'stale_nax':
      return { key: `${A}.condition.staleNax`, params: { version: c.version ?? '-', latest: c.latest ?? '-' } }
    case 'interaction': {
      const params = { plugin: c.plugin ?? '-', code: c.code ?? '-' }
      return c.profile
        ? { key: `${A}.condition.interaction.profile`, params: { ...params, profile: c.profile } }
        : { key: `${A}.condition.interaction.base`, params }
    }
    case 'configuration':
      return { key: `${A}.condition.configuration` }
    case 'unresponsive':
      return { key: `${A}.condition.unresponsive`, params: { n: c.ignoredCancels ?? 0 } }
    default:
      return { key: `${A}.condition.unknown`, params: { code: c.type } }
  }
}

function unplaceable(item: AttentionItem): AttentionMessage {
  const reasons = item.reasons ?? []
  const verdict = known(UNPLACEABLE_VERDICTS, item.verdict) ? item.verdict : 'unknown'
  return {
    summary: { key: `${A}.verdict.${verdict}` },
    details: reasons.map((r) => ({ key: `${A}.misfitOn`, params: { runner: r.runnerName }, labels: { reason: `fleet.misfit.${r.reason}` } })),
    more: Math.max(0, (item.reasonsTotal ?? reasons.length) - reasons.length),
  }
}

function secretStore(item: AttentionItem): AttentionMessage {
  if (!known(SECRET_STORE_STATES, item.state)) return { summary: { key: `${A}.unknown` }, details: [], more: 0 }
  const levels = (item.levels ?? []).map((level) => `secrets.levels.${level}`)
  return {
    title: { key: `${A}.secretStore.${item.state}`, params: { store: item.storeId ?? item.subjectName } },
    summary: { key: `${A}.secretStore.body` },
    details: levels.length > 0 ? [{ key: `${A}.secretStore.levels`, lists: { levels } }] : [],
    more: 0,
  }
}

/** A left-over copy stuck on a token says where one is set: its secret's screen, the usual way in, has gone. */
function ciSyncKey(item: AttentionItem): string {
  if (item.subjectType !== 'ci_target') return 'failed'
  if (item.failure === 'token_missing') return 'orphanTokenMissing'
  return item.failure === 'token_invalid' ? 'orphanTokenInvalid' : 'orphan'
}

function ciSyncFailure(item: AttentionItem): AttentionMessage {
  return {
    summary: {
      key: `${A}.ciSync.${ciSyncKey(item)}`,
      params: { n: item.failedTargets ?? 1, name: item.subjectName },
      labels: { reason: ciFailureReasonKey(item.failure) },
      names: { repos: item.repos ?? [] },
    },
    details: [],
    more: 0,
  }
}

/**
 * US-010: a heartbeat that is late or reported a failure. The age runs from `since` — the due time
 * for a late one, the failed ping for a failure — to `now`, both on the server's clock; a value this
 * web does not know says it needs attention rather than printing a key path.
 */
function heartbeatMessage(item: AttentionItem, now: Date): AttentionMessage {
  const why = item.heartbeat === 'late' || item.heartbeat === 'failed' ? item.heartbeat : null
  if (why === null) return { summary: { key: `${A}.unknown` }, details: [], more: 0 }
  return {
    summary: { key: `${A}.heartbeat.${why}`, ages: { age: ageParts(item.since, now) ?? secParts(0) } },
    details: [],
    more: 0,
  }
}

/** US-013: how many of a run's timed-out jobs a line names before it counts the rest. */
const CI_JOBS_SHOWN = 3

/**
 * US-013: a CI run that ran out of time. The state says what became of it — the first attempt, a
 * rerun in flight, or a run that failed again — and names the jobs that hit the limit, three of them
 * at most. Only the first attempt says why it is not rerun: a run that was rerun is not blocked.
 * A run this web does not know (no `ciRun`, or a state a newer API added) needs attention.
 */
function releaseWatchMessage(item: AttentionItem, now: Date): AttentionMessage {
  if (item.kind === 'work_unreleased') {
    const release = item.release
    if (!release) return { summary: { key: `${A}.unknown` }, details: [], more: 0 }
    return oneReleaseWork(release.commits, release.tag, ageParts(item.since, now) ?? secParts(0))
  }
  const environment = item.environment
  if (!environment || (environment.state !== 'behind' && environment.state !== 'unread')) {
    return { summary: { key: `${A}.unknown` }, details: [], more: 0 }
  }
  if (environment.state === 'unread') return { summary: { key: `${A}.releaseUndeployed.unread` }, details: [], more: 0 }
  if (!environment.version || !environment.tag) return { summary: { key: `${A}.unknown` }, details: [], more: 0 }
  return { summary: { key: `${A}.releaseUndeployed.behind`, params: { version: environment.version, tag: environment.tag } }, details: [], more: 0 }
}

function oneReleaseWork(commits: number, tag: string, age: AgeParts): AttentionMessage {
  return { summary: { key: commits === 1 ? `${A}.workUnreleasedOne` : `${A}.workUnreleased`, params: { commits, tag }, ages: { age } }, details: [], more: 0 }
}

function ciTimedOut(item: AttentionItem): AttentionMessage {
  const run = item.ciRun
  const state = known(CI_RUN_ATTENTION_STATES, run?.state) ? run.state : null
  if (run === undefined || run === null || state === null) return { summary: { key: `${A}.unknown` }, details: [], more: 0 }
  const jobs = run.jobs ?? []
  const shown = jobs.slice(0, CI_JOBS_SHOWN)
  const rest = jobs.length - shown.length
  const details: I18nText[] = []
  if (state === 'timed_out' && run.blockedBy === 'failure') details.push({ key: `${A}.ciRun.notRerunFailure` })
  if (state === 'timed_out' && run.blockedBy === 'cancelled') details.push({ key: `${A}.ciRun.notRerunCancelled` })
  return {
    summary: { key: `${A}.ciRun.${state}${rest > 0 ? 'More' : ''}`, params: { n: rest }, names: { jobs: shown } },
    details,
    more: 0,
  }
}

/** D418: the words for one attention item, from its structured fields only (the API sends no prose, spec §2). */
export function attentionMessage(item: AttentionItem, generatedAt: string, now: Date): AttentionMessage {
  const one = (summary: I18nText): AttentionMessage => ({ summary, details: [], more: 0 })
  switch (item.kind) {
    case 'job_silent':
      return one({
        key: item.stage === 'starting' ? `${A}.notStarted` : `${A}.silent`,
        ...runnerArg(item.runnerName),
        ages: { age: secParts(liveSec(item.silentSec, generatedAt, now)) },
      })
    case 'job_waiting_approval':
      return one({ key: `${A}.approvals`, params: { n: item.pending ?? 0 }, ages: { age: secParts(liveSec(item.oldestSec, generatedAt, now)) } })
    case 'job_long':
      return one({
        key: `${A}.jobLong.body`,
        ...runnerArg(item.runnerName),
        ages: { age: secParts(liveSec(item.runningSec, generatedAt, now)) },
      })
    case 'job_unplaceable':
      return unplaceable(item)
    case 'secret_store_unavailable':
      return secretStore(item)
    case 'ci_sync_failed':
      return ciSyncFailure(item)
    case 'heartbeat_late':
      return heartbeatMessage(item, now)
    case 'ci_timed_out':
      return ciTimedOut(item)
    case 'work_unreleased':
    case 'release_undeployed':
      return releaseWatchMessage(item, now)
    case 'job_leftover':
      return item.leftover
        ? one({
          key: `${A}.jobLeftover`,
          params: { n: item.leftover.processes, ...runnerArg(item.runnerName).params },
          labels: runnerArg(item.runnerName).labels,
          names: { programs: item.leftover.programs },
        })
        : one({ key: `${A}.unknown` })
    case 'runner_unhealthy': {
      // A runner item without conditions (a newer API) must still say something.
      const details = (item.conditions ?? []).map(conditionText)
      return details.length > 0 ? { summary: null, details, more: 0 } : one({ key: `${A}.unknown` })
    }
    default:
      return one({ key: `${A}.unknown` })
  }
}

/** Anything but `error` reads as a warning (D415: a newer severity never hides an item). */
export function severityOf(item: AttentionItem): Severity {
  return item.severity === 'error' ? 'error' : 'warning'
}

/**
 * R3-32: a project viewer's configuration line is collapsed by the API (B5), so its detail is only on the admin
 * dashboard. A viewer who holds that dashboard gets a link to it. Never a runner link: project scope has none.
 */
export function attentionAdminHref(item: AttentionItem, scope: ScopeKind, adminHref: string | null | undefined): string | null {
  if (scope !== 'project' || !adminHref || item.subjectType !== 'runner') return null
  return item.conditions?.some((c) => c.type === 'configuration') ? adminHref : null
}

/**
 * R3-33: the job's reason under its state chip, unless it only repeats the state ("cancelled" under "Cancelled").
 */
export function visibleStateReason(state: string, reason: string | null | undefined): string | null {
  const text = reason?.trim() ?? ''
  if (text === '') return null
  return text.toLowerCase() === state.trim().toLowerCase() ? null : text
}

const projectSecretsPath = (slug: string): string => `/${slug}/settings?tab=secrets`

/** D419: where an attention item leads; null renders the subject as plain text. */
export function attentionLink(item: AttentionItem, scope: ScopeKind, canReadSecrets = false): string | null {
  if (item.subjectType === 'runner') return scope === 'global' ? '/admin/fleet/runners' : null
  // US-010: a heartbeat belongs to the installation, so it is managed on the Operator page, admin only.
  if (item.subjectType === 'heartbeat' || item.subjectType === 'environment') return scope === 'global' ? '/admin/operator' : null
  // US-012: a repository finding links only to the API-provided HTTPS comparison.
  if (item.subjectType === 'repo') return httpsUrl(item.release?.url)
  // US-013: a CI run links to its page on GitHub, and only over https whatever the API stored.
  if (item.subjectType === 'ci_run') return httpsUrl(item.ciRun?.url)
  // The secrets page needs its own permission; the dashboard's alone would lead to a no-access page.
  if (item.subjectType === 'secret_store') return scope === 'global' && canReadSecrets ? '/admin/fleet/secrets' : null
  // The secrets screens: the secret's project, or the admin's for a global one. A left-over copy names its
  // repo's project, which only that project's own dashboard is sure the viewer can open.
  if (item.subjectType === 'ci_target') return scope === 'project' && item.projectSlug ? projectSecretsPath(item.projectSlug) : null
  if (item.subjectType === 'secret') {
    if (item.projectSlug !== null) return projectSecretsPath(item.projectSlug)
    return scope === 'global' && canReadSecrets ? '/admin/fleet/secrets' : null
  }
  if (item.projectSlug === null) return null
  // P3b US-007: a job waiting on approvals opens the project's engine inbox, not the fleet one.
  if (item.kind === 'job_waiting_approval') return `/${item.projectSlug}/approvals`
  return jobPath(item.projectSlug, item.subjectId)
}

export interface DigestChip {
  id: string
  text: I18nText
  tone: ChipTone
}

/** D424: admin credential chips from the dashboard digest, reusing the Runners page chip keys. */
export function digestChips(creds: readonly DashboardCredential[]): DigestChip[] {
  return creds.map((c): DigestChip => {
    const id = `credential:${c.providerId}`
    const provider = { provider: c.providerId }
    if (!c.available) return { id, tone: 'bad', text: { key: 'fleet.dashboard.runners.credentialUnavailable', params: provider } }
    if (c.kind === null) return { id, tone: 'ok', text: { key: 'fleet.dashboard.runners.credentialServed', params: provider } }
    const labels = { kind: `fleet.runners.chip.kind.${c.kind}` }
    const expires = c.expiresAt ? c.expiresAt.slice(0, 10) : null
    if (c.expired) {
      return expires
        ? { id, tone: 'warn', text: { key: 'fleet.runners.chip.credentialExpired', params: { ...provider, expires }, labels } }
        : { id, tone: 'warn', text: { key: 'fleet.dashboard.runners.credentialExpiredUndated', params: provider, labels } }
    }
    return expires
      ? { id, tone: 'ok', text: { key: 'fleet.runners.chip.credentialExpires', params: { ...provider, expires }, labels } }
      : { id, tone: 'ok', text: { key: 'fleet.runners.chip.credential', params: provider, labels } }
  })
}
