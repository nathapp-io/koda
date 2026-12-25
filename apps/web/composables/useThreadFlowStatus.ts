import { computed, onBeforeUnmount, onMounted, watch } from 'vue'
import type { Ref } from 'vue'
import { useFleetFlows } from '~/composables/useFleetFlows'
import { useThreadFlows } from '~/composables/useThreadFlows'
import { threadFlowStatus } from '~/lib/thread-flow-status'
import type { ThreadFlowStatus } from '~/lib/thread-flow-status'
import type { FleetFlowDto, FleetFlowJobDto, FlowRetryFacts } from '~/lib/fleet-flows'
import type { ChatMessageDto } from '~/lib/thread-types'

/** The key a viewer needs before its flow status may be read. */
const FLOW_READ = 'fleet.flow.read'
/** At most one refresh starts per window; requests inside it coalesce into one trailing run. */
const COALESCE_MS = 2_000
/** A live flow polls its overview while it is still moving. */
const POLL_MS = 20_000
const POLLING_KINDS: readonly string[] = ['running', 'needs', 'waiting_merge', 'approval']

/** A status read's shared list identity, so a refresh after a write does not join a read of the replaced list. */
interface InflightRead {
  promise: Promise<void>
  source: FleetFlowDto[]
}

/** Per thread, so two consumers of one thread join one flow list and overview read. */
const inflight = new Map<string, InflightRead>()
/** Per thread, bumped when a read must no longer commit (its permission was revoked). */
const generations = new Map<string, number>()

const generationOf = (key: string): number => generations.get(key) ?? 0

/** Drops any in-flight read's result: a read started before this call cannot write status. */
function invalidate(key: string): void {
  generations.set(key, generationOf(key) + 1)
  inflight.delete(key)
}

/**
 * US-003: the thread page's shared flow status. State lives in Nuxt's shared `useState`, and
 * concurrent `refresh` calls for one thread join one read (the `useThreadFlows` pattern).
 */
export function useThreadFlowStatus(slug: string, threadId: string) {
  const key = `${slug}:${threadId}`
  const status = useState<ThreadFlowStatus | null>(`thread-flow-status:${key}`, () => null)
  const threadFlows = useThreadFlows(slug, threadId)
  const fleetFlows = useFleetFlows(slug)
  const { permissions } = useProjectPermissions(slug)

  async function read(generation: number, entry: InflightRead): Promise<void> {
    const stale = (): boolean => generationOf(key) !== generation
    if (!permissions.value.has(FLOW_READ)) {
      status.value = null
      return
    }
    await threadFlows.load()
    if (stale()) return
    const flows = threadFlows.records.value
    // The overview read belongs to this exact list snapshot; a concurrent write replaces the array.
    entry.source = flows
    const base = threadFlowStatus(flows, [])
    if (base === null) {
      if (!stale() && permissions.value.has(FLOW_READ) && threadFlows.records.value === flows) status.value = null
      return
    }
    let jobs: FleetFlowJobDto[] = []
    let retry: FlowRetryFacts = {}
    try {
      const overview = await fleetFlows.overview(base.flowId)
      jobs = overview.jobs
      retry = overview
    } catch {
      // An unreadable overview leaves the list-derived status with no current job or step start.
      jobs = []
    }
    if (stale() || !permissions.value.has(FLOW_READ)) return
    // Branch fix B6: a start or another load replaced the source records while the overview was pending. Never
    // commit the old list's status; queue a fresh read over the replacement.
    if (threadFlows.records.value !== flows) {
      void refresh()
      return
    }
    status.value = threadFlowStatus(flows, jobs, retry)
  }

  function refresh(): Promise<void> {
    const source = threadFlows.records.value
    const pending = inflight.get(key)
    if (pending !== undefined && pending.source === source) return pending.promise
    // Branch fix B6: a pending read captured records that a successful start has since replaced; it must not be
    // reused as the answer for the newer list (its delayed overview would commit the pre-start status).
    if (pending !== undefined) invalidate(key)
    const generation = generationOf(key)
    const entry: InflightRead = { source, promise: Promise.resolve() }
    const request: Promise<void> = read(generation, entry).finally(() => {
      if (inflight.get(key)?.promise === request) inflight.delete(key)
    })
    entry.promise = request
    inflight.set(key, entry)
    return request
  }

  return { status, refresh }
}

/**
 * US-003: drives refreshes of the shared flow status from the page's lifecycle. It does not
 * subscribe to project events itself — the page forwards its `onFleetJob` / `onResync`.
 */
export function useThreadFlowStatusDriver(
  slug: string,
  threadId: string,
  messages: Ref<ChatMessageDto[]>,
): { notifyFleetJob(): void; notifyResync(): void } {
  const { status, refresh } = useThreadFlowStatus(slug, threadId)
  const { permissions } = useProjectPermissions(slug)
  const canRead = computed(() => permissions.value.has(FLOW_READ))

  let lastStart = Number.NEGATIVE_INFINITY
  let trailingTimer: ReturnType<typeof setTimeout> | null = null
  let pendingTrailing = false
  let pollTimer: ReturnType<typeof setInterval> | null = null

  function start(): void {
    lastStart = Date.now()
    void refresh()
  }

  function cancelTrailing(): void {
    pendingTrailing = false
    if (trailingTimer !== null) {
      clearTimeout(trailingTimer)
      trailingTimer = null
    }
  }

  function schedule(): void {
    const elapsed = Date.now() - lastStart
    if (elapsed >= COALESCE_MS) {
      cancelTrailing()
      start()
      return
    }
    pendingTrailing = true
    if (trailingTimer !== null) return
    trailingTimer = setTimeout(() => {
      trailingTimer = null
      if (!pendingTrailing) return
      pendingTrailing = false
      start()
    }, COALESCE_MS - elapsed)
  }

  const systemCount = (): number => messages.value.filter(({ role }) => role === 'system').length

  onMounted(() => {
    schedule()
    pollTimer = setInterval(() => {
      const kind = status.value?.kind
      if (kind !== undefined && POLLING_KINDS.includes(kind)) schedule()
    }, POLL_MS)
  })

  onBeforeUnmount(() => {
    if (pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    cancelTrailing()
  })

  watch(systemCount, (count, previous) => {
    if (count > previous) schedule()
  })

  watch(canRead, (held, before) => {
    if (held && !before) schedule()
    else if (!held && before) {
      invalidate(`${slug}:${threadId}`)
      status.value = null
    }
  })

  function notifyFleetJob(): void {
    const current = status.value
    if (current === null || current.kind === 'done' || current.kind === 'stopped') return
    schedule()
  }

  function notifyResync(): void {
    schedule()
  }

  return { notifyFleetJob, notifyResync }
}
