<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { withMentionChips } from '~/lib/mentions'
import MarkdownEditor from '~/components/MarkdownEditor.vue'
import CommentThread from '~/components/CommentThread.vue'
import { renderMarkdownOrEscape } from '~/lib/markdown'
import { ticketFeedEvents, type FeedLink, type TicketHistoryEntry } from '~/lib/ticket-feed'

interface Ticket {
  id: string
  description?: string | null
  [key: string]: unknown
}

const props = withDefaults(defineProps<{
  ticket: Ticket
  projectSlug: string
  ticketRef: string
  editing: boolean
  editDescription: string
  /** US-006: the description draft an edit held when the ticket was deleted; shown read-only. */
  readOnlyDescription?: string | null
  /** US-006: `comment.create`; false withdraws the new-comment composer. */
  canComment?: boolean
  /** US-006: a deleted ticket accepts no writes at all (comments included). */
  readOnly?: boolean
  /** R3-16: the ticket's history and links, shown in the Activity feed between the comments. */
  history?: TicketHistoryEntry[]
  links?: FeedLink[]
}>(), { readOnlyDescription: null, canComment: true, readOnly: false })

const feedEvents = computed(() => ticketFeedEvents(props.history ?? [], props.links ?? []))

const emit = defineEmits<{
  (e: 'update:editDescription', value: string): void
}>()

const { t } = useI18n()

const memberNames = useProjectMemberNames(props.projectSlug)
onMounted(() => { void memberNames.load().catch(() => undefined) })

/** What the description shows: a deleted-ticket draft wins over the stored body, and is never lost. */
const shownDescription = computed(() => props.readOnlyDescription ?? props.ticket.description ?? '')

const renderedDescription = computed(() =>
  shownDescription.value
    ? renderMarkdownOrEscape(withMentionChips(shownDescription.value, id => memberNames.nameOf(id)))
    : '',
)

const sectionHeadingClass = 'text-xs font-medium text-muted-foreground'
</script>

<template>
  <div class="min-w-0 space-y-8">
    <section v-if="ticket.description || editing || readOnlyDescription != null" class="space-y-2" aria-label="Description">
      <h2 :class="sectionHeadingClass">{{ t('tickets.detail.description') }}</h2>
      <MarkdownEditor
        v-if="editing"
        data-ticket-editor
        :model-value="editDescription"
        :mention-slug="projectSlug"
        :aria-label="t('tickets.detail.description')"
        @update:model-value="emit('update:editDescription', $event)"
      />
      <div
        v-else-if="renderedDescription"
        class="markdown-body whitespace-pre-wrap rounded-lg border bg-card p-4 text-sm"
        data-testid="ticket-description-body"
        v-html="renderedDescription"
      />
    </section>

    <section class="space-y-3" aria-label="Activity">
      <h2 :class="sectionHeadingClass">{{ t('tickets.detail.activity') }}</h2>
      <CommentThread
        :project-slug="projectSlug"
        :ticket-ref="ticketRef"
        :events="feedEvents"
        :can-comment="canComment"
        :read-only="readOnly"
      />
    </section>
  </div>
</template>
