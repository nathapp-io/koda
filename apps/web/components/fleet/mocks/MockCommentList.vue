<script setup lang="ts">
import { computed } from 'vue'
import MockCommentItem from '~/components/fleet/mocks/MockCommentItem.vue'
import { anchorLabel, COMMENT_BODY_MAX } from '~/lib/mock-comment-view'
import type { MockCommentDto } from '~/lib/mock-comment-types'
import type { CommentTab } from '~/composables/useMockReview'

/**
 * The comments of one tab. On the Open tab, a comment written on another version whose pin the frame could not
 * place moves under "From earlier versions". It is one keyed list, so moving a comment keeps its elements.
 */
const props = defineProps<{
  comments: MockCommentDto[]
  tab: CommentTab
  numberOf: Map<string, number>
  missingIds: ReadonlySet<string>
  /** The version on screen. */
  version: number | null
  hotId: string | null
  canComment: boolean
  userId: string | null
  slug: string
  replyDrafts: Readonly<Record<string, string>>
  editDrafts: Readonly<Record<string, string>>
}>()

const emit = defineEmits<{
  select: [id: string]
  version: [version: number]
  'reply-draft': [id: string, value: string | null]
  'edit-draft': [id: string, value: string | null]
  'submit-reply': [id: string]
  'submit-edit': [id: string]
  remove: [id: string]
  resolve: [id: string, resolved: boolean]
}>()

const { t } = useI18n()

type Entry =
  | { key: string; comment: MockCommentDto; earlier: boolean }
  | { key: 'earlier'; comment: null; earlier: true }

const entries = computed<Entry[]>(() => {
  const shown = props.comments.filter(comment => (comment.resolvedAt !== null) === (props.tab === 'resolved'))
  const isEarlier = (comment: MockCommentDto): boolean =>
    props.tab === 'open' && props.missingIds.has(comment.id) && comment.version !== props.version
  const toEntry = (comment: MockCommentDto): Entry => ({ key: comment.id, comment, earlier: isEarlier(comment) })
  const current = shown.filter(comment => !isEarlier(comment)).map(toEntry)
  const earlier = shown.filter(isEarlier).map(toEntry)
  const heading: Entry = { key: 'earlier', comment: null, earlier: true }
  return earlier.length ? [...current, heading, ...earlier] : current
})

const isOwn = (comment: MockCommentDto): boolean =>
  props.canComment && comment.author.type === 'USER' && comment.author.id === props.userId

const selectLabel = (comment: MockCommentDto): string => t('fleet.mocks.comments.show', {
  author: comment.author.name,
  label: comment.anchor ? anchorLabel(comment.anchor) : t('fleet.mocks.comments.wholeMock'),
})
</script>

<template>
  <p v-if="!entries.length" class="py-4 text-center text-sm text-muted-foreground">
    {{ t(props.tab === 'open' ? 'fleet.mocks.comments.empty' : 'fleet.mocks.comments.emptyResolved') }}
  </p>
  <ul v-else :aria-label="t('fleet.mocks.comments.title')" class="space-y-2">
    <template v-for="entry in entries" :key="entry.key">
      <li v-if="!entry.comment" data-testid="mock-comment-earlier" class="pt-2 text-xs font-semibold uppercase text-muted-foreground">
        {{ t('fleet.mocks.comments.earlier') }}
      </li>
      <li
        v-else
        :id="`mock-comment-${entry.comment.id}`"
        :data-testid="`mock-comment-${entry.comment.id}`"
        :aria-current="props.hotId === entry.comment.id ? 'true' : undefined"
        class="space-y-2 rounded-md border p-3"
        :class="props.hotId === entry.comment.id ? 'border-primary bg-accent' : 'border-border'"
        @click="emit('select', entry.comment.id)"
      >
        <button type="button" data-testid="mock-comment-select" class="flex w-full min-w-0 items-center gap-2 text-left text-xs text-muted-foreground" :aria-label="selectLabel(entry.comment)">
          <span
            v-if="!entry.earlier && props.numberOf.has(entry.comment.id)"
            data-testid="mock-comment-number"
            class="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1 font-semibold text-primary-foreground"
          >{{ props.numberOf.get(entry.comment.id) }}</span>
          <span class="min-w-0 flex-1 truncate font-mono">
            {{ entry.comment.anchor ? anchorLabel(entry.comment.anchor) : t('fleet.mocks.comments.wholeMock') }}
          </span>
          <span v-if="entry.comment.version !== props.version">{{ t('fleet.mocks.comments.versionTag', { n: entry.comment.version }) }}</span>
        </button>
        <Button
          v-if="entry.earlier"
          type="button"
          variant="link"
          size="sm"
          data-testid="mock-comment-goto"
          @click.stop="emit('version', entry.comment.version)"
        >
          {{ t('fleet.mocks.comments.goToVersion', { n: entry.comment.version }) }}
        </Button>

        <MockCommentItem
          :comment="entry.comment"
          :own="isOwn(entry.comment)"
          :slug="props.slug"
          :draft="props.editDrafts[entry.comment.id]"
          @edit-draft="(id: string, value: string | null) => emit('edit-draft', id, value)"
          @submit-edit="(id: string) => emit('submit-edit', id)"
          @remove="(id: string) => emit('remove', id)"
        />
        <div v-for="reply in entry.comment.replies" :key="reply.id" class="border-l border-border pl-3">
          <MockCommentItem
            :comment="reply"
            :own="isOwn(reply)"
            :slug="props.slug"
            :draft="props.editDrafts[reply.id]"
            @edit-draft="(id: string, value: string | null) => emit('edit-draft', id, value)"
            @submit-edit="(id: string) => emit('submit-edit', id)"
            @remove="(id: string) => emit('remove', id)"
          />
        </div>

        <div v-if="props.canComment && !entry.comment.deleted" class="space-y-2" @click.stop>
          <template v-if="props.replyDrafts[entry.comment.id] !== undefined">
            <Textarea
              :model-value="props.replyDrafts[entry.comment.id]"
              :maxlength="COMMENT_BODY_MAX"
              :aria-label="t('fleet.mocks.comments.replyLabel', { author: entry.comment.author.name })"
              data-testid="mock-reply-input"
              @update:model-value="(value: string) => emit('reply-draft', entry.comment.id, value)"
              @keydown.esc.stop="emit('reply-draft', entry.comment.id, null)"
            />
            <div class="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" data-testid="mock-reply-cancel" @click="emit('reply-draft', entry.comment.id, null)">
                {{ t('fleet.mocks.comments.cancel') }}
              </Button>
              <Button type="button" size="sm" data-testid="mock-reply-submit" :disabled="!props.replyDrafts[entry.comment.id]?.trim()" @click="emit('submit-reply', entry.comment.id)">
                {{ t('fleet.mocks.comments.postReply') }}
              </Button>
            </div>
          </template>
          <div class="flex gap-2">
            <Button v-if="props.replyDrafts[entry.comment.id] === undefined" type="button" variant="ghost" size="sm" data-testid="mock-comment-reply" @click="emit('reply-draft', entry.comment.id, '')">
              {{ t('fleet.mocks.comments.reply') }}
            </Button>
            <Button type="button" variant="ghost" size="sm" data-testid="mock-comment-resolve" @click="emit('resolve', entry.comment.id, entry.comment.resolvedAt === null)">
              {{ t(entry.comment.resolvedAt === null ? 'fleet.mocks.comments.resolve' : 'fleet.mocks.comments.reopen') }}
            </Button>
          </div>
        </div>
      </li>
    </template>
  </ul>
</template>
