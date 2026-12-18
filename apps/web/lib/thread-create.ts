import * as z from 'zod'
import type { FleetRunnerSummary } from '~/lib/fleet-types'
import type { AcpProbeErrorCode, ChatThreadKind, ThreadAcpOffer, ThreadAgent, ThreadBackend, ThreadMode } from '~/lib/thread-types'
import { FEATURE_RE } from '~/lib/fleet-dispatch'
import { newClientMessageId } from '~/lib/thread-view'

type Translate = (key: string) => string

export interface ThreadCreateValues {
  kind: ChatThreadKind
  repoId: string
  baseRef: string
  feature: string
  title: string
  maxCostUsd: string | number
  /** The chosen agent: `native` or one ACP agent (thread-agents-modes US-011). */
  agent: AgentChoiceKey
  /** REPO and PROJECT threads; a WORKSPACE thread is always `read` (thread-grow-in-place US-015). */
  mode: ThreadMode
  model: string
  effort: string
}

/**
 * The create request body, discriminated by `kind` exactly as the API reads it: a PROJECT thread
 * carries no repository fields at all (a stale value in a hidden form field must never leak), while
 * both a REPO and a PROJECT thread carry their `mode` (thread-grow-in-place US-015).
 */
export type CreateThreadBody =
  | { kind: 'REPO'; repoId: string; feature: string; title: string; maxCostUsd: number; backend: ThreadBackend; mode: ThreadMode; baseRef?: string; ticketRef?: string }
  | { kind: 'PROJECT'; title: string; maxCostUsd: number; backend: ThreadBackend; mode: ThreadMode }

// ── Agents (thread-agents-modes US-011) ──────────────────────────────────────────────────────────

/** What the agent select offers: the runner's own backend, or one ACP agent. */
export type AgentChoiceKey = 'native' | ThreadAgent

/** Why an agent cannot be picked; each one has its own `fleet.threads.new.agent.reason.*` copy. */
export type AgentUnavailableReason = 'notInstalled' | 'notLoggedIn' | 'notReady'

/** Probe details aggregated from eligible launchable offers that are not confirmed ready. */
export interface AgentProbeState {
  code: AcpProbeErrorCode | null
  checkedAt: string | null
  runnerIds: string[]
}

/** One option of the agent select, with the models and efforts the chosen agent offers. */
export interface AgentChoice {
  agent: AgentChoiceKey
  available: boolean
  /** Set only while the agent is unavailable, so a caller never reads a stale reason. */
  reason: AgentUnavailableReason | null
  probe?: AgentProbeState
  /** One catalog per ready ACP runner. Never mix one runner's models with another's efforts. */
  offers?: Pick<ThreadAcpOffer, 'models' | 'efforts'>[]
  /** Union of keyed per-model efforts from confirmed offers that list each model. */
  modelEfforts?: Record<string, string[]>
  /** Native models already configured on at least one eligible runner. */
  configured?: string[]
  models: string[]
  efforts: string[]
}

/** The select's options, in the order the form renders them. */
export const AGENT_CHOICE_KEYS: readonly AgentChoiceKey[] = ['native', 'claude', 'codex', 'cursor']

/** The native effort ids the API accepts for a native backend (`NATIVE_EFFORT_RE` there). */
const NATIVE_EFFORT_VALUES: readonly string[] = ['', 'low', 'medium', 'high', 'xhigh']

/**
 * Mirrors of `ACP_MODEL_ID_RE` / `ACP_EFFORT_RE` in packages/fleet-protocol/src/threads.ts (which the
 * API mirrors in thread-jobs.ts): an ACP model may carry nax's `[...]` option suffix, and an ACP
 * effort is any short lowercase id the agent advertises.
 */
const ACP_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@=,[\]-]{0,127}$/
const ACP_EFFORT_RE = /^[a-z0-9_-]{1,32}$/

const ACP_AGENTS: readonly ThreadAgent[] = ['claude', 'codex', 'cursor']

/** True for a value the agent select can produce (`native` included). */
export function isAgentChoiceKey(value: unknown): value is AgentChoiceKey {
  return value === 'native' || ACP_AGENTS.includes(value as ThreadAgent)
}

/** The i18n key of an agent's label ("Claude Code"). */
export function agentLabelKey(agent: AgentChoiceKey): string {
  return `fleet.threads.new.agent.${agent}`
}

/** The i18n key of an unavailable agent's reason ("Not logged in"). */
export function agentReasonKey(reason: AgentUnavailableReason): string {
  return `fleet.threads.new.agent.reason.${reason}`
}

/** A native effort id is translated; an ACP agent's own effort ids (`minimal`, say) are shown raw. */
export function effortLabel(effort: string, t: Translate): string {
  return NATIVE_EFFORT_VALUES.includes(effort) ? t(`fleet.threads.new.effort.${effort}`) : effort
}

/** The modes the project thread form offers: Read is always allowed, the others follow their key. */
export function threadModeChoices(can: (key: string) => boolean): ThreadMode[] {
  return [
    'read',
    ...(can('thread.mode.ask') ? ['ask' as const] : []),
    ...(can('thread.mode.full') ? ['full' as const] : []),
  ]
}

const sortedUnion = (lists: ReadonlyArray<readonly string[]>): string[] =>
  [...new Set(lists.flat())].sort((a, b) => a.localeCompare(b))

/**
 * The agents the new-thread form can offer for one scope, each with the models and efforts it adds to
 * the picker. Eligibility keeps the online/enabled/scope-capability filters the model list has always
 * used.
 *
 * Readiness is the eligible runners' `acp` list and nothing else: that list is what placement admits an
 * ACP thread against (`threadBackends.acp`), and a runner puts an agent in it only when the agent is both
 * launchable and logged in. The `acpOffers` discovery detail therefore never decides *whether* an agent
 * can be started — an offer, even a logged-in one, cannot enable an agent that no eligible runner lists
 * as ready. Offers supply the models and efforts of a ready agent, and the reason an agent that is not
 * ready cannot be:
 *
 * - `notInstalled` — no eligible runner reports the agent launchable,
 * - `notLoggedIn` — it is launchable, but every launchable offer says `loggedIn: false`,
 * - `notReady` — it is launchable, but no eligible runner reports it ready (the login is unconfirmed, or
 *   the runner listed no readiness for it at all).
 *
 * A runner that sends no `acpOffers` is still authoritative through its `acp` list; its models are then
 * unknown and the form offers the agent's own default.
 */
export function eligibleAgents(runners: readonly FleetRunnerSummary[], kind: ChatThreadKind): AgentChoice[] {
  const eligible = runners.filter(runner => runner.online && runner.enabled && scopeCapability(runner, kind))
  const offersFor = (agent: ThreadAgent): ThreadAcpOffer[] =>
    eligible.flatMap(runner => runner.threadBackends?.acpOffers?.filter(offer => offer.agent === agent) ?? [])
  const ready = (agent: ThreadAgent): boolean =>
    eligible.some(runner => (runner.threadBackends?.acp ?? []).includes(agent))

  return AGENT_CHOICE_KEYS.map((agent) => {
    if (agent === 'native') {
      const configured = sortedUnion(eligible.map(runner => runner.threadBackends?.native ?? []))
      // B2: each runner's own two lists, united. A report sheds its catalog tail to stay under the cap, so the catalog
      // can be shorter than `native`; preferring one list would hide models the runner still serves (and that placement
      // still admits). `configured` is a subset of `models` either way, so those models keep their Configured group.
      const models = sortedUnion(eligible.map(runner => [
        ...(runner.threadBackends?.native ?? []),
        ...(runner.threadBackends?.nativeCatalog ?? []),
      ]))
      return {
        agent,
        available: models.length > 0,
        reason: models.length > 0 ? null : 'notInstalled',
        configured,
        models,
        efforts: [...NATIVE_EFFORT_VALUES].filter(effort => effort !== ''),
      }
    }
    const available = ready(agent)
    const offers = offersFor(agent)
    const launchable = offers.filter(offer => offer.launchable)
    // Readiness and the confirmed offer must come from the same runner, as in servesThreadBackend.
    const confirmed = eligible.flatMap(({ threadBackends }) =>
      threadBackends?.acp?.includes(agent)
        ? threadBackends.acpOffers?.filter(offer => offer.agent === agent && offer.launchable && offer.loggedIn === true) ?? []
        : [])
    const reason: AgentUnavailableReason | null = available
      ? null
      : launchable.length === 0
        ? 'notInstalled'
        : launchable.every(offer => offer.loggedIn === false) ? 'notLoggedIn' : 'notReady'
    const confirmedRunners = eligible.flatMap((runner) => {
      const { threadBackends } = runner
      if (!threadBackends?.acp?.includes(agent)) return []
      const runnerOffers = threadBackends.acpOffers?.filter(offer => offer.agent === agent && offer.launchable && offer.loggedIn === true) ?? []
      return runnerOffers.map(offer => ({ threadBackends, offer }))
    })
    const effortSets = new Map<string, string[]>()
    for (const { threadBackends, offer } of confirmedRunners) {
      const perAgentEfforts = threadBackends.acpModelEfforts
      if (!perAgentEfforts || !Object.hasOwn(perAgentEfforts, agent)) continue
      const agentEfforts = perAgentEfforts[agent]
      if (!agentEfforts) continue
      for (const model of offer.models) {
        if (!Object.hasOwn(agentEfforts, model)) continue
        const union = effortSets.get(model) ?? []
        for (const effort of agentEfforts[model] ?? []) {
          if (!union.includes(effort)) union.push(effort)
        }
        effortSets.set(model, union)
      }
    }
    const modelEfforts = Object.fromEntries(effortSets)
    const unavailableOffers = eligible.flatMap((runner) => {
      const offer = runner.threadBackends?.acpOffers?.find(item => item.agent === agent && item.launchable && item.loggedIn !== true)
      return offer ? [{ runnerId: runner.id, offer }] : []
    })
    const latest = unavailableOffers.reduce<typeof unavailableOffers[number] | undefined>((current, item) => {
      if (!item.offer.checkedAt) return current
      if (!current?.offer.checkedAt || Date.parse(item.offer.checkedAt) > Date.parse(current.offer.checkedAt)) return item
      return current
    }, undefined)
    const probe: AgentProbeState | undefined = !available && reason !== 'notInstalled'
      ? {
          code: latest?.offer.lastError?.code ?? null,
          checkedAt: latest?.offer.checkedAt ?? null,
          runnerIds: unavailableOffers.map(item => item.runnerId),
        }
      : undefined
    return {
      agent,
      available,
      reason,
      ...(probe ? { probe } : {}),
      offers: confirmed,
      ...(effortSets.size ? { modelEfforts } : {}),
      models: sortedUnion(confirmed.map(offer => offer.models)),
      efforts: sortedUnion(confirmed.map(offer => offer.efforts)),
    }
  })
}

export function backendSelectionAvailable(option: AgentChoice | undefined, model = '', effort = ''): boolean {
  if (!option?.available) return false
  if (option.agent === 'native') {
    return option.models.length > 0 && (!model || option.models.includes(model))
      && (!effort || option.efforts.includes(effort))
  }
  if (model && option.modelEfforts && Object.hasOwn(option.modelEfforts, model)) {
    return effort !== '' && option.modelEfforts[model]?.includes(effort) === true
      && option.offers?.some(offer => offer.models.includes(model)) === true
  }
  if (!model && !effort) return true
  return option.offers?.some(offer => (!model || offer.models.includes(model))
    && (!effort || offer.efforts.includes(effort))) === true
}

/** One form-field problem of the backend block; a `superRefine` turns each into a zod issue. */
export interface BackendFieldIssue { path: 'model' | 'effort'; message: string }

/**
 * Auto omits the model on either backend. A native effort comes from the fixed set,
 * while an explicit ACP model or effort follows the agent's wider grammar.
 */
export function backendFieldIssues(
  values: { agent?: string; model?: string; effort?: string },
  t: Translate,
): BackendFieldIssue[] {
  const model = (values.model ?? '').trim()
  const effort = (values.effort ?? '').trim()
  const agent = isAgentChoiceKey(values.agent) ? values.agent : 'native'
  if (agent === 'native') {
    const issues: BackendFieldIssue[] = []
    if (!NATIVE_EFFORT_VALUES.includes(effort)) issues.push({ path: 'effort', message: t('fleet.threads.new.validation.invalid') })
    return issues
  }
  const issues: BackendFieldIssue[] = []
  if (model.length > 0 && !ACP_MODEL_ID_RE.test(model)) issues.push({ path: 'model', message: t('fleet.threads.new.validation.invalid') })
  if (effort.length > 0 && !ACP_EFFORT_RE.test(effort)) issues.push({ path: 'effort', message: t('fleet.threads.new.validation.invalid') })
  return issues
}

/** The backend the chosen agent produces: native, or `acp` with the agent and its own model/effort. */
export function toThreadBackend(values: { agent?: string; model: string; effort: string }): ThreadBackend {
  const model = values.model.trim()
  const effort = values.effort.trim()
  const agent = isAgentChoiceKey(values.agent) ? values.agent : 'native'
  if (agent === 'native') {
    return { kind: 'native', ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
  }
  return { kind: 'acp', agent, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
}

export function buildThreadCreateSchema(t: Translate) {
  const invalid = t('fleet.threads.new.validation.invalid')
  return z.object({
    kind: z.enum(['REPO', 'PROJECT']).default('REPO'),
    // The scope decides which of these are required; a PROJECT form leaves them empty (or stale).
    repoId: z.string().default(''),
    baseRef: z.string().default(''),
    feature: z.string().default(''),
    title: z.string().min(1, t('fleet.threads.new.validation.title')).max(200, t('fleet.threads.new.validation.title'))
      .refine(value => !Array.from(value).some(character => {
        const code = character.charCodeAt(0)
        return code <= 0x1f || code === 0x7f
      }), t('fleet.threads.new.validation.title')),
    maxCostUsd: z.coerce.number().gt(0, invalid).max(10_000, invalid)
      .refine(value => Math.abs(value * 10_000 - Math.round(value * 10_000)) < 1e-6, invalid),
    // The chosen agent decides which backend the body carries and which model/effort rules apply.
    agent: z.enum(['native', 'claude', 'codex', 'cursor']).default('native'),
    mode: z.enum(['read', 'ask', 'full']).default('read'),
    // Length caps keep a pasted value bounded; `backendFieldIssues` decides what each agent accepts.
    model: z.string().max(128).default(''),
    effort: z.string().max(32).default(''),
    // R3-27: optional; sent as the thread's first message after create (firstMessageBody), never in the create body.
    firstMessage: z.string().default('')
      .refine(value => value.trim() === '' || new TextEncoder().encode(value.trim()).byteLength <= 32768, t('fleet.threads.message.tooLong')),
  }).superRefine((values, ctx) => {
    for (const issue of backendFieldIssues(values, t)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [issue.path], message: issue.message })
    }
    // A PROJECT thread has no repository, base ref or feature: those rules run only for REPO
    // (S5b 1a-R4), and each issue lands on the field so the form shows it there.
    if (values.kind !== 'REPO') return
    if (values.repoId.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['repoId'], message: t('fleet.threads.new.validation.repoRequired') })
    }
    if (values.baseRef.length > 255) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['baseRef'], message: t('fleet.threads.new.validation.baseRef') })
    }
    if (values.feature.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['feature'], message: t('fleet.threads.new.validation.featureRequired') })
    }
    else if (!FEATURE_RE.test(values.feature) || values.feature.includes('..')) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['feature'], message: t('fleet.threads.new.validation.feature') })
    }
  })
}

export type ThreadCreateFormValues = z.infer<ReturnType<typeof buildThreadCreateSchema>>

/** What a message draft may carry beside its text (thread-images US-014). */
export interface ThreadMessageOptions {
  /**
   * The draft has at least one uploaded image attached. The API accepts an empty text then (the images are the
   * message), so the non-empty rule is the only thing this option changes.
   */
  hasImages?: boolean
}

/**
 * US-007: the shared message-input schema for the thread composer and the question-card answer.
 * Trimmed text, non-empty, at most 32768 UTF-8 bytes (the API's limit, `THREAD_LIMITS.messageMaxBytes`).
 * A bare `z.string()` schema (not an object wrapper): `useField` validates the field value itself.
 *
 * thread-images US-014: `options.hasImages` drops the non-empty rule, because that draft travels with its images.
 * The translator stays the first argument and the UTF-8 cap always applies, so a caller that passes no options
 * (the question card's answer) keeps requiring text.
 */
export function buildThreadMessageSchema(t: Translate, options: ThreadMessageOptions = {}) {
  const trimmed = z.string().trim()
  /** The UTF-8 cap, chained last so both forms refuse the same over-length draft. */
  const withMaxBytes = (schema: z.ZodString) =>
    schema.refine(value => new TextEncoder().encode(value).byteLength <= 32768, t('fleet.threads.message.tooLong'))
  // The non-empty rule sits before the cap, exactly as the text-only form always had it.
  return options.hasImages === true
    ? withMaxBytes(trimmed)
    : withMaxBytes(trimmed.min(1, t('fleet.threads.message.required')))
}

/**
 * R3-27: the body of the first message a new thread gets after create, or null when the field is blank. The client
 * message id is the composer's own (base-36, within the API's `^[A-Za-z0-9_-]{1,64}$`), so it needs no secure context.
 */
export function firstMessageBody(value: string, imageIds: string[] = []): { text: string; clientMessageId: string; imageIds?: string[] } | null {
  const text = value.trim()
  if (text === '' && imageIds.length === 0) return null
  return {
    text,
    clientMessageId: newClientMessageId(),
    ...(imageIds.length > 0 ? { imageIds } : {}),
  }
}

export function toCreateThreadBody(values: ThreadCreateValues, ticketRef?: string | null): CreateThreadBody {
  const baseRef = values.baseRef.trim()
  const backend = toThreadBackend(values)
  const title = values.title
  const maxCostUsd = Number(values.maxCostUsd)
  // A PROJECT body has no repository keys at all, so a REPO value left in a hidden field cannot leak.
  // thread-grow-in-place US-015: a PROJECT thread carries the mode the person chose, as a REPO one does.
  if (values.kind === 'PROJECT') return { kind: 'PROJECT', title, maxCostUsd, backend, mode: threadModeOf(values.mode) }
  return {
    kind: 'REPO',
    repoId: values.repoId,
    feature: values.feature,
    title,
    maxCostUsd,
    backend,
    mode: threadModeOf(values.mode),
    ...(baseRef ? { baseRef } : {}),
    ...(typeof ticketRef === 'string' && ticketRef.length > 0 ? { ticketRef } : {}),
  }
}

/** The mode a create body carries; anything the form did not set is the default `read`. */
function threadModeOf(value: unknown): ThreadMode {
  return value === 'ask' || value === 'full' ? value : 'read'
}

/** The one scope capability a runner must advertise to host a thread of this kind (S5b). */
function scopeCapability(runner: FleetRunnerSummary, kind: ChatThreadKind): boolean {
  if (kind === 'PROJECT') return runner.projectThreads
  // A WORKSPACE thread runs with no checkout, so only a runner advertising it may offer a model;
  // REPO needs no extra capability.
  if (kind === 'WORKSPACE') return runner.workspaceThreads
  return true
}

/**
 * The native models offered by the eligible runners of one scope: union, deduplicated and sorted.
 * This is the agent select's `native` option (US-011); the ACP agents offer their own lists.
 */
export function eligibleModels(runners: readonly FleetRunnerSummary[], kind: ChatThreadKind): string[] {
  return eligibleAgents(runners, kind).find(choice => choice.agent === 'native')?.models ?? []
}
