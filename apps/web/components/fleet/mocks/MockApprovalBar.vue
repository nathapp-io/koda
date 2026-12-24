<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useMockApproval } from '~/composables/useMockApproval'
import { inboxHref } from '~/lib/approval-requests'
import type { MockApi } from '~/lib/mock-api'
import type { MockDto } from '~/lib/mock-types'

/** Which version of the mock is approved, and the approve and withdraw actions. Names are interpolated only. */
const props = defineProps<{
  api: MockApi
  mock: MockDto
  /** The version on screen; null until known. */
  version: number | null
  canApprove: boolean
  openCount: number
  /** The mock may have changed: the page reads it again. Awaited, so no second change starts from a stale mock. */
  reload: () => unknown
  /** On a phone the withdrawal is offered in the options sheet instead. */
  phone?: boolean
}>()

const { t } = useI18n()
const { confirm } = useConfirm()
const { busy, heldRequestId, error, approve, withdraw } = useMockApproval(props.api, props.mock.id, () => props.reload())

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

const heldHref = computed(() => heldRequestId.value === null ? null : inboxHref(props.api.inboxSlug, heldRequestId.value))
// A decided request shows as a change of the approval: there is nothing left to wait for.
watch(approved, () => { heldRequestId.value = null })
// A refusal is about the version and the approval it was made against.
watch(
  [() => props.version, () => props.mock.id, () => props.mock.status, approved],
  () => { error.value = null },
)

const asking = ref(false)
/** From the click until the mock has been read again, and while a request made here is held. */
const locked = computed(() => asking.value || busy.value || heldRequestId.value !== null)
/** An approval was changed from this page: the repository has it only after the thread is published. */
const changedHere = ref(false)
const publishHint = computed(() =>
  props.api.features.publishHint && changedHere.value && props.mock.status !== 'ARCHIVED' && !props.mock.threadArchived)
const threadHref = computed(() => props.api.threadLink)
const visible = computed(() => publishHint.value ||
  approvedLabel.value !== null || approvable.value !== null || heldRequestId.value !== null || error.value !== null)

type FocusableRef = { $el?: { focus?: () => void } } | null
const approveButton = ref<FocusableRef>(null)
const withdrawButton = ref<FocusableRef>(null)
const stateText = ref<{ focus?: () => void } | null>(null)

/** Asks first. A change that ran hands focus to the button that took the clicked one's place. */
const ask = async (options: Parameters<typeof confirm>[0], change: () => Promise<boolean>): Promise<void> => {
  asking.value = true
  let changed = false
  try {
    if (await confirm(options)) changed = await change()
  } finally {
    asking.value = false
  }
  if (!changed) return
  changedHere.value = true
  await focusAction()
}

const focusAction = async (): Promise<void> => {
  await nextTick()
  const next = withdrawButton.value ?? approveButton.value
  // On a phone nothing takes the place of Approve here.
  if (next) next.$el?.focus?.()
  else stateText.value?.focus?.()
}

/** A rejected or expired request changes nothing on the mock, so the person lets the notice go. */
const dismissHeld = async (): Promise<void> => {
  heldRequestId.value = null
  await focusAction()
}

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
  await ask({
    title: t('fleet.mocks.approval.approveTitle', { n: next }),
    body: confirmBody(current === null
      ? t('fleet.mocks.approval.becomes', { n: next })
      : t('fleet.mocks.approval.replaces', { n: next, current })),
    confirmLabel: label,
  }, () => approve(next))
}

const onWithdraw = async (): Promise<void> => {
  const current = approved.value
  if (current === null) return
  await ask({
    title: t('fleet.mocks.approval.withdrawTitle', { n: current }),
    body: confirmBody(t('fleet.mocks.approval.withdrawBody')),
    confirmLabel: t('fleet.mocks.approval.withdraw'),
    destructive: true,
  }, () => withdraw(current))
}

/** For the options sheet. */
const withdrawable = computed(() => canWithdraw.value && !locked.value)
defineExpose({ withdrawable, withdraw: onWithdraw })
</script>

<template>
  <!-- Always mounted: a live region added together with its text is not announced. -->
  <div :class="visible ? 'flex flex-wrap items-center gap-2 text-sm' : 'sr-only'" data-testid="mock-approval">
    <div role="status" data-testid="mock-approval-status" :class="approvedLabel ? 'min-w-0' : 'sr-only'">
      <p v-if="approvedLabel" ref="stateText" tabindex="-1" class="break-words font-medium" data-testid="mock-approval-state">{{ approvedLabel }}</p>
    </div>
    <Button v-if="approvable !== null" ref="approveButton" type="button" size="sm" data-testid="mock-approve" :disabled="locked" @click="onApprove">
      {{ t('fleet.mocks.approval.approve', { n: approvable }) }}
    </Button>
    <Button v-if="canWithdraw && !props.phone" ref="withdrawButton" type="button" variant="outline" size="sm" data-testid="mock-withdraw" :disabled="locked" @click="onWithdraw">
      {{ t('fleet.mocks.approval.withdraw') }}
    </Button>
    <!-- Always mounted, like the approval status above, so that the hint is announced. -->
    <div role="status" data-testid="mock-publish-status" :class="publishHint ? 'w-full text-muted-foreground' : 'sr-only'">
      <p v-if="publishHint" data-testid="mock-publish-hint">
        {{ t('fleet.mocks.approval.publishHint') }}
        <NuxtLink :to="threadHref" data-testid="mock-publish-hint-link" class="text-link underline">
          {{ t('fleet.mocks.approval.publishHintLink') }}
        </NuxtLink>
      </p>
    </div>
    <p v-if="heldHref" role="status" class="w-full text-muted-foreground" data-testid="mock-approval-held">
      {{ t('fleet.mocks.approval.held') }}
      <NuxtLink :to="heldHref" data-testid="mock-approval-pending-link" class="text-link underline">
        {{ t('approvals.inbox.title') }}
      </NuxtLink>
      <Button type="button" variant="ghost" size="sm" class="ml-2" data-testid="mock-approval-held-dismiss" @click="dismissHeld">
        {{ t('fleet.mocks.approval.dismissHeld') }}
      </Button>
    </p>
    <p v-if="error" role="alert" class="w-full text-status-rejected" data-testid="mock-approval-error">{{ error }}</p>
  </div>
</template>
