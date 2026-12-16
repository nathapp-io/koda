<template>
  <p v-if="errorMessage" :id="messageId" :role="messageRole" :class="cn('text-sm font-medium text-status-rejected', $attrs.class)">
    {{ errorMessage }}
  </p>
</template>

<script setup lang="ts">
import { computed, inject } from 'vue'
import type { Ref } from 'vue'
import { cn } from '~/lib/utils'
import { FORM_FIELD_CONTEXT } from './form-field-context'
import type { FormFieldContext } from './form-field-context'

interface Props {
  name?: string
  /** Overrides the id the FormField would give this message (a hand-wired form names it itself). */
  id?: string
}

const props = defineProps<Props>()

const field = inject<FormFieldContext | null>(FORM_FIELD_CONTEXT, null)
// The string `errorMessage` provide stays: a message outside a FormField still reads it, the way
// tests/helpers/vee-form-harness.ts pairs them.
const providedError = inject<Ref<string | undefined> | string>('errorMessage', '')

const errorMessage = computed<string | undefined>(() => {
  if (field) return field.errorMessage.value
  return typeof providedError === 'string' ? providedError : providedError?.value
})

// Outside a FormField the message renders as it always did: unnamed, and not a live region.
const messageId = computed(() => props.id ?? (field ? `${field.id}-message` : undefined))
const messageRole = computed(() => (field ? 'alert' : undefined))
</script>
