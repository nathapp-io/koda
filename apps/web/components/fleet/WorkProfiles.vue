<script setup lang="ts">
import FleetTokenListInput from '~/components/fleet/FleetTokenListInput.vue'

defineProps<{
  modelValue: string[]
  suggestions: string[]
  descriptions?: Record<string, string>
  recommended?: boolean
  schedule?: boolean
}>()
defineEmits<{ 'update:modelValue': [value: string[]] }>()
const { t } = useI18n()
</script>

<template>
  <FormField name="profiles">
    <FormItem>
      <FormLabel>{{ t(schedule ? 'fleet.schedules.form.profiles' : 'fleet.dispatch.profiles') }}</FormLabel>
      <FleetTokenListInput
        :model-value="modelValue"
        :suggestions="suggestions"
        :descriptions="descriptions"
        :placeholder="t(schedule ? 'fleet.schedules.form.profilePlaceholder' : 'fleet.dispatch.profilePlaceholder')"
        :test-id="schedule ? 'fleet-schedule-profiles' : 'dispatch-profiles'"
        group-by-prefix
        collapsible
        @update:model-value="$emit('update:modelValue', $event)"
      />
      <p v-if="recommended" class="text-xs text-muted-foreground" data-testid="dispatch-profiles-recommended">{{ t('fleet.dispatch.profilesRecommended') }}</p>
      <p class="text-xs text-muted-foreground">{{ t('fleet.dispatch.profilesHint') }}</p>
      <FormMessage />
    </FormItem>
  </FormField>
</template>
