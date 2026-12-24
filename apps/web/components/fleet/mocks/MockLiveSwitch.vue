<script setup lang="ts">
import { computed } from 'vue'
import { usd } from '~/lib/fleet-analytics-format'
import type { LiveStatus } from '~/lib/mock-live-edit'

/** The live edit switch, what it is doing, and what the thread has cost. The refusal is shown as text only. */
const props = defineProps<{
  available: boolean
  on: boolean
  status: LiveStatus
  refusal: string | null
  /** The thread's money strings; null while unknown. */
  costUsd: string | null
  maxCostUsd: string | null
  /** The switch turned itself off with saved comments still to be sent. */
  turnedOff: boolean
}>()
const emit = defineEmits<{ toggle: [value: boolean] }>()

const { t } = useI18n()
/** What happens next to the comments of a refused send; null for the other statuses. */
const savedKey = computed(() => {
  if (props.status === 'refused') return 'fleet.mocks.live.saved'
  return props.status === 'undelivered' ? 'fleet.mocks.live.savedUntilNextSave' : null
})
const statusKey = computed(() =>
  props.status === 'heldIdle' ? 'fleet.mocks.live.heldIdle' : `fleet.mocks.live.status.${props.status}`)
</script>

<template>
  <div v-if="props.available" data-testid="mock-live" class="space-y-1">
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
      <Switch id="mock-live-switch" data-testid="mock-live-switch" :checked="props.on" @update:checked="(value: boolean) => emit('toggle', value)" />
      <Label for="mock-live-switch">{{ t('fleet.mocks.live.label') }}</Label>
      <span v-if="props.on && props.costUsd !== null && props.maxCostUsd !== null" data-testid="mock-live-cost" class="text-sm text-muted-foreground">
        {{ t('fleet.mocks.live.cost', { cost: usd(props.costUsd), max: usd(props.maxCostUsd) }) }}
      </span>
    </div>
    <p class="text-xs text-muted-foreground">{{ t('fleet.mocks.live.hint') }}</p>
    <div v-if="props.on && props.status !== 'idle'" role="status" data-testid="mock-live-status" class="break-words text-sm text-muted-foreground">
      <template v-if="savedKey">
        <p>{{ props.refusal }}</p>
        <p>{{ t(savedKey) }}</p>
      </template>
      <p v-else>{{ t(statusKey) }}</p>
    </div>
  </div>
  <p v-else-if="props.turnedOff" role="status" data-testid="mock-live-turned-off" class="text-sm text-muted-foreground">
    {{ t('fleet.mocks.live.turnedOff') }}
  </p>
</template>
