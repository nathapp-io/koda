<template>
  <slot :componentField="componentField" :errorMessage="errorMessage" />
</template>

<script setup lang="ts">
import { computed, provide, useId } from 'vue'
import { useField } from 'vee-validate'
import { FORM_FIELD_CONTEXT } from './form-field-context'

interface Props {
  name: string
  /** The id the label, control and message share; generated from the name when not given. */
  id?: string
}

const props = defineProps<Props>()

const { value, errorMessage, handleChange, handleBlur } = useField<string>(() => props.name)

/**
 * `useId()` is the same on the server and on the client, so the generated id survives hydration
 * (US-001). A form that names its own control passes the id here instead.
 */
const fieldId = props.id ?? `field-${props.name}-${useId()}`

// The string key stays: existing injectors and tests/helpers/vee-form-harness.ts read it.
provide('errorMessage', errorMessage)
provide(FORM_FIELD_CONTEXT, { id: fieldId, errorMessage })

const componentField = computed(() => ({
  modelValue: value.value,
  'onUpdate:modelValue': handleChange,
  onBlur: handleBlur,
}))
</script>
