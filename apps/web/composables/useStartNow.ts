import { getCurrentScope, onScopeDispose, ref } from 'vue'
import type { Ref } from 'vue'
import { extractApiError } from '~/composables/useApi'
import type { ThreadController } from '~/lib/thread-controller'
import type { ThreadSlotHolder } from '~/lib/thread-types'

export interface StartNowHandle {
  /** Confirm, recheck the queue and stop the holder's turn so the queued turn can start. */
  startNow: (holder: ThreadSlotHolder) => Promise<void>
  /** True from the click until the flow settles; the notice's button is disabled while it is. */
  freeingSlot: Ref<boolean>
}

/**
 * US-007: the Start now flow, shared by the project thread page and the workspace thread page.
 *
 * The queued notice offers Start now per holder, and `canStop` is the page's own answer to whether this
 * viewer may interrupt that holder (the project page reads its project keys, the workspace page its home
 * project's). The flow itself is the same everywhere: ask, then re-read the queue before stopping — the
 * holder's turn can end while the dialog is open, so anything but the same job holding the same turn is
 * a refusal — and report the stop as requested, held for approval, or refused.
 *
 * `canStop` is checked first: a holder this viewer may not interrupt is refused before the dialog opens.
 * Both `canStop` and the controller are called from the click handler, never during setup, so the
 * composable's `useConfirm`, `useI18n` and `useAppToast` read the page's instance at setup time.
 *
 * branch fix B6: the flow fails closed when the page goes away. A dialog or a queue recheck can stay
 * pending across an unmount, and a controller that was stopped meanwhile silently discards its read
 * (`reloadThread` leaves the old snapshot in `thread` when its epoch moved), so the stale queue would
 * still list the holder and post a stop for a queued turn that has already started. The disposed flag is
 * checked after the dialog and after the recheck, and `stopHolder` itself fences its own read on the
 * controller's epoch. Without a component scope (a plain function call) there is nothing to dispose.
 */
export function useStartNow(
  controller: Pick<ThreadController, 'thread' | 'reloadThread' | 'stopHolder'>,
  canStop: (holder: ThreadSlotHolder) => boolean,
): StartNowHandle {
  const { confirm } = useConfirm()
  const { t } = useI18n()
  const toast = useAppToast()
  const freeingSlot = ref(false)
  let disposed = false
  if (getCurrentScope()) onScopeDispose(() => { disposed = true })

  async function startNow(holder: ThreadSlotHolder): Promise<void> {
    const queuedId = controller.thread.value?.queuedTurn?.jobId
    // A queued turn can start on its own, and the holder's turn must still be a turn to stop.
    if (disposed || !queuedId || !holder.turnId || freeingSlot.value || !canStop(holder)) return
    freeingSlot.value = true
    try {
      if (!(await confirm({
        title: t('fleet.threads.queued.startNow'),
        body: t('fleet.threads.queued.stopConfirm', { title: holder.title }),
        confirmLabel: t('fleet.threads.queued.confirmStop'),
      }))) return
      if (disposed) return
      const rechecked = await controller.reloadThread()
      // A disposed page or an invalidated controller read cannot authorize interrupting another thread.
      if (disposed || rechecked === false) return
      const queue = controller.thread.value?.queuedTurn
      // The same queued turn must still be waiting and the same job must still hold the same turn: a
      // stop against a job that has already ended would fence on a turn nobody is running.
      if (queue?.jobId !== queuedId || !queue.reasons.some(row => row.holders?.some(h => h.jobId === holder.jobId && h.turnId === holder.turnId))) return
      const result = await controller.stopHolder(holder.id, holder.jobId, holder.turnId)
      if (result.pendingApproval) toast.success(t('fleet.threads.queued.stopPending', { id: result.pendingApproval }))
      else if (result.error !== undefined) toast.error(extractApiError(result.error))
      else if (result.ok) toast.success(t('fleet.threads.queued.stopRequested'))
      if (disposed) return
      await controller.reloadThread()
    }
    catch (error: unknown) {
      toast.error(extractApiError(error))
    }
    finally {
      freeingSlot.value = false
    }
  }

  return { startNow, freeingSlot }
}
