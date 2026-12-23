<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useId, watch } from 'vue'
import { anchorLabel, COMMENT_BODY_MAX } from '~/lib/mock-comment-view'
import type { MockAnchor } from '~/lib/mock-comment-types'

/** The new comment, on a picked element or on the whole mock. Nothing is saved until Comment is pressed. */
const props = defineProps<{
  anchor: MockAnchor | null
  body: string
  saving: boolean
  /** The version the element was picked on, and the one on screen. */
  draftVersion: number
  shownVersion: number | null
}>()
const emit = defineEmits<{
  'update:body': [body: string]
  save: []
  cancel: []
  escape: []
  version: [version: number]
}>()

const { t } = useI18n()
const inputId = useId()
const input = ref<{ $el?: { focus?: () => void } } | null>(null)

const elsewhere = computed(() =>
  props.anchor !== null && props.shownVersion !== null && props.draftVersion !== props.shownVersion)

const title = computed(() => {
  if (!props.anchor) return t('fleet.mocks.comments.newOnWhole')
  const label = anchorLabel(props.anchor)
  if (!elsewhere.value) return t('fleet.mocks.composer.on', { label })
  return t('fleet.mocks.composer.onVersion', {
    label: t('fleet.mocks.comments.anchorChip', { label }),
    version: props.draftVersion,
  })
})

const focusInput = (): void => { input.value?.$el?.focus?.() }

onMounted(() => { void nextTick(focusInput) })
// Another pick, and the end of a save that left the composer open, bring focus back to the text.
watch([() => props.anchor, () => props.saving], () => {
  if (!props.saving) void nextTick(focusInput)
})

/** Escape is passed on, except while it is ending an input-method composition. */
const onEscape = (event: KeyboardEvent): void => {
  if (!event.isComposing) emit('escape')
}
</script>

<template>
  <form data-testid="mock-composer" class="space-y-2 rounded-md border border-border p-3" @submit.prevent="emit('save')">
    <label :for="inputId" class="block break-words text-xs text-muted-foreground">{{ title }}</label>
    <Button
      v-if="elsewhere"
      data-testid="mock-composer-version"
      type="button"
      variant="link"
      size="sm"
      :disabled="props.saving"
      @click="emit('version', props.draftVersion)"
    >
      {{ t('fleet.mocks.comments.goToVersion', { n: props.draftVersion }) }}
    </Button>
    <Textarea
      :id="inputId"
      ref="input"
      :model-value="props.body"
      :maxlength="COMMENT_BODY_MAX"
      :placeholder="t('fleet.mocks.comments.placeholder')"
      data-testid="mock-composer-input"
      :disabled="props.saving"
      @update:model-value="(value: string) => emit('update:body', value)"
      @keydown.esc.stop="onEscape"
    />
    <div class="flex justify-end gap-2">
      <Button data-testid="mock-composer-cancel" type="button" variant="outline" size="sm" :disabled="props.saving" @click="emit('cancel')">
        {{ t('fleet.mocks.comments.cancel') }}
      </Button>
      <Button data-testid="mock-composer-save" type="button" size="sm" :disabled="props.saving || !props.body.trim()" @click="emit('save')">
        {{ t('fleet.mocks.comments.save') }}
      </Button>
    </div>
  </form>
</template>
