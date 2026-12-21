<template>
  <form data-testid="probe-form">
    <!-- US-001 AC-2: the id prop FormField is given is the id its control and label get. -->
    <FormField v-if="kind === 'explicit-id'" id="user-email" v-slot="{ componentField }" name="email">
      <FormItem>
        <FormLabel>Email</FormLabel>
        <FormControl><Input v-bind="componentField" /></FormControl>
        <FormMessage />
      </FormItem>
    </FormField>

    <!-- US-001 AC-6: the primitives outside any FormField render as they always did. -->
    <FormItem v-else-if="kind === 'bare'">
      <FormLabel>Loose label</FormLabel>
      <FormControl><Input /></FormControl>
      <FormMessage />
    </FormItem>

    <!-- US-001 AC-7: a consumer's own id, aria-describedby and label for are never overwritten. -->
    <FormField v-else-if="kind === 'own-attributes'" v-slot="{ componentField }" name="email">
      <FormItem>
        <FormLabel for="x">Email</FormLabel>
        <FormControl>
          <Input id="x" v-bind="componentField" aria-describedby="y" />
        </FormControl>
        <FormMessage />
      </FormItem>
    </FormField>

    <!-- US-001 AC-15: the radix-vue Select root cannot take these attributes, so FormControl skips it. -->
    <FormField v-else-if="kind === 'select'" v-slot="{ componentField }" name="email">
      <FormItem>
        <FormLabel>Provider</FormLabel>
        <FormControl><Select v-bind="childAttrs" v-bind="componentField" /></FormControl>
        <FormMessage />
      </FormItem>
    </FormField>

    <!-- US-001 AC-15: :wire="false" leaves the slot exactly as the consumer rendered it. -->
    <FormField v-else-if="kind === 'unwired'" v-slot="{ componentField }" name="email">
      <FormItem>
        <FormLabel>Email</FormLabel>
        <FormControl :wire="false"><Input v-bind="componentField" /></FormControl>
        <FormMessage />
      </FormItem>
    </FormField>
  </form>
</template>

<script setup lang="ts">
import { computed, provide, ref } from 'vue'
import { useForm } from 'vee-validate'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import * as z from 'zod'

const props = defineProps<{ kind: string; legacyError?: string; childId?: string }>()

/** The consumer's own attribute on the Select child, bound only when it is actually given. */
const childAttrs = computed(() => (props.childId ? { id: props.childId } : {}))

// The string `errorMessage` provide stays after US-001: a FormMessage that is not inside a
// FormField still reads it (tests/helpers/vee-form-harness.ts relies on the same pair).
if (props.legacyError) provide('errorMessage', ref(props.legacyError))

// validateOnMount gives every probe its error without a submit: these cases are about the
// attributes an error produces, not about validation itself.
useForm({
  validationSchema: toTypedSchema(z.object({ email: z.string().min(1, 'Email is required') })),
  initialValues: { email: '' },
  validateOnMount: true,
})
</script>
