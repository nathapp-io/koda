<script setup lang="ts">
import { computed } from 'vue'
import { inboxHref } from '~/lib/approval-requests'

/** What the last send did, or the approval it is waiting on. */
const props = defineProps<{ slug: string; notice: string | null; heldRequestId: string | null }>()

const { t } = useI18n()
const heldHref = computed(() => props.heldRequestId === null ? null : inboxHref(props.slug, props.heldRequestId))
</script>

<template>
  <p v-if="props.heldRequestId || props.notice" role="status" data-testid="mock-send-notice" class="text-sm text-muted-foreground">
    <template v-if="props.heldRequestId">
      {{ t('fleet.mocks.send.held') }}
      <NuxtLink v-if="heldHref" :to="heldHref" data-testid="mock-send-pending-link" class="text-link underline">
        {{ t('approvals.inbox.title') }}
      </NuxtLink>
    </template>
    <template v-else>{{ props.notice }}</template>
  </p>
</template>
