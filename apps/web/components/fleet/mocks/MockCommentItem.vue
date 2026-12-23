<script setup lang="ts">
import { computed } from 'vue'
import { COMMENT_BODY_MAX } from '~/lib/mock-comment-view'
import { renderThreadMarkdown } from '~/lib/thread-markdown'
import type { MockCommentDto } from '~/lib/mock-comment-types'

/**
 * One comment or reply: its author, its body and the author's own Edit and Delete. The body is untrusted text and
 * reaches HTML only through the thread transcript's sanitizing renderer; every other string is interpolated.
 */
const props = defineProps<{
  comment: MockCommentDto
  /** The signed-in user may comment and wrote this one. */
  own: boolean
  slug: string
  /** The text being edited, or undefined when the comment is not being edited. */
  draft?: string
  /** A write on this comment is in flight. */
  busy?: boolean
}>()

const emit = defineEmits<{
  'edit-draft': [id: string, value: string | null]
  'submit-edit': [id: string]
  remove: [id: string]
}>()

const { t } = useI18n()

/** Empty when the renderer drops everything (a body that is only a raw image): the text is shown instead. */
const html = computed(() => props.comment.deleted ? '' : renderThreadMarkdown(props.comment.body, props.slug).trim())
</script>

<template>
  <div class="space-y-1">
    <p class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <span class="font-medium text-foreground">{{ props.comment.author.name }}</span>
      <span v-if="props.comment.editedAt && !props.comment.deleted">{{ t('fleet.mocks.comments.edited') }}</span>
      <span v-if="props.comment.pendingSend" class="rounded border border-border px-1">{{ t('fleet.mocks.comment.pendingSend') }}</span>
      <span v-else-if="props.comment.sentAt" class="rounded border border-border px-1">{{ t('fleet.mocks.comments.sent') }}</span>
    </p>

    <p v-if="props.comment.deleted" data-testid="mock-comment-body" class="text-sm italic text-muted-foreground">
      {{ t('fleet.mocks.comments.deleted') }}
    </p>
    <div v-else-if="props.own && props.draft !== undefined" class="space-y-2" @click.stop>
      <Textarea
        :model-value="props.draft"
        :maxlength="COMMENT_BODY_MAX"
        :aria-label="t('fleet.mocks.comments.editLabel')"
        data-testid="mock-edit-input"
        :disabled="props.busy"
        @update:model-value="(value: string) => emit('edit-draft', props.comment.id, value)"
        @keydown.esc.stop="props.busy || emit('edit-draft', props.comment.id, null)"
      />
      <div class="flex justify-end gap-2">
        <Button type="button" variant="outline" size="sm" data-testid="mock-edit-cancel" :disabled="props.busy" @click="emit('edit-draft', props.comment.id, null)">
          {{ t('fleet.mocks.comments.cancel') }}
        </Button>
        <Button type="button" size="sm" data-testid="mock-edit-submit" :disabled="props.busy || !props.draft.trim()" @click="emit('submit-edit', props.comment.id)">
          {{ t('fleet.mocks.comments.saveEdit') }}
        </Button>
      </div>
    </div>
    <div v-else-if="html" data-testid="mock-comment-body" class="markdown-body overflow-x-auto break-words text-sm" v-html="html" />
    <p v-else data-testid="mock-comment-body" class="whitespace-pre-wrap break-words text-sm">{{ props.comment.body }}</p>

    <div v-if="props.own && !props.comment.deleted && props.draft === undefined" class="flex gap-2">
      <Button type="button" variant="ghost" size="sm" data-testid="mock-comment-edit" :disabled="props.busy" @click="emit('edit-draft', props.comment.id, props.comment.body)">
        {{ t('fleet.mocks.comments.edit') }}
      </Button>
      <Button type="button" variant="ghost" size="sm" data-testid="mock-comment-delete" :disabled="props.busy" @click="emit('remove', props.comment.id)">
        {{ t('fleet.mocks.comments.delete') }}
      </Button>
    </div>
  </div>
</template>
