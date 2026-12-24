<script setup lang="ts">
import { authorLabel, COMMENT_BODY_MAX } from '~/lib/mock-comment-view'
import type { MockCommentDto } from '~/lib/mock-comment-types'

/**
 * One comment or reply: its author, its body, the author's own Edit and Delete, and a manager's Delete. The body is
 * untrusted text and is shown as plain text, exactly the characters the agent reads: a rendering could hide some from
 * the person who sends it. Every string is interpolated.
 */
const props = defineProps<{
  comment: MockCommentDto
  /** The signed-in user may comment and wrote this one. */
  own: boolean
  /** The signed-in user manages the mock and somebody else wrote this one. */
  moderated?: boolean
  /** The text being edited, or undefined when the comment is not being edited. */
  draft?: string
  /** A write on this comment is in flight. */
  busy?: boolean
  /** The agent is working on this comment; said in place of "sent". */
  working?: boolean
}>()

const emit = defineEmits<{
  'edit-draft': [id: string, value: string | null]
  /** Escape in the edit box. */
  'edit-escape': [id: string]
  'edit-focus': [id: string, focused: boolean]
  'submit-edit': [id: string]
  remove: [id: string]
}>()

const { t } = useI18n()
</script>

<template>
  <div class="space-y-1">
    <p class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <span class="font-medium text-foreground">{{ authorLabel(props.comment.author, t) }}</span>
      <span v-if="props.comment.editedAt && !props.comment.deleted">{{ t('fleet.mocks.comments.edited') }}</span>
      <span v-if="props.comment.pendingSend" class="rounded border border-border px-1">{{ t('fleet.mocks.comment.pendingSend') }}</span>
      <span v-else-if="props.working" data-testid="mock-comment-working" class="rounded border border-border px-1">{{ t('fleet.mocks.comments.working') }}</span>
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
        @keydown.esc.stop="(event: KeyboardEvent) => event.isComposing || props.busy || emit('edit-escape', props.comment.id)"
        @focus="emit('edit-focus', props.comment.id, true)"
        @blur="emit('edit-focus', props.comment.id, false)"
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
    <p v-else data-testid="mock-comment-body" class="whitespace-pre-wrap break-words text-sm [overflow-wrap:anywhere]">{{ props.comment.body }}</p>

    <div v-if="(props.own ? props.draft === undefined : props.moderated) && !props.comment.deleted" class="flex gap-2">
      <Button v-if="props.own" type="button" variant="ghost" size="sm" data-testid="mock-comment-edit" :disabled="props.busy" @click="emit('edit-draft', props.comment.id, props.comment.body)">
        {{ t('fleet.mocks.comments.edit') }}
      </Button>
      <Button type="button" variant="ghost" size="sm" data-testid="mock-comment-delete" :disabled="props.busy" @click="emit('remove', props.comment.id)">
        {{ t('fleet.mocks.comments.delete') }}
      </Button>
    </div>
  </div>
</template>
