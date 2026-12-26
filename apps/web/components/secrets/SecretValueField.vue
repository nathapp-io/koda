<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'

/**
 * A field for a value that is written and never read back: masked, kept from autofill, and warning about a
 * trailing line break. The value belongs to the parent, which empties it.
 */
const props = defineProps<{
  id: string
  testId: string
  modelValue: string
  hint: string
  breakWarning: string
  invalid?: boolean
  /** More ids that describe the field, after its own hint and warning. */
  describedBy?: ReadonlyArray<string | false>
  disabled?: boolean
}>()
const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

const { t } = useI18n()

/** Kept in a key or certificate file, but usually a paste slip in a token, which the mask hides. */
const endsWithBreak = computed(() => /[\r\n]$/.test(props.modelValue))
const description = computed(() => [
  `${props.id}-hint`,
  endsWithBreak.value && `${props.id}-trailing-break`,
  ...(props.describedBy ?? []),
].filter(Boolean).join(' '))

const field = ref<HTMLTextAreaElement | null>(null)

/** Puts the person at the end of the value. */
function focus(): void {
  const element = field.value
  if (!element || typeof element.focus !== 'function') return
  element.focus()
  element.setSelectionRange(element.value.length, element.value.length)
}
defineExpose({ focus })

/** The pressed button goes with the breaks, so the focus moves to the value. */
async function removeTrailingBreaks(): Promise<void> {
  emit('update:modelValue', props.modelValue.replace(/(?<![\r\n])[\r\n]+$/, ''))
  await nextTick()
  focus()
}
</script>

<template>
  <!-- A textarea keeps a key's or certificate's line breaks, which a single-line input drops; it is masked by style. -->
  <textarea
    :id="id"
    ref="field"
    :value="modelValue"
    rows="3"
    autocomplete="off"
    autocapitalize="off"
    autocorrect="off"
    spellcheck="false"
    data-1p-ignore
    data-lpignore="true"
    style="-webkit-text-security: disc; text-security: disc"
    class="flex w-full resize-y rounded-md border border-input bg-background px-3 py-2 font-mono text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    :disabled="disabled"
    :aria-invalid="invalid ? 'true' : undefined"
    :aria-describedby="description"
    :data-testid="testId"
    @input="emit('update:modelValue', ($event.target as HTMLTextAreaElement).value)"
  />
  <p :id="`${id}-hint`" class="text-xs text-muted-foreground">{{ hint }}</p>
  <!-- Always in the page: a screen reader announces a change to a status, not one that arrives with its text. -->
  <p
    :id="`${id}-trailing-break`"
    role="status"
    :class="endsWithBreak ? 'text-sm text-priority-high' : 'sr-only'"
    :data-testid="endsWithBreak ? `${id}-trailing-break` : undefined"
  >{{ endsWithBreak ? breakWarning : '' }}</p>
  <Button v-if="endsWithBreak" type="button" variant="outline" size="sm" :data-testid="`${id}-remove-break`" @click="removeTrailingBreaks">{{ t('secrets.removeBreak') }}</Button>
</template>
