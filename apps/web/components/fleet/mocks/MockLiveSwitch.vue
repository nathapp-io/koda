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
  /** A new version is selected as it arrives. */
  follow?: boolean
  /** The version held back by a comment being written, else null. */
  waitingVersion?: number | null
  /** On a phone the switches are in the options sheet, and only what is going on stays on the page. */
  part?: 'all' | 'controls' | 'status'
}>()
const emit = defineEmits<{ toggle: [value: boolean]; follow: [value: boolean] }>()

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
  <div v-if="props.available && (props.part !== 'status' || props.on)" :data-testid="props.part === 'controls' ? 'mock-live-controls' : 'mock-live'" class="space-y-1">
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
      <template v-if="props.part !== 'status'">
        <Switch id="mock-live-switch" data-testid="mock-live-switch" :checked="props.on" @update:checked="(value: boolean) => emit('toggle', value)" />
        <Label for="mock-live-switch">{{ t('fleet.mocks.live.label') }}</Label>
        <template v-if="props.on">
          <Switch id="mock-live-follow" data-testid="mock-live-follow" :checked="props.follow" @update:checked="(value: boolean) => emit('follow', value)" />
          <Label for="mock-live-follow">{{ t('fleet.mocks.live.follow') }}</Label>
        </template>
      </template>
      <span v-else data-testid="mock-live-on" class="text-sm font-medium">{{ t('fleet.mocks.live.on') }}</span>
      <span v-if="props.part !== 'controls' && props.on && props.costUsd !== null && props.maxCostUsd !== null" data-testid="mock-live-cost" class="text-sm text-muted-foreground">
        {{ t('fleet.mocks.live.cost', { cost: usd(props.costUsd), max: usd(props.maxCostUsd) }) }}
      </span>
    </div>
    <p v-if="props.part !== 'status'" class="text-xs text-muted-foreground">{{ t('fleet.mocks.live.hint') }}</p>
    <template v-if="props.part !== 'controls'">
      <p v-if="props.on && typeof props.waitingVersion === 'number'" role="status" data-testid="mock-live-follow-waiting" class="text-sm text-muted-foreground">
        {{ t('fleet.mocks.live.followWaiting', { n: props.waitingVersion }) }}
      </p>
      <div v-if="props.on && props.status !== 'idle'" role="status" data-testid="mock-live-status" class="break-words text-sm text-muted-foreground">
        <template v-if="savedKey">
          <p>{{ props.refusal }}</p>
          <p>{{ t(savedKey) }}</p>
        </template>
        <p v-else>{{ t(statusKey) }}</p>
      </div>
    </template>
  </div>
  <p v-else-if="!props.available && props.turnedOff && props.part !== 'controls'" role="status" data-testid="mock-live-turned-off" class="text-sm text-muted-foreground">
    {{ t('fleet.mocks.live.turnedOff') }}
  </p>
</template>
