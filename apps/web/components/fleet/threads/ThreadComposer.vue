<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue'
import { useField } from 'vee-validate'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import ThreadImageAttach from '~/components/fleet/threads/ThreadImageAttach.vue'
import { requestFingerprint, useHeldRequests } from '~/composables/useHeldRequests'
import { inboxHref } from '~/lib/approval-requests'
import { buildThreadMessageSchema } from '~/lib/thread-create'
import type { ComposerReason, ThreadMcpCatalogEntry } from '~/lib/thread-types'
import { activeTrigger, catalogTruncated, filterRows, insertRow, promptRows, resourceRows } from '~/lib/thread-mcp-composer'
import type { ThreadMcpComposerRow } from '~/lib/thread-mcp-composer'
import type { ThreadActionResult } from '~/lib/thread-controller'

/**
 * The seam `ThreadImageAttach` exposes (thread-images US-013) as the composer drives it: the paste and drop it
 * receives, and the release of the chips a successful send took with it.
 */
interface AttachHandle {
  handlePaste: (event: unknown) => void
  handleDrop: (event: unknown) => void
  clearSent: (sentIds: readonly string[]) => void
  holdOnServer: (ids: readonly string[]) => void
}

/**
 * Fleet S5a §4.62 (US-007): the thread composer — the creator's message box and the
 * viewer's read-only note.
 *
 * Contract: props `composerState: { canSend, reason }` (`reason` is a `ComposerReason`:
 * a `ThreadSendRefusal` or `readOnly`), `showStop: boolean` and an async `send(text, imageIds)`
 * action; emits `stop` only. Enter sends the validated draft and awaits the result,
 * clearing the draft on success; Shift+Enter inserts a newline (never sends), whitespace
 * sends nothing, a refusing `composerState` renders the `fleet.threads.refusal.<reason>`
 * text, a readOnly state renders `fleet.threads.composer.readOnly` instead of a textarea,
 * and a running turn renders a Stop control that emits `stop`. The refusal reason comes
 * from the thread view (`composerState` in `~/lib/thread-view`), never a copied server send rule.
 *
 * US-007: the draft is validated with vee-validate + a zod schema
 * (`buildThreadMessageSchema`: trimmed, non-empty, at most 32768 UTF-8 bytes — the
 * API's limit), so an over-length draft is blocked client-side instead of being
 * rejected by the API after the fact.
 *
 * thread-images US-014: the composer carries images when the viewer may upload them (`canUploadImages`, the
 * `thread.image.upload` / `thread.workspace.image.upload` key of the page). The attach control uploads each file as it
 * is added and hands back ids, so the composer only collects them; the schema is recomputed from them (an image-only
 * message is sendable), a paste or drop on the textarea feeds the control, an upload in flight disables Send, and a
 * successful send clears the text and exactly the images it carried — a chip added while the send was on the wire,
 * or one still uploading when it left, stays in the next draft.
 */
const props = defineProps<{
  composerState: { canSend: boolean; reason: ComposerReason | null }
  showStop: boolean
  sessionClosed?: boolean
  /** The send action: the trimmed text and the ids of the images the message carries. */
  send: (text: string, imageIds: string[]) => Promise<ThreadActionResult>
  /** Where an attached image uploads: `/projects/<slug>/thread-images`, or `/thread-images` for a WORKSPACE thread. */
  uploadPath: string
  /** The viewer holds the scope's image-upload key; without it there is no attach control and pastes are ignored. */
  canUploadImages: boolean
  /**
   * thread-steer US-007: true while a turn is running, which is when the hint says what a send does — steer that turn
   * or run after it. Optional so a payload/test written before the feature still mounts; absent means no turn runs.
   */
  turnRunning?: boolean
  /** The thread's backend kind: only a native turn can take a steered message (an ACP agent has no steer). */
  backendKind?: 'native' | 'acp'
  /** True while a message already waits for this turn to end, so a new send has to queue behind it. */
  hasWaitingMessage?: boolean
  /** Snapshot of the native session's MCP prompts and resources. */
  mcpCatalog?: Record<string, ThreadMcpCatalogEntry>
  /**
   * web-ux-p1-fixes US-003: the thread's held-request key (`thread.message.send:<threadId>`). When set, a pending
   * send is held under it with the fingerprint of `{ text, imageIds }`, so an unchanged repeat is not offered.
   */
  holdKey?: string
  /**
   * branch fix B4: the project slug whose inbox holds the pending request (`null` for the global one). The pending
   * notice links to `inboxHref(inboxSlug, id)` beside the request id.
   */
  inboxSlug?: string | null
}>()
const emit = defineEmits<{
  (event: 'stop'): void
}>()
const { t } = useI18n()

/** The ids the attach control has finished uploading, in the order they were added. */
const attachedImages = ref<string[]>([])
/** True while the attach control has an upload on the wire. */
const busy = ref(false)
/** The attach control's exposed seam (paste, drop, reset); null when images are not offered here. */
const attach = ref<AttachHandle | null>(null)

/**
 * The draft's schema, recomputed from the attached images: an empty draft is valid exactly when the message carries
 * one (thread-images US-014). A computed schema is what vee-validate watches, so attaching or removing the last
 * image changes the rule without the field being re-created.
 */
const messageSchema = computed(() => toTypedSchema(
  buildThreadMessageSchema(t, { hasImages: attachedImages.value.length > 0 }),
))

const { value: draft, errorMessage, validate, resetField } = useField('message', messageSchema, { initialValue: '' })
const caret = ref(0)
const textareaComponent = ref<{ $el: HTMLTextAreaElement } | null>(null)
/** The suggestion listbox's stable id (one per composer): its accessible name is `fleet.threads.composer.suggestionsLabel`. */
const listboxId = `thread-composer-mcp-listbox-${useId()}`
const listboxDismissed = ref(false)
const highlightedIndex = ref(0)
const trigger = computed(() => activeTrigger(String(draft.value ?? ''), caret.value))
const mcpRows = computed<ThreadMcpComposerRow[]>(() => {
  const current = trigger.value
  if (current === null) return []
  if (current.kind === 'prompt') return filterRows(promptRows(props.mcpCatalog), current.query)
  return filterRows(resourceRows(props.mcpCatalog), current.query)
})
const mcpListboxOpen = computed(() =>
  !listboxDismissed.value && mcpRows.value.length > 0 && hintKey.value !== 'fleet.threads.composer.steerHint',
)
const mcpPartial = computed(() => mcpListboxOpen.value && catalogTruncated(props.mcpCatalog))
const highlightedOptionId = computed(() => {
  if (!mcpListboxOpen.value) return undefined
  const row = mcpRows.value[highlightedIndex.value]
  return row === undefined ? undefined : `thread-composer-mcp-option-${encodeURIComponent(`${row.kind}:${row.insert}`)}`
})

watch(mcpRows, () => { highlightedIndex.value = 0 })

function updateCaret(event: Event): void {
  if ('key' in event && event.key === 'Escape') return
  const target = event.target as HTMLTextAreaElement | null
  caret.value = target?.selectionStart ?? String(draft.value ?? '').length
  listboxDismissed.value = false
}

function updateDraft(value: string): void {
  draft.value = value
  caret.value = value.length
  listboxDismissed.value = false
}

function insertHighlighted(row: ThreadMcpComposerRow): void {
  const currentTrigger = trigger.value
  if (currentTrigger === null) return
  const inserted = insertRow(String(draft.value ?? ''), currentTrigger, row)
  draft.value = inserted.draft
  caret.value = inserted.caret
  listboxDismissed.value = true
  void nextTick(() => {
    const element = textareaComponent.value?.$el
    if (typeof element?.setSelectionRange === 'function') element.setSelectionRange(inserted.caret, inserted.caret)
  })
}

/** Enter sends the validated draft; Shift+Enter inserts a newline at the cursor (never sends). */
function handleKeydown(event: KeyboardEvent): void {
  // Enter can commit a Chinese input candidate without submitting a turn.
  if (event.isComposing || event.keyCode === 229) return
  const target = event.target as HTMLTextAreaElement | null
  if (target?.selectionStart !== undefined) caret.value = target.selectionStart
  if (event.key === 'Escape' && mcpListboxOpen.value) {
    event.preventDefault()
    listboxDismissed.value = true
    return
  }
  if (event.key === 'ArrowDown' && mcpListboxOpen.value) {
    event.preventDefault()
    highlightedIndex.value = (highlightedIndex.value + 1) % mcpRows.value.length
    return
  }
  if (event.key === 'ArrowUp' && mcpListboxOpen.value) {
    event.preventDefault()
    highlightedIndex.value = (highlightedIndex.value - 1 + mcpRows.value.length) % mcpRows.value.length
    return
  }
  if (event.key !== 'Enter') return
  if (mcpListboxOpen.value && !event.shiftKey) {
    event.preventDefault()
    const row = mcpRows.value[highlightedIndex.value]
    if (row !== undefined) insertHighlighted(row)
    return
  }
  event.preventDefault()
  if (event.shiftKey) {
    const target = event.target as HTMLTextAreaElement | null
    const current = String(draft.value ?? '')
    const start = target?.selectionStart ?? current.length
    const end = target?.selectionEnd ?? current.length
    draft.value = `${current.slice(0, start)}\n${current.slice(end)}`
    caret.value = start + 1
    // web-ux-p2-fixes US-007: the draft update moves the browser caret to the end; put it after the
    // newline the person inserted once Vue has written the new value into the textarea.
    void nextTick(() => {
      const element = textareaComponent.value?.$el
      if (typeof element?.setSelectionRange === 'function') element.setSelectionRange(start + 1, start + 1)
    })
    return
  }
  void sendDraft()
}

/**
 * Feeds a pasted file in to the attach control. Guarded by `canUploadImages`: without it there is no control, and a
 * pasted image is left to the browser (it inserts nothing into a textarea).
 */
function handlePaste(event: ClipboardEvent): void {
  if (!props.canUploadImages) return
  attach.value?.handlePaste(event)
}

/**
 * Feeds a dropped file in to the attach control.
 *
 * No `.prevent` modifier on the listener on purpose: Vue applies the modifier *before* the handler runs, so the event
 * would arrive already `defaultPrevented` and the guard below could not tell the composer's own drop apart from one
 * the attach control (which sits inside this container) already handled. Preventing here instead keeps both
 * behaviours: a handled drop is not fed in twice, and an accepted one does not make the browser navigate to the file.
 */
function handleDrop(event: DragEvent): void {
  if (event.defaultPrevented === true) return
  event.preventDefault()
  // Ignoring a drop without the permission must still not navigate away from the page.
  if (!props.canUploadImages) return
  attach.value?.handleDrop(event)
}

/** True when the draft carries neither text nor images, so there is nothing to send. */
const draftEmpty = computed(() => String(draft.value ?? '').trim().length === 0 && attachedImages.value.length === 0)

/**
 * Sends the trimmed draft when it passes the schema (text, or at least one image, ≤32768 UTF-8 bytes).
 *
 * The submission is captured synchronously, before the async validation: an edit made while the
 * schema validates or while the POST is in flight must not cancel the send the user already asked
 * for. The equality check afterwards only guards the *reset*, so a success for the older text can
 * never discard a newer draft.
 *
 * US-001: the send route is approval-gated, so `{ ok: false, pendingApproval }` is not a failure —
 * nothing was written. The draft stays exactly as the user left it and the returned request is
 * named beside it.
 */
const showInput = computed(() => props.composerState.reason !== 'readOnly' && props.composerState.reason !== 'archived')
const sending = ref(false)
const pendingApprovalId = ref<string | null>(null)
/**
 * web-ux-p1-fixes US-003: the tab-scoped held-request store. The hold is written only from the send handler and read
 * through this computed, so an unchanged repeat of the held draft is not offered or sent. The fingerprint is the
 * submitted payload identity: trimmed text plus the attachment ids the message would carry.
 */
const held = useHeldRequests()
const draftFingerprint = computed(() => requestFingerprint({
  text: String(draft.value ?? '').trim(),
  imageIds: attachedImages.value,
}))
const draftHeld = computed(() => props.holdKey != null && props.holdKey !== '' && held.isHeld(props.holdKey, draftFingerprint.value))
/** The request this thread still has waiting for approval, read from the tab's hold. */
const heldRequest = computed(() => props.holdKey != null && props.holdKey !== '' ? held.held(props.holdKey) : null)
/** The request the persistent notice names: the last answer's, or the one still held for this thread. */
const pendingNoticeId = computed(() => pendingApprovalId.value ?? heldRequest.value?.requestId ?? null)
/** The inbox destination beside the pending request id (`inboxHref(slug, id)`). */
const pendingNoticeHref = computed(() =>
  pendingNoticeId.value === null ? null : inboxHref(props.inboxSlug ?? null, pendingNoticeId.value),
)

/**
 * thread-steer US-007: true while the draft carries an image that will or could travel — one whose upload has answered
 * (its id is in `attachedImages`) or one whose upload is still on the wire (`busy`). A steered turn cannot take an
 * image, so any of these makes the send a `waiting` one.
 *
 * Fix round 1 (F1): the chip is in the draft from the moment the file arrives, but its id only joins `attachedImages`
 * once the upload answers. Counting only the ids promised a steer during the whole upload. `busy` closes that interval;
 * the only case it over-counts is an upload still running for a chip the person just removed, where it keeps the safer
 * "Runs after this turn" — and Send is disabled during that window anyway.
 */
const draftHasImage = computed(() => attachedImages.value.length > 0 || busy.value)

/**
 * thread-steer US-007: what a send does while a turn runs — steer it, or run after it. A steer needs a native turn (an
 * ACP agent has no steer), a draft with no images (a steered turn cannot take one) and no message already waiting (a
 * steer would overtake it). Nothing is shown when the composer cannot send at all, because then nothing is decided. The
 * composer cannot see the runner's `threadSteer` capability, so a native runner without it is promised a steer the API
 * then stores as waiting — accepted for this story (see its Out of Scope).
 */
const showRestartHint = computed(() => props.sessionClosed && props.composerState.canSend && !props.turnRunning)
const hintKey = computed<'fleet.threads.composer.steerHint' | 'fleet.threads.composer.waitHint' | null>(() => {
  if (props.turnRunning !== true || !props.composerState.canSend) return null
  const steers = props.backendKind === 'native' && !draftHasImage.value && props.hasWaitingMessage !== true
  return steers ? 'fleet.threads.composer.steerHint' : 'fleet.threads.composer.waitHint'
})

// Never persist message contents or upload ids in browser storage.
const { confirm } = useConfirm()
const hasDraft = computed(() => !draftEmpty.value || busy.value)
function confirmDiscard() {
  if (!hasDraft.value) return true
  return confirm({
    title: t('fleet.threads.composer.discardTitle'),
    body: t('fleet.threads.composer.discardBody'),
    confirmLabel: t('fleet.threads.composer.discard'),
    destructive: true,
  })
}

onBeforeRouteLeave(to => to.path === '/login' || confirmDiscard())
// Switching thread IDs reuses the route record. Query and hash changes keep the same draft.
onBeforeRouteUpdate((to, from) => {
  if (to.params.id === from.params.id && to.params.project === from.params.project) return true
  return confirmDiscard()
})

function warnBeforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault()
  event.returnValue = true
}
watch(hasDraft, (dirty, _, onCleanup) => {
  if (!dirty || typeof window === 'undefined') return
  window.addEventListener('beforeunload', warnBeforeUnload)
  onCleanup(() => window.removeEventListener('beforeunload', warnBeforeUnload))
})

async function sendDraft(): Promise<void> {
  // An upload still on the wire has no id yet: sending now would drop the image the person just added.
  if (!props.composerState.canSend || sending.value || busy.value) return
  // Enter can reach this outside the disabled button, so the held guard runs here too.
  if (draftHeld.value) return
  sending.value = true
  const submittedDraft = String(draft.value ?? '')
  const text = submittedDraft.trim()
  // Snapshotted with the text, before any await: the message that travels is the one the person submitted.
  const submittedImages = [...attachedImages.value]
  try {
    const { valid } = await validate()
    if (!valid) return
    const result = await props.send(text, submittedImages)
    pendingApprovalId.value = result.pendingApproval ?? null
    // The held request names these images: removing a chip now must not delete what the approval will attach.
    if (result.pendingApproval) {
      if (props.holdKey != null && props.holdKey !== '') {
        held.hold(props.holdKey, {
          requestId: result.pendingApproval,
          fingerprint: requestFingerprint({ text, imageIds: submittedImages }),
        })
      }
      attach.value?.holdOnServer(submittedImages)
    }
    if (!result.ok) return
    if (String(draft.value ?? '') === submittedDraft) resetField({ value: '' })
    // The images travelled with this message, so those chips must not be sent twice. Only the submitted ids go: a chip
    // added while the POST ran was not part of the message, and one whose upload had not answered yet has no id in
    // `submittedImages` at all, so releasing it would drop the image the person is still waiting for.
    attach.value?.clearSent(submittedImages)
  } catch {
    // The page owns error presentation; keep the draft and release the in-flight guard.
  } finally {
    sending.value = false
  }
}

function insertQuote(text: string): void {
  const current = String(draft.value ?? '')
  draft.value = current.length === 0 ? `${text}\n\n` : `${current}\n\n${text}\n\n`
  caret.value = String(draft.value).length
}

defineExpose({ insertQuote })

function stop(): void {
  emit('stop')
}
</script>

<template>
  <div class="space-y-2 rounded-xl border border-border bg-card p-3 shadow-sm" data-testid="thread-composer" @dragover.prevent @drop="handleDrop">
    <p v-if="props.composerState.reason === 'readOnly'" class="text-sm text-muted-foreground">
      {{ t('fleet.threads.composer.readOnly') }}
    </p>
    <p v-else-if="props.composerState.reason === 'archived'" class="text-sm text-muted-foreground" role="status">
      {{ t('fleet.threads.refusal.archived') }}
    </p>
    <template v-else>
      <p v-if="props.composerState.reason !== null" class="text-sm text-muted-foreground" role="status">
        {{ t(`fleet.threads.refusal.${props.composerState.reason}`) }}
      </p>
      <p v-if="hintKey !== null" class="text-xs text-muted-foreground" role="status" data-testid="thread-composer-hint">
        {{ t(hintKey) }}
      </p>
      <p v-if="showRestartHint" id="thread-restart-hint" class="text-sm text-muted-foreground" role="status">
        {{ t('fleet.threads.composer.restartHint') }}
      </p>
      <Textarea
        ref="textareaComponent"
        :model-value="draft"
        :placeholder="t('fleet.threads.composer.placeholder')"
        :aria-label="t('fleet.threads.composer.placeholder')"
        :aria-describedby="showRestartHint ? 'thread-restart-hint thread-send-keys' : 'thread-send-keys'"
        :disabled="!props.composerState.canSend"
        :aria-activedescendant="highlightedOptionId"
        :aria-controls="mcpListboxOpen ? listboxId : undefined"
        class="min-h-[80px] text-sm"
        data-testid="thread-composer-input"
        @update:model-value="updateDraft($event)"
        @click="updateCaret"
        @keyup="updateCaret"
        @keydown="handleKeydown"
        @paste="handlePaste"
      />
      <p id="thread-send-keys" class="text-xs text-muted-foreground">{{ t('fleet.threads.composer.keys') }}</p>
      <p v-if="mcpPartial" class="px-2 py-1 text-xs text-muted-foreground" data-testid="thread-composer-mcp-partial">
        {{ t('fleet.threads.composer.mcpPartial') }}
      </p>
      <div v-if="mcpListboxOpen" :id="listboxId" class="rounded-md border border-border bg-popover p-1" role="listbox" :aria-label="t('fleet.threads.composer.suggestionsLabel')" data-testid="thread-composer-mcp-listbox">
        <button
          v-for="(row, index) in mcpRows"
          :key="`${row.kind}:${row.insert}`"
          type="button"
          role="option"
          :id="`thread-composer-mcp-option-${encodeURIComponent(`${row.kind}:${row.insert}`)}`"
          class="flex w-full flex-col items-start rounded px-2 py-1 text-left text-sm hover:bg-accent"
          :class="{ 'bg-accent': index === highlightedIndex }"
          :data-highlighted="index === highlightedIndex ? 'true' : 'false'"
          data-testid="thread-composer-mcp-row"
          @click="insertHighlighted(row)"
        >
          <span>{{ row.label }}</span>
          <span v-if="row.kind === 'prompt'" class="text-xs text-muted-foreground">{{ row.usage }}</span>
          <span v-if="row.kind === 'prompt' && row.description" class="text-xs text-muted-foreground">{{ row.description }}</span>
          <span v-if="row.kind === 'resource'" class="text-xs text-muted-foreground">{{ row.detail }}</span>
        </button>
      </div>
      <p v-if="errorMessage" class="text-xs text-status-rejected" role="alert" data-testid="thread-composer-error">{{ errorMessage }}</p>
      <ThreadImageAttach
        v-if="props.canUploadImages"
        ref="attach"
        :upload-path="props.uploadPath"
        :locked="sending"
        @update:images="attachedImages = $event"
        @busy="busy = $event"
      />
      <p v-if="pendingNoticeId" class="text-sm text-muted-foreground" role="status" data-testid="thread-composer-pending">
        {{ t('fleet.threads.composer.pendingApproval', { id: pendingNoticeId }) }}
        <NuxtLink
          v-if="pendingNoticeHref"
          :to="pendingNoticeHref"
          class="text-link underline"
          data-testid="thread-composer-pending-link"
        >{{ t('approvals.inbox.title') }}</NuxtLink>
      </p>
    </template>
    <div v-if="$slots.leading || props.showStop || showInput" class="flex items-center gap-2">
      <slot name="leading" />
      <div class="flex-1" />
      <Button
        v-if="props.showStop"
        type="button"
        variant="outline"
        data-testid="thread-stop"
        @click="stop"
      >{{ t('fleet.threads.composer.stop') }}</Button>
      <Button
        v-if="showInput"
        type="button"
        :disabled="sending || busy || !props.composerState.canSend || draftEmpty || draftHeld"
        data-testid="thread-send"
        @click="sendDraft"
      >{{ t('fleet.threads.composer.send') }}</Button>
    </div>
  </div>
</template>
