<template>
  <label :for="forAttr" :class="cn('text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70', $attrs.class)">
    <slot />
  </label>
</template>

<script setup lang="ts">
import { computed, inject } from 'vue'
import { cn } from '~/lib/utils'
import { FORM_FIELD_CONTEXT } from './form-field-context'
import type { FormFieldContext } from './form-field-context'

interface Props {
  /** The control this label names; defaults to the id of the FormField it sits in. */
  for?: string
}

const props = defineProps<Props>()

const field = inject<FormFieldContext | null>(FORM_FIELD_CONTEXT, null)

// A consumer's own `for` wins: a form that names its own control keeps naming it (login.vue).
const forAttr = computed(() => props.for ?? field?.id)
</script>
