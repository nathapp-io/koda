<script setup lang="ts">
import { computed, ref } from 'vue'

/** The hosts a masked value may be sent to, one per line. The text belongs to the parent. */
const props = defineProps<{
  id: string
  testId: string
  modelValue: string
  /** What is wrong with the hosts, or empty. */
  error: string
  /** Another element that describes the field, after its own hint and error. */
  describedBy?: string
}>()
const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

const { t } = useI18n()

const description = computed(() => [`${props.id}-hint`, props.error !== '' && `${props.id}-error`, props.describedBy].filter(Boolean).join(' '))

const field = ref<HTMLTextAreaElement | null>(null)
defineExpose({ focus: () => field.value?.focus?.() })
</script>

<template>
  <div class="space-y-2">
    <Label :for="id">{{ t('secrets.masked.hosts') }}</Label>
    <textarea
      :id="id"
      ref="field"
      :value="modelValue"
      rows="3"
      autocomplete="off"
      autocapitalize="off"
      autocorrect="off"
      spellcheck="false"
      class="flex w-full resize-y rounded-md border border-input bg-background px-3 py-2 font-mono text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
      :aria-invalid="error !== '' ? 'true' : undefined"
      :aria-describedby="description"
      :data-testid="testId"
      @input="emit('update:modelValue', ($event.target as HTMLTextAreaElement).value)"
    />
    <p :id="`${id}-hint`" class="text-xs text-muted-foreground">{{ t('secrets.masked.hostsHint') }}</p>
    <p v-if="error !== ''" :id="`${id}-error`" role="alert" class="text-sm text-status-rejected" :data-testid="`${id}-error`">{{ error }}</p>
  </div>
</template>
