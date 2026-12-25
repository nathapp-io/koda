<script setup lang="ts">
import type { FlowRetryView } from '~/composables/useFlowRetry'
import { inboxHref } from '~/lib/approval-requests'
import type { FlowRetryBlock } from '~/lib/fleet-flows'

/** The retry of a stopped flow's failed step: the button, the approval it waits for, or why there is none. */
const props = defineProps<{ slug: string; jobId: string | null; blocked: FlowRetryBlock | null; retry: FlowRetryView }>()
const emit = defineEmits<{ retry: [] }>()
const { t } = useI18n()
</script>

<template>
  <template v-if="props.retry.allowed">
    <span v-if="props.retry.held" role="status">
      {{ t('fleet.flows.retry.pending') }}
      <NuxtLink class="underline" data-testid="flow-retry-approval" :to="inboxHref(props.slug, props.retry.requestId ?? undefined)">{{ t('fleet.flows.detail.openApprovals') }}</NuxtLink>
    </span>
    <button v-else-if="props.jobId" type="button" data-testid="flow-retry" :disabled="props.retry.busy" @click="emit('retry')">{{ t('fleet.flows.retry.button') }}</button>
    <span v-else-if="props.blocked" data-testid="flow-retry-blocked" class="text-muted-foreground">{{ t(`fleet.flows.retry.blocked.${props.blocked}`) }}</span>
  </template>
</template>
