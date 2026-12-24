<script setup lang="ts">
import { computed } from 'vue'
import { inboxHref } from '~/lib/approval-requests'

/** What the last send did, and the approval any unsent comment is waiting on. */
const props = defineProps<{
  /** The project whose approvals inbox holds the request; null for the global inbox. */
  slug: string | null
  notice: string | null
  /** Some unsent comment is covered by a held send. */
  waiting: boolean
  /** Every unsent comment is. */
  allPending: boolean
  /** The request of a send made on this page, when known. */
  heldRequestId: string | null
  /** The person may send on this thread, so it makes sense to say to send again. */
  canSend: boolean
}>()

const { t } = useI18n()
const heldHref = computed(() => props.heldRequestId === null ? null : inboxHref(props.slug, props.heldRequestId))
</script>

<template>
  <div v-if="props.waiting || props.notice" role="status" data-testid="mock-send-notice" class="text-sm text-muted-foreground">
    <template v-if="props.waiting">
      <p>
        {{ t('fleet.mocks.send.held') }}
        <NuxtLink v-if="heldHref" :to="heldHref" data-testid="mock-send-pending-link" class="text-link underline">
          {{ t('approvals.inbox.title') }}
        </NuxtLink>
      </p>
      <p v-if="props.allPending && props.canSend">{{ t('fleet.mocks.send.againHint') }}</p>
    </template>
    <p v-if="props.notice">{{ props.notice }}</p>
  </div>
</template>
