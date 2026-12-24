<script setup lang="ts">
import { computed } from 'vue'
import MockCommentItem from '~/components/fleet/mocks/MockCommentItem.vue'
import { anchorLabel, authorLabel, COMMENT_BODY_MAX, isAgentWorkingOn, isOpen } from '~/lib/mock-comment-view'
import type { MockCommentDto } from '~/lib/mock-comment-types'
import type { CommentTab } from '~/composables/useMockReview'

/**
 * The comments of one tab. On the Open tab, a comment written on another version whose pin the frame could not
 * place moves under "From earlier versions" or "From later versions". It is one keyed list, so moving a comment keeps its elements.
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
  /** The viewer manages the mock: they may delete what others wrote on it. */
  canModerate?: boolean
  replyDrafts: Readonly<Record<string, string>>
  editDrafts: Readonly<Record<string, string>>
  /** The comments with a write in flight. */
  pendingIds?: ReadonlySet<string>
  /** The thread has a message in a turn or queued for one. */
  turnOpen?: boolean
}>()

const emit = defineEmits<{
  select: [id: string]
  version: [version: number]
  'reply-draft': [id: string, value: string | null]
  'edit-draft': [id: string, value: string | null]
  'reply-escape': [id: string]
  'edit-escape': [id: string]
  'reply-focus': [id: string, focused: boolean]
  'edit-focus': [id: string, focused: boolean]
  'submit-reply': [id: string]
  'submit-edit': [id: string]
  remove: [id: string]
  resolve: [id: string, resolved: boolean]
}>()

const { t } = useI18n()

type Group = 'current' | 'earlier' | 'later'
type Entry =
  | { key: string; comment: MockCommentDto; group: Group; heading: null }
  | { key: Group; comment: null; group: Group; heading: string }

const groupOf = (comment: MockCommentDto): Group => {
  if (props.tab !== 'open' || props.version === null || !props.missingIds.has(comment.id)) return 'current'
  if (comment.version === props.version) return 'current'
  return comment.version < props.version ? 'earlier' : 'later'
}

const entries = computed<Entry[]>(() => {
  const shown = props.comments.filter(comment => isOpen(comment) === (props.tab === 'open'))
  const grouped = shown.map((comment): Entry => ({ key: comment.id, comment, group: groupOf(comment), heading: null }))
  const inGroup = (group: Group): Entry[] => grouped.filter(entry => entry.group === group)
  const under = (group: Group, heading: (n: number) => string): Entry[] => {
    const members = inGroup(group)
    return members.length ? [{ key: group, comment: null, group, heading: heading(members.length) }, ...members] : []
  }
  return [
    ...inGroup('current'),
    ...under('earlier', () => t('fleet.mocks.comments.earlier')),
    ...under('later', n => t('fleet.mocks.fromLaterVersions', { n })),
  ]
})

const isPending = (id: string): boolean => props.pendingIds?.has(id) ?? false

const isOwn = (comment: MockCommentDto): boolean =>
  props.canComment && isAuthor(comment)

const isAuthor = (comment: MockCommentDto): boolean =>
  comment.author.type === 'USER' && comment.author.id === props.userId

const isModerated = (comment: MockCommentDto): boolean => (props.canModerate ?? false) && !isAuthor(comment)

/** What the comment is on. Text from the mock is quoted, so that it reads as the mock's and not as koda's. */
const target = (comment: MockCommentDto): string => comment.anchor
  ? t('fleet.mocks.comments.anchorChip', { label: anchorLabel(comment.anchor) })
  : t('fleet.mocks.comments.wholeMock')

const selectLabel = (comment: MockCommentDto): string => t('fleet.mocks.comments.show', {
  author: authorLabel(comment.author, t),
  label: target(comment),
})
</script>

<template>
  <p v-if="!entries.length" class="py-4 text-center text-sm text-muted-foreground">
    {{ t(props.tab === 'open' ? 'fleet.mocks.comments.empty' : 'fleet.mocks.comments.emptyResolved') }}
  </p>
  <ul v-else :aria-label="t('fleet.mocks.comments.title')" class="space-y-2">
    <template v-for="entry in entries" :key="entry.key">
      <li v-if="!entry.comment" :data-testid="`mock-comment-${entry.group}`" class="pt-2 text-xs font-semibold uppercase text-muted-foreground">
        {{ entry.heading }}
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
        <button type="button" data-testid="mock-comment-select" class="flex w-full min-w-0 items-center gap-2 text-left text-xs text-muted-foreground" :aria-describedby="`mock-comment-desc-${entry.comment.id}`">
          <span
            v-if="entry.group === 'current' && props.numberOf.has(entry.comment.id)"
            data-testid="mock-comment-number"
            class="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1 font-semibold text-primary-foreground"
          >{{ props.numberOf.get(entry.comment.id) }}</span>
          <span class="min-w-0 flex-1 break-words font-mono [overflow-wrap:anywhere]">
            {{ target(entry.comment) }}
          </span>
          <span v-if="entry.comment.version !== props.version">{{ t('fleet.mocks.comments.versionTag', { n: entry.comment.version }) }}</span>
        </button>
        <span :id="`mock-comment-desc-${entry.comment.id}`" class="sr-only">{{ selectLabel(entry.comment) }}</span>
        <Button
          v-if="entry.group !== 'current'"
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
          :moderated="isModerated(entry.comment)"
          :draft="props.editDrafts[entry.comment.id]"
          :busy="isPending(entry.comment.id)"
          :working="isAgentWorkingOn(entry.comment, props.turnOpen ?? false)"
          @edit-draft="(id: string, value: string | null) => emit('edit-draft', id, value)"
          @edit-escape="(id: string) => emit('edit-escape', id)"
          @edit-focus="(id: string, focused: boolean) => emit('edit-focus', id, focused)"
          @submit-edit="(id: string) => emit('submit-edit', id)"
          @remove="(id: string) => emit('remove', id)"
        />
        <div v-for="reply in entry.comment.replies" :key="reply.id" class="border-l border-border pl-3">
          <MockCommentItem
            :comment="reply"
            :own="isOwn(reply)"
            :moderated="isModerated(reply)"
            :draft="props.editDrafts[reply.id]"
            :busy="isPending(reply.id)"
            @edit-draft="(id: string, value: string | null) => emit('edit-draft', id, value)"
            @edit-escape="(id: string) => emit('edit-escape', id)"
            @edit-focus="(id: string, focused: boolean) => emit('edit-focus', id, focused)"
            @submit-edit="(id: string) => emit('submit-edit', id)"
            @remove="(id: string) => emit('remove', id)"
          />
        </div>

        <div v-if="props.canComment && !entry.comment.deleted" class="space-y-2" @click.stop>
          <template v-if="props.replyDrafts[entry.comment.id] !== undefined">
            <Textarea
              :model-value="props.replyDrafts[entry.comment.id]"
              :maxlength="COMMENT_BODY_MAX"
              :aria-label="t('fleet.mocks.comments.replyLabel', { author: authorLabel(entry.comment.author, t) })"
              data-testid="mock-reply-input"
              :disabled="isPending(entry.comment.id)"
              @update:model-value="(value: string) => emit('reply-draft', entry.comment.id, value)"
              @keydown.esc.stop="(event: KeyboardEvent) => event.isComposing || isPending(entry.comment.id) || emit('reply-escape', entry.comment.id)"
              @focus="emit('reply-focus', entry.comment.id, true)"
              @blur="emit('reply-focus', entry.comment.id, false)"
            />
            <div class="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" data-testid="mock-reply-cancel" :disabled="isPending(entry.comment.id)" @click="emit('reply-draft', entry.comment.id, null)">
                {{ t('fleet.mocks.comments.cancel') }}
              </Button>
              <Button type="button" size="sm" data-testid="mock-reply-submit" :disabled="isPending(entry.comment.id) || !props.replyDrafts[entry.comment.id]?.trim()" @click="emit('submit-reply', entry.comment.id)">
                {{ t('fleet.mocks.comments.postReply') }}
              </Button>
            </div>
          </template>
          <div class="flex gap-2">
            <Button v-if="props.replyDrafts[entry.comment.id] === undefined" type="button" variant="ghost" size="sm" data-testid="mock-comment-reply" :disabled="isPending(entry.comment.id)" @click="emit('reply-draft', entry.comment.id, '')">
              {{ t('fleet.mocks.comments.reply') }}
            </Button>
            <Button type="button" variant="ghost" size="sm" data-testid="mock-comment-resolve" :disabled="isPending(entry.comment.id)" @click="emit('resolve', entry.comment.id, entry.comment.resolvedAt === null)">
              {{ t(entry.comment.resolvedAt === null ? 'fleet.mocks.comments.resolve' : 'fleet.mocks.comments.reopen') }}
            </Button>
          </div>
        </div>
      </li>
    </template>
  </ul>
</template>
