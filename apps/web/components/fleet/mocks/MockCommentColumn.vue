<script setup lang="ts">
import { computed, ref } from 'vue'
import MockCommentComposer from '~/components/fleet/mocks/MockCommentComposer.vue'
import MockCommentList from '~/components/fleet/mocks/MockCommentList.vue'
import type { MockComments } from '~/composables/useMockComments'
import type { CommentTab, MockReview } from '~/composables/useMockReview'

/**
 * The comment column beside the mock. On a phone it is a bottom sheet, shown and hidden by CSS so that it is one
 * element either way and what is being typed stays.
 */
const props = defineProps<{
  store: MockComments
  review: MockReview
  version: number | null
  canComment: boolean
  userId: string | null
  canModerate: boolean
  turnOpen: boolean
}>()

const emit = defineEmits<{ version: [version: number] }>()

const { t } = useI18n()

const comments = computed(() => props.store.comments.value)
const state = computed(() => props.store.state.value)
const {
  composer, replyDrafts, editDrafts, tab, sheetOpen, hotId, missingIds, pendingIds, saving, error, pinned, openCount,
} = props.review
const wholeButton = ref<{ $el?: { focus?: () => void } } | null>(null)
defineExpose({ focusWhole: (): void => { wholeButton.value?.$el?.focus?.() } })
const resolvedCount = computed(() => comments.value.length - openCount.value)
const tabs = computed<{ value: CommentTab; label: string }[]>(() => [
  { value: 'open', label: t('fleet.mocks.comments.open', { n: openCount.value }) },
  { value: 'resolved', label: t('fleet.mocks.comments.resolved', { n: resolvedCount.value }) },
])
</script>

<template>
  <aside
    data-testid="mock-comments"
    :aria-label="t('fleet.mocks.comments.title')"
    class="space-y-3 max-sm:fixed max-sm:inset-x-0 max-sm:bottom-0 max-sm:z-40 max-sm:max-h-[75dvh] max-sm:overflow-y-auto max-sm:border-t max-sm:border-border max-sm:bg-background max-sm:p-4 max-sm:shadow-lg"
    :class="sheetOpen ? '' : 'max-sm:hidden'"
  >
    <div class="flex items-center gap-2">
      <Button
        v-for="option in tabs"
        :key="option.value"
        :data-testid="`mock-tab-${option.value}`"
        type="button"
        size="sm"
        :variant="tab === option.value ? 'secondary' : 'ghost'"
        :aria-pressed="tab === option.value"
        @click="tab = option.value"
      >
        {{ option.label }}
      </Button>
      <Button data-testid="mock-comments-close" type="button" variant="outline" size="sm" class="ml-auto sm:hidden" @click="sheetOpen = false">
        {{ t('fleet.mocks.comments.close') }}
      </Button>
    </div>

    <p v-if="error" role="alert" data-testid="mock-comment-error" class="text-sm text-status-rejected">{{ error }}</p>

    <div v-if="state === 'error'" role="alert" class="space-y-2 text-sm text-muted-foreground">
      <p>{{ t('fleet.mocks.comments.loadFailed') }}</p>
      <Button type="button" variant="outline" size="sm" @click="props.store.load()">{{ t('fleet.mocks.comments.retry') }}</Button>
    </div>
    <LoadingState v-else-if="state === 'loading'" />
    <MockCommentList
      v-else
      :comments="comments"
      :tab="tab"
      :number-of="pinned.numberOf"
      :missing-ids="missingIds"
      :version="props.version"
      :hot-id="hotId"
      :can-comment="props.canComment"
      :user-id="props.userId"
      :can-moderate="props.canModerate"
      :reply-drafts="replyDrafts"
      :edit-drafts="editDrafts"
      :pending-ids="pendingIds"
      :turn-open="props.turnOpen"
      @select="(id: string) => (hotId = id)"
      @version="(n: number) => emit('version', n)"
      @reply-draft="props.review.setReplyDraft"
      @edit-draft="props.review.setEditDraft"
      @reply-escape="props.review.escapeReply"
      @edit-escape="props.review.escapeEdit"
      @reply-focus="(id: string, focused: boolean) => props.review.setBoxFocus('reply', id, focused)"
      @edit-focus="(id: string, focused: boolean) => props.review.setBoxFocus('edit', id, focused)"
      @submit-reply="props.review.submitReply"
      @submit-edit="props.review.submitEdit"
      @remove="props.review.remove"
      @resolve="props.review.resolve"
    />

    <template v-if="props.canComment">
      <MockCommentComposer
        v-if="composer"
        :anchor="composer.anchor"
        :body="composer.body"
        :saving="saving"
        :draft-version="composer.version"
        :shown-version="props.version"
        @version="(n: number) => emit('version', n)"
        @update:body="props.review.setComposerBody"
        @save="props.review.save()"
        @cancel="props.review.cancel()"
        @escape="props.review.escape()"
      />
      <Button
        v-else
        ref="wholeButton"
        data-testid="mock-comment-whole"
        type="button"
        variant="outline"
        size="sm"
        class="w-full"
        :disabled="props.version === null"
        @click="props.review.openComposer(null)"
      >
        {{ t('fleet.mocks.comments.whole') }}
      </Button>
    </template>
  </aside>
</template>
