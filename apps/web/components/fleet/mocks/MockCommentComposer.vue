<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useId } from 'vue'
import { anchorLabel, COMMENT_BODY_MAX } from '~/lib/mock-comment-view'
import type { MockAnchor } from '~/lib/mock-comment-types'

/** The new comment, on a picked element or on the whole mock. Nothing is saved until Comment is pressed. */
const props = defineProps<{ anchor: MockAnchor | null; body: string; saving: boolean }>()
const emit = defineEmits<{
  'update:body': [body: string]
  save: []
  cancel: []
}>()

const { t } = useI18n()
const inputId = useId()
const input = ref<{ $el?: { focus?: () => void } } | null>(null)

const title = computed(() => props.anchor
  ? t('fleet.mocks.comments.newOn', { label: anchorLabel(props.anchor) })
  : t('fleet.mocks.comments.newOnWhole'))

const focusInput = (): void => { input.value?.$el?.focus?.() }

onMounted(() => { void nextTick(focusInput) })

/** Escape closes the composer, except while it is ending an input-method composition. */
const onEscape = (event: KeyboardEvent): void => {
  if (!event.isComposing) emit('cancel')
}
</script>

<template>
  <form data-testid="mock-composer" class="space-y-2 rounded-md border border-border p-3" @submit.prevent="emit('save')">
    <label :for="inputId" class="block break-words text-xs text-muted-foreground">{{ title }}</label>
    <Textarea
      :id="inputId"
      ref="input"
      :model-value="props.body"
      :maxlength="COMMENT_BODY_MAX"
      :placeholder="t('fleet.mocks.comments.placeholder')"
      data-testid="mock-composer-input"
      @update:model-value="(value: string) => emit('update:body', value)"
      @keydown.esc.stop="onEscape"
    />
    <div class="flex justify-end gap-2">
      <Button data-testid="mock-composer-cancel" type="button" variant="outline" size="sm" @click="emit('cancel')">
        {{ t('fleet.mocks.comments.cancel') }}
      </Button>
      <Button data-testid="mock-composer-save" type="button" size="sm" :disabled="props.saving || !props.body.trim()" @click="emit('save')">
        {{ t('fleet.mocks.comments.save') }}
      </Button>
    </div>
  </form>
</template>
