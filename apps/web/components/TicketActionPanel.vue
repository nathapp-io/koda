<script setup lang="ts">
import { ref } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'
import { pendingApproval } from '~/lib/approval-requests'
import { requestFingerprint, useHeldRequests } from '~/composables/useHeldRequests'

type TicketAction = 'verify' | 'start' | 'fix' | 'verify-fix' | 'reject' | 'stop' | 'close'
type DialogAction = 'verify' | 'fix' | 'reject' | 'stop' | 'close' | 'verify-fix-approve' | 'verify-fix-fail'

interface Ticket {
  id: string
  ref: string
  status: 'CREATED' | 'VERIFIED' | 'IN_PROGRESS' | 'VERIFY_FIX' | 'CLOSED' | 'REJECTED'
  /** Computed by the API for the current user (M25); absent means no actions. */
  allowedActions?: TicketAction[] | string[]
  [key: string]: unknown
}

const props = defineProps<{
  secondary?: boolean
  /** On a board card: only these actions, side by side. */
  only?: Array<'verify-fix-approve' | 'verify-fix-fail' | 'stop'>
  /** The id of the title that tells these actions from the same ones on other cards. */
  describedBy?: string
  /** US-006: a deleted ticket takes no transitions — every action and its dialog is withdrawn. */
  readOnly?: boolean
  ticket: Ticket
  projectSlug: string
}>()

const emit = defineEmits<{
  (e: 'transition'): void
}>()

const { $api } = useApi()
const { t } = useI18n()
const toast = useAppToast()
const { hold, isHeld } = useHeldRequests()

/** One panel per card, so the id names the ticket there. */
const commentId = computed(() => props.only ? `ticket-action-comment-${props.ticket.ref}` : 'ticket-action-comment')
const isOpen = ref(false)
const comment = ref('')
const pendingAction = ref<DialogAction | null>(null)
/**
 * Bumped whenever the dialog opens or closes, so a response that lands after the person closed and reopened the
 * dialog cannot touch the newer dialog (or close it).
 */
let dialogGeneration = 0

const actions = computed(() => new Set<string>(props.ticket.allowedActions ?? []))
/** Stopping work asks for a reason, but does not need one. */
const commentOptional = computed(() => pendingAction.value === 'stop')
const canSubmit = computed(() => commentOptional.value || comment.value.trim().length > 0)

type PanelAction = DialogAction | 'start'

type PrimaryCandidate = 'verify' | 'start' | 'fix' | 'verify-fix-approve'

const PRIMARY_ORDER: PrimaryCandidate[] = ['verify', 'start', 'fix', 'verify-fix-approve']

function actionLabel(action: PanelAction): string {
  switch (action) {
    case 'verify': return t('tickets.actions.verify')
    case 'start': return t('tickets.actions.start')
    case 'fix': return t('tickets.actions.submitFix')
    case 'verify-fix-approve': return t('tickets.actions.approveFix')
    case 'verify-fix-fail': return t('tickets.actions.failFix')
    case 'close': return t('tickets.actions.close')
    case 'stop': return t('tickets.actions.stop')
    case 'reject': return t('tickets.actions.reject')
    default: return action
  }
}

function openCloseDialog() {
  openDialog('close')
}

function openApproveFixDialog() {
  openDialog('verify-fix-approve')
}

const primaryAction = computed<PrimaryCandidate | null>(() => {
  for (const action of PRIMARY_ORDER) {
    if (action === 'verify-fix-approve') {
      if (actions.value.has('verify-fix')) return action
    } else if (actions.value.has(action)) {
      return action
    }
  }
  return null
})

const primaryRun = computed<() => void>(() => {
  const action = primaryAction.value
  if (action === 'start') return handleStart
  if (action === 'verify-fix-approve') return openApproveFixDialog
  if (action === 'verify' || action === 'fix') return () => openDialog(action)
  return () => {}
})

const secondaryActions = computed<Array<{ key: DialogAction; label: string; run: () => void }>>(() => {
  const items: Array<{ key: DialogAction; label: string; run: () => void }> = []
  if (actions.value.has('verify-fix') && primaryAction.value !== 'verify-fix-approve') {
    items.push({ key: 'verify-fix-approve', label: actionLabel('verify-fix-approve'), run: openApproveFixDialog })
  }
  if (actions.value.has('verify-fix')) {
    items.push({ key: 'verify-fix-fail', label: actionLabel('verify-fix-fail'), run: () => openDialog('verify-fix-fail') })
  }
  if (actions.value.has('stop')) {
    items.push({ key: 'stop', label: actionLabel('stop'), run: () => openDialog('stop') })
  }
  if (actions.value.has('close')) {
    items.push({ key: 'close', label: actionLabel('close'), run: openCloseDialog })
  }
  return items
})
const dialogTitle = computed(() =>
  pendingAction.value === 'close' ? t('tickets.actions.closeReasonTitle')
    : props.only && pendingAction.value ? `${actionLabel(pendingAction.value)}: ${props.ticket.ref}` : t('common.addComment'),
)

function openDialog(action: DialogAction) {
  dialogGeneration += 1
  pendingAction.value = action
  comment.value = ''
  isOpen.value = true
}

function closeDialog() {
  dialogGeneration += 1
  isOpen.value = false
  pendingAction.value = null
  comment.value = ''
}

function setDialogOpen(open: boolean) {
  if (open) {
    isOpen.value = true
    return
  }
  closeDialog()
}

const baseUrl = computed(() => apiPath`/projects/${props.projectSlug}/tickets/${props.ticket.ref}`)

function transitionPermission(action: DialogAction | 'start'): string {
  if (action === 'verify-fix-approve') return 'ticket.transition.verify-fix.approve'
  if (action === 'verify-fix-fail') return 'ticket.transition.verify-fix.return'
  return `ticket.transition.${action}`
}

type ActionOutcome = 'ok' | 'pending' | 'error'

async function performAction(action: DialogAction | 'start', body: Record<string, unknown> = {}): Promise<ActionOutcome> {
  const key = `${transitionPermission(action)}:${props.projectSlug}/${props.ticket.ref}`
  const fingerprint = requestFingerprint(body)
  if (isHeld(key, fingerprint)) return 'pending'
  try {
    let result: unknown
    if (action === 'verify-fix-approve') {
      result = await $api.post(`${baseUrl.value}/verify-fix?approve=true`, body)
    } else if (action === 'verify-fix-fail') {
      result = await $api.post(`${baseUrl.value}/verify-fix?approve=false`, body)
    } else {
      result = await $api.post(`${baseUrl.value}/${action}`, body)
    }
    const permissionKey = transitionPermission(action)
    if (pendingApproval(result, permissionKey)) {
      hold(key, { requestId: result.id, fingerprint })
      toast.success(t('tickets.toast.transitionPendingApproval', { id: result.id }))
      return 'pending'
    }
    emit('transition')
    return 'ok'
  } catch (error: unknown) {
    toast.error(extractApiError(error))
    return 'error'
  }
}

async function handleStart() {
  await performAction('start')
}

async function handleDialogSubmit() {
  const action = pendingAction.value
  if (!action || !canSubmit.value) return
  const generation = dialogGeneration
  const submittedText = comment.value.trim()
  const body = submittedText === '' ? {} : { body: submittedText }
  const outcome = await performAction(action, body)
  // Close only after a confirmed success, and only when the dialog still holds this submission: a late answer
  // must not close a re-opened dialog or discard a newer draft typed while the request was on the wire.
  if (outcome !== 'ok') return
  if (!isOpen.value || generation !== dialogGeneration || pendingAction.value !== action) return
  if (comment.value.trim() !== submittedText) return
  closeDialog()
}
</script>

<template>
  <div v-if="readOnly !== true" :class="only ? 'flex flex-wrap gap-2' : 'space-y-2'">
    <template v-if="only">
      <Button
        v-for="action in only"
        :key="action"
        size="sm"
        class="h-11 sm:h-9"
        :variant="action === 'verify-fix-approve' ? 'default' : 'outline'"
        :aria-describedby="describedBy"
        :data-testid="`ticket-card-action-${action}`"
        @click="openDialog(action)"
      >{{ actionLabel(action) }}</Button>
    </template>
    <template v-else>
    <Button v-if="primaryAction" :variant="secondary ? 'outline' : 'default'" class="w-full" @click="primaryRun()">
      {{ actionLabel(primaryAction) }}
    </Button>
    <Button
      v-for="item in secondaryActions"
      :key="item.key"
      class="w-full"
      variant="outline"
      @click="item.run()"
    >
      {{ item.label }}
    </Button>
    <Button v-if="actions.has('reject')" class="w-full" variant="destructive" @click="openDialog('reject')">{{ t('tickets.actions.reject') }}</Button>
    </template>

    <Dialog :open="isOpen" @update:open="setDialogOpen($event)">
      <DialogContent class="sm:max-w-[400px]">
        <DialogHeader>
          <DialogTitle>{{ dialogTitle }}</DialogTitle>
        </DialogHeader>
        <div class="space-y-4">
          <Label :for="commentId">{{ t('tickets.actions.commentLabel') }}</Label>
          <Textarea
            :id="commentId"
            v-model="comment"
            :placeholder="t('common.commentPlaceholder')"
            :aria-required="commentOptional ? undefined : 'true'"
            :aria-describedby="`${commentId}-hint`"
            rows="4"
          />
          <p :id="`${commentId}-hint`" data-testid="ticket-action-comment-hint">{{ t(commentOptional ? 'tickets.actions.commentOptional' : 'tickets.actions.commentRequired') }}</p>
          <div class="flex justify-end gap-2">
            <Button variant="outline" @click="closeDialog">{{ t('common.cancel') }}</Button>
            <Button :disabled="!canSubmit" @click="handleDialogSubmit">{{ t('common.confirm') }}</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  </div>
</template>
