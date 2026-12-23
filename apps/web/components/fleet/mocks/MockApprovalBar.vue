<script setup lang="ts">
import { computed, watch } from 'vue'
import { useMockApproval } from '~/composables/useMockApproval'
import { inboxHref } from '~/lib/approval-requests'
import type { MockDto } from '~/lib/mock-types'

/** Which version of the mock is approved, and the approve and withdraw actions. Names are interpolated only. */
const props = defineProps<{
  slug: string
  mock: MockDto
  /** The version on screen; null until known. */
  version: number | null
  canApprove: boolean
  openCount: number
}>()

/** The mock may have changed: the page reads it again. */
const emit = defineEmits<{ changed: [] }>()

const { t } = useI18n()
const { confirm } = useConfirm()
const { busy, heldRequestId, error, approve, withdraw } = useMockApproval(props.slug, props.mock.id, () => emit('changed'))

const approved = computed(() => props.mock.approvedVersion)
const approvedLabel = computed(() => {
  if (approved.value === null) return null
  const by = props.mock.approvedBy
  return by
    ? t('fleet.mocks.approval.approvedBy', { n: approved.value, name: by.name })
    : t('fleet.mocks.approval.approved', { n: approved.value })
})

const actionable = computed(() => props.canApprove && props.mock.status !== 'ARCHIVED')
const canWithdraw = computed(() => actionable.value && approved.value !== null && props.version === approved.value)
const approvable = computed(() => {
  if (!actionable.value || props.version === approved.value) return null
  const shown = props.mock.versions.find(entry => entry.version === props.version)
  return shown && !shown.expired ? shown.version : null
})

const heldHref = computed(() => heldRequestId.value === null ? null : inboxHref(props.slug, heldRequestId.value))
// A decided request shows as a change of the approval: there is nothing left to wait for.
watch(approved, () => { heldRequestId.value = null })

/** The open comments, when there are any, ahead of what the change does. */
const confirmBody = (effect: string): string => {
  const n = props.openCount
  if (n === 0) return effect
  return `${t(n === 1 ? 'fleet.mocks.approval.stillOpenOne' : 'fleet.mocks.approval.stillOpenMany', { n })} ${effect}`
}

const onApprove = async (): Promise<void> => {
  const next = approvable.value
  if (next === null) return
  const current = approved.value
  const label = t('fleet.mocks.approval.approve', { n: next })
  const confirmed = await confirm({
    title: t('fleet.mocks.approval.approveTitle', { n: next }),
    body: confirmBody(current === null
      ? t('fleet.mocks.approval.becomes', { n: next })
      : t('fleet.mocks.approval.replaces', { n: next, current })),
    confirmLabel: label,
  })
  if (confirmed) await approve(next)
}

const onWithdraw = async (): Promise<void> => {
  const current = approved.value
  if (current === null) return
  const confirmed = await confirm({
    title: t('fleet.mocks.approval.withdrawTitle', { n: current }),
    body: confirmBody(t('fleet.mocks.approval.withdrawBody')),
    confirmLabel: t('fleet.mocks.approval.withdraw'),
    destructive: true,
  })
  if (confirmed) await withdraw()
}
</script>

<template>
  <div
    v-if="approvedLabel || approvable !== null || heldRequestId !== null || error"
    class="flex flex-wrap items-center gap-2 text-sm"
    data-testid="mock-approval"
  >
    <p v-if="approvedLabel" class="min-w-0 break-words font-medium" data-testid="mock-approval-state">{{ approvedLabel }}</p>
    <Button v-if="approvable !== null" type="button" size="sm" data-testid="mock-approve" :disabled="busy" @click="onApprove">
      {{ t('fleet.mocks.approval.approve', { n: approvable }) }}
    </Button>
    <Button v-if="canWithdraw" type="button" variant="outline" size="sm" data-testid="mock-withdraw" :disabled="busy" @click="onWithdraw">
      {{ t('fleet.mocks.approval.withdraw') }}
    </Button>
    <p v-if="heldHref" role="status" class="w-full text-muted-foreground" data-testid="mock-approval-held">
      {{ t('fleet.mocks.approval.held') }}
      <NuxtLink :to="heldHref" data-testid="mock-approval-pending-link" class="text-link underline">
        {{ t('approvals.inbox.title') }}
      </NuxtLink>
    </p>
    <p v-if="error" role="alert" class="w-full text-status-rejected" data-testid="mock-approval-error">{{ error }}</p>
  </div>
</template>
