<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useForm } from 'vee-validate'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import * as z from 'zod'
import { extractApiError } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'
import { pendingApproval } from '~/lib/approval-requests'
import { requestFingerprint, useHeldRequests } from '~/composables/useHeldRequests'
import { renderMarkdownWithoutImages } from '~/lib/markdown'
import { withMentionChips } from '~/lib/mentions'
import { useLocalDates } from '~/lib/local-dates'
import { mergeTicketFeed, type FeedEvent } from '~/lib/ticket-feed'

interface Comment {
  id: string
  body: string
  type: 'GENERAL' | 'VERIFICATION' | 'FIX_REPORT' | 'REVIEW' | 'RULING'
  createdAt: string
  authorUserId?: string | null
  authorAgentId?: string | null
  [key: string]: unknown
}

const props = withDefaults(defineProps<{
  projectSlug: string
  ticketRef: string
  /** R3-16: the ticket's own events, interleaved with the comments by time. */
  events?: FeedEvent[]
  /** US-006: `comment.create` — without it the new-comment composer is withdrawn (history stays). */
  canComment?: boolean
  /** US-006: a deleted ticket accepts no comment writes: no composer and no per-comment edit/delete. */
  readOnly?: boolean
}>(), { canComment: true, readOnly: false })

/** US-006: the composer needs the key and a ticket that still takes writes. */
const composerOpen = computed(() => props.canComment && !props.readOnly)

const emit = defineEmits<{
  (e: 'comment-added'): void
}>()

const { $api } = useApi()
const i18n = useI18n()
const { t } = i18n
const dates = useLocalDates(i18n)
const toast = useAppToast()
const { confirm } = useConfirm()
const { hold, isHeld } = useHeldRequests()
// S4a: chips show the member's current name; a former member keeps the token's label.
const memberNames = useProjectMemberNames(props.projectSlug)
const agentNames = useProjectAgentNames(props.projectSlug)
const membersLoaded = ref(false)
const agentsLoaded = ref(false)
onMounted(() => {
  void memberNames.load().then(() => { membersLoaded.value = true }).catch(() => undefined)
  void agentNames.load().then(() => { agentsLoaded.value = true }).catch(() => undefined)
})

function commentAuthor(comment: Comment): string {
  if (comment.authorUserId != null) {
    return memberNames.nameOf(comment.authorUserId)
      ?? (membersLoaded.value ? t('comments.author.formerMember') : t('comments.author.member'))
  }
  if (comment.authorAgentId != null) {
    return agentNames.nameOf(comment.authorAgentId)
      ?? (agentsLoaded.value ? t('comments.author.unknownAgent') : '')
  }
  return t('comments.author.system')
}

const commentsEndpoint = apiPath`/projects/${props.projectSlug}/tickets/${props.ticketRef}/comments`

const { data, pending, error, refresh: refreshComments } = useAsyncData<Comment[]>(
  `comments-${props.projectSlug}-${props.ticketRef}`,
  () => $api.get(commentsEndpoint) as Promise<Comment[]>
)

const comments = computed(() => data.value ?? [])
const feed = computed(() => mergeTicketFeed(comments.value, props.events ?? []))

/** R3-16: one event, worded; a missing name reads as the system. */
function eventText(event: FeedEvent): string {
  const who = 'actorName' in event ? event.actorName ?? t('comments.author.system') : ''
  const status = (value: string | null) => (value ? t(`tickets.status.${value}`) : '')
  switch (event.type) {
    case 'created': return t('tickets.feed.created', { who })
    case 'status': return t('tickets.feed.status', { who, from: status(event.fromStatus), to: status(event.toStatus) })
    case 'assigned':
      if (event.unassigned) return t('tickets.feed.unassigned', { who })
      return t('tickets.feed.assigned', { who, assignee: event.assigneeName ?? t('tickets.feed.formerMember') })
    case 'prLinked': return t('tickets.feed.prLinked', { number: event.prNumber ?? '?' })
    case 'prMerged': return t('tickets.feed.prMerged', { number: event.prNumber ?? '?' })
    case 'prClosed': return t('tickets.feed.prClosed', { number: event.prNumber ?? '?' })
  }
}

const typePillClass: Record<Comment['type'], string> = {
  VERIFICATION: 'border-status-active/40 bg-muted text-foreground',
  FIX_REPORT: 'border-status-review/40 bg-muted text-foreground',
  REVIEW: 'border-status-done/40 bg-muted text-foreground',
  RULING: 'bg-muted text-muted-foreground',
  GENERAL: 'bg-muted text-muted-foreground',
}

const commentSchema = toTypedSchema(
  z.object({
    body: z.string().min(1, t('comments.validation.bodyRequired')),
  })
)

const { handleSubmit, resetForm } = useForm({
  validationSchema: commentSchema,
  initialValues: {
    body: '',
  },
})

/**
 * US-006: what was typed into the composer. vee-validate drops a field's value when the field
 * unmounts, so the draft is mirrored here while the composer is open: when the ticket is deleted
 * (or `comment.create` is gone) the form goes away and the draft stays readable and copyable.
 */
const bodyDraft = ref('')
function onBodyInput(value: string): void {
  bodyDraft.value = value
}
const commentDraft = computed(() => bodyDraft.value.trim())

const onSubmit = handleSubmit(async (formValues) => {
  // US-006: a deleted ticket accepts no comment writes, whatever stays mounted.
  if (props.readOnly) return
  const key = `comment.create:${props.projectSlug}/${props.ticketRef}`
  const fingerprint = requestFingerprint(formValues.body)
  if (isHeld(key, fingerprint)) return
  try {
    const result = await $api.post(commentsEndpoint, {
      body: formValues.body,
      type: 'GENERAL',
    })
    if (pendingApproval(result, 'comment.create')) {
      hold(key, { requestId: result.id, fingerprint })
      toast.success(t('comments.toast.addPendingApproval', { id: result.id }))
      return
    }
    await refreshComments()
    resetForm()
    bodyDraft.value = ''
    emit('comment-added')
    toast.success(t('comments.toast.added'))
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  }
})

const editingId = ref<string | null>(null)
const editDraft = ref('')

function startEdit(comment: Comment) {
  // US-006: a deleted ticket accepts no comment writes.
  if (props.readOnly) return
  editingId.value = comment.id
  editDraft.value = comment.body
}

function cancelEdit() {
  editingId.value = null
  editDraft.value = ''
}

async function saveEdit(comment: Comment) {
  if (props.readOnly) return
  if (!editDraft.value.trim()) return

  try {
    await $api.patch(apiPath`/comments/${comment.id}`, {
      body: editDraft.value,
    })
    editingId.value = null
    editDraft.value = ''
    await refreshComments()
    toast.success(t('comments.toast.updated'))
  } catch (err: unknown) {
    // PATCH /comments/:id failed
    toast.error(extractApiError(err))
  }
}

async function deleteComment(comment: Comment) {
  // US-006: a deleted ticket accepts no comment writes.
  if (props.readOnly) return
  const confirmed = await confirm({
    title: t('comments.confirmDelete'),
    body: t('comments.deleteBody'),
    confirmLabel: t('common.delete'),
    destructive: true,
  })
  // US-006: the ticket can be deleted while the confirmation is open — re-check before the DELETE.
  if (!confirmed || props.readOnly) return
  try {
    await $api.delete(apiPath`/comments/${comment.id}`)
    await refreshComments()
    toast.success(t('comments.toast.deleted'))
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  }
}
</script>

<template>
  <div class="space-y-6">
    <div v-if="pending" class="text-muted-foreground text-sm">{{ t('common.loadingComments') }}</div>
    <div v-else-if="error" class="text-status-rejected text-sm">{{ t('common.failedLoadComments') }}</div>
    <div v-else class="space-y-4">
      <template v-for="item in feed" :key="item.kind === 'comment' ? item.comment.id : item.event.id">
        <!-- R3-16: a ticket event is one compact line between the comments, in time order. -->
        <div
          v-if="item.kind === 'event'"
          class="flex flex-wrap items-center gap-2 px-1 text-xs text-muted-foreground"
          data-testid="ticket-feed-event"
          :data-feed-item="item.event.id"
        >
          <span class="h-1.5 w-1.5 rounded-full bg-muted-foreground" aria-hidden="true" />
          <span>{{ eventText(item.event) }}</span>
          <time :datetime="item.event.at">{{ dates.dateTime(item.event.at) }}</time>
        </div>
        <div
          v-else
          class="border rounded-md p-4 space-y-2"
          :data-feed-item="item.comment.id"
        >
        <div class="flex items-center gap-2">
          <span v-if="commentAuthor(item.comment)" data-testid="comment-author">{{ commentAuthor(item.comment) }}</span>
          <span v-if="item.comment.authorAgentId != null" data-testid="comment-author-agent" class="rounded-md border px-2 py-0.5 text-xs font-medium">
            {{ t('comments.author.agentBadge') }}
          </span>
          <span
            class="rounded-md border px-2 py-0.5 text-xs font-medium"
            :class="typePillClass[item.comment.type]"
          >
            {{ t(`comments.types.${item.comment.type}`) }}
          </span>
          <time class="text-xs text-muted-foreground" :datetime="item.comment.createdAt" data-testid="comment-time">{{ dates.dateTime(item.comment.createdAt) }}</time>
        </div>

        <!-- US-006 AC-5: a deleted ticket takes no comment writes, so an open editor is withdrawn. -->
        <div v-if="editingId === item.comment.id && !readOnly" class="space-y-2">
          <MarkdownEditor v-model="editDraft" :mention-slug="projectSlug" :aria-label="t('comments.label')" />
          <div class="flex gap-2">
            <Button size="sm" @click="saveEdit(item.comment)">
              {{ t('common.save') }}
            </Button>
            <Button size="sm" variant="outline" @click="cancelEdit">
              {{ t('common.cancel') }}
            </Button>
          </div>
        </div>
        <!-- US-006: an edit draft typed before the deletion stays readable and copyable. -->
        <div v-else-if="editingId === item.comment.id && editDraft.trim()" class="space-y-1" data-testid="comment-edit-draft-readonly">
          <p class="text-xs font-medium text-muted-foreground">{{ t('comments.label') }}</p>
          <p class="whitespace-pre-wrap rounded-md border bg-muted p-3 text-sm">{{ editDraft }}</p>
        </div>
        <template v-else>
          <!--
            US-002: a comment body is markdown, and a comment can be written by an agent (MCP, fleet),
            so it renders through `renderMarkdownWithoutImages` — images removed, and the output
            sanitized after the removal. This is a deliberate second exception to the web rule that
            agent-written text renders through `{{ }}` only (the first is thread assistant content),
            with the same guarantees. `breaks: true` keeps a single typed newline as a line break,
            which the `whitespace-pre-wrap` paragraph used to show.
          -->
          <div
            class="markdown-body text-sm"
            data-testid="comment-body"
            v-html="renderMarkdownWithoutImages(withMentionChips(item.comment.body, id => memberNames.nameOf(id) ?? null), { breaks: true })"
          />
          <Button v-if="item.comment.type === 'GENERAL' && !readOnly" size="sm" variant="ghost" @click="startEdit(item.comment)">
            {{ t('common.edit') }}
          </Button>
          <!-- R3-20: the API deletes only GENERAL comments; a workflow comment (Fix Report, Verification, Ruling) is evidence. -->
          <Button v-if="item.comment.type === 'GENERAL' && !readOnly" size="sm" variant="ghost" class="text-status-rejected" @click="deleteComment(item.comment)">
            {{ t('common.delete') }}
          </Button>
        </template>
      </div>
      </template>
      <p v-if="feed.length === 0" class="text-muted-foreground text-sm">{{ t('common.noCommentsYet') }}</p>
    </div>

    <!-- Add comment form (US-006: needs comment.create and a ticket that still takes writes) -->
    <form v-if="composerOpen" class="space-y-4" @submit="onSubmit">
      <FormField name="body" v-slot="{ componentField }">
        <FormItem>
          <FormLabel>{{ t('comments.label') }}</FormLabel>
          <FormControl>
            <MarkdownEditor v-bind="componentField" :mention-slug="projectSlug" :aria-label="t('comments.label')" @update:model-value="onBodyInput" />
          </FormControl>
          <FormMessage />
        </FormItem>
      </FormField>

      <Button type="submit">{{ t('comments.add') }}</Button>
    </form>

    <!-- US-006: a draft typed before the composer was withdrawn stays readable and copyable. -->
    <div v-else-if="commentDraft" class="space-y-1" data-testid="comment-draft-readonly">
      <p class="text-xs font-medium text-muted-foreground">{{ t('comments.label') }}</p>
      <p class="whitespace-pre-wrap rounded-md border bg-muted p-3 text-sm">{{ commentDraft }}</p>
    </div>
  </div>
</template>
