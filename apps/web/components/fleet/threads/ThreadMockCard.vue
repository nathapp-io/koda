<script setup lang="ts">
import { computed, useId } from 'vue'
import type { MockDto, MockVersionDto } from '~/lib/mock-types'

/** The card under a transcript message for one stored mock version. Title and note are agent text: interpolation only. */
const props = defineProps<{
  /** The viewer page of this version. */
  to: string
  /** Whether a mock can be approved where this one lives. */
  approval: boolean
  mock: MockDto
  version: MockVersionDto
}>()
const { t } = useI18n()
// The link's label replaces its content for a screen reader, so the rest is given as its description.
const noteId = useId()
const expiredId = useId()
const countId = useId()
const approvedId = useId()
const approvedVersion = computed(() => props.approval ? props.mock.approvedVersion : null)
const openCount = computed(() => props.mock.openComments > 0
  ? t(props.mock.openComments === 1 ? 'fleet.mocks.openCountOne' : 'fleet.mocks.openCountMany', { n: props.mock.openComments })
  : null)
const describedBy = computed(() =>
  [
    approvedVersion.value !== null ? approvedId : null,
    props.version.note ? noteId : null,
    props.version.expired ? expiredId : null,
    openCount.value ? countId : null,
  ]
    .filter(Boolean).join(' ') || undefined)
</script>

<template>
  <NuxtLink
    :to="props.to"
    class="flex w-full min-w-0 items-center gap-3 rounded-lg border border-border bg-card px-3 py-2.5 hover:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    :aria-label="t('fleet.mocks.card', { title: props.mock.title, version: props.version.version })"
    :aria-describedby="describedBy"
    data-testid="thread-mock-card"
  >
    <span class="h-11 w-16 shrink-0 rounded-md border border-border bg-[repeating-linear-gradient(180deg,hsl(var(--muted))_0_8px,hsl(var(--card))_8px_11px)]" aria-hidden="true" />
    <span class="min-w-0 flex-1 break-words">
      <span class="font-semibold">{{ props.mock.title }}</span>
      <span class="ml-2 rounded bg-muted px-1.5 py-0.5 text-xs">v{{ props.version.version }}</span>
      <span v-if="approvedVersion !== null" :id="approvedId" class="ml-2 rounded border border-border px-1.5 py-0.5 text-xs" data-testid="mock-approved-chip">{{ t('fleet.mocks.approval.chip', { n: approvedVersion }) }}</span>
      <span v-if="props.version.expired" :id="expiredId" class="ml-2 text-xs text-muted-foreground">{{ t('fleet.mocks.expiredShort') }}</span>
      <span v-if="props.version.note" :id="noteId" class="block text-xs text-muted-foreground">{{ props.version.note }}</span>
      <span v-if="openCount" :id="countId" class="block text-xs text-muted-foreground">{{ openCount }}</span>
    </span>
  </NuxtLink>
</template>
