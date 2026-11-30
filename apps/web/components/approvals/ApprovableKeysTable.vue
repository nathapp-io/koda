<template>
  <!-- Collapsed by default: the full key list is long, and the policies above are what a project edits. -->
  <details class="group rounded-lg border border-border" data-testid="approvable-keys">
    <summary class="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-sm font-semibold [&::-webkit-details-marker]:hidden">
      <span>{{ t('approvals.policies.keys.title') }} <span class="font-normal text-muted-foreground">({{ keys.length }})</span></span>
      <span class="text-xs font-normal text-muted-foreground group-open:hidden">{{ t('approvals.policies.keys.show') }}</span>
      <span class="hidden text-xs font-normal text-muted-foreground group-open:inline">{{ t('approvals.policies.keys.hide') }}</span>
    </summary>
    <div class="space-y-3 border-t border-border p-4">
      <p class="text-xs text-muted-foreground">{{ t('approvals.policies.keys.hint') }}</p>
      <Input
        v-model="query"
        type="search"
        class="max-w-xs"
        :placeholder="t('approvals.policies.keys.searchPlaceholder')"
        :aria-label="t('approvals.policies.keys.searchPlaceholder')"
        data-testid="approvable-keys-search"
      />
      <EmptyState v-if="keys.length === 0" :message="t('approvals.policies.keys.empty')" />
      <p v-else-if="visibleKeys.length === 0" class="text-sm text-muted-foreground">{{ t('approvals.policies.keys.noMatch') }}</p>
      <Table v-else data-testid="approvable-keys-table">
        <TableHeader>
          <TableRow>
            <TableHead>{{ t('approvals.policies.keys.key') }}</TableHead>
            <TableHead>{{ t('approvals.policies.keys.scope') }}</TableHead>
            <TableHead>{{ t('approvals.policies.keys.risk') }}</TableHead>
            <TableHead>{{ t('approvals.policies.keys.floor') }}</TableHead>
            <TableHead>{{ t('approvals.policies.keys.default') }}</TableHead>
            <TableHead>{{ t('approvals.policies.keys.overrides') }}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow
            v-for="entry in visibleKeys"
            :key="entry.key"
            data-testid="approvable-key-row"
            :data-key="entry.key"
          >
            <TableCell><code>{{ entry.key }}</code></TableCell>
            <TableCell data-testid="key-scope">{{ t(`approvals.policies.scope.${entry.scope}`) }}</TableCell>
            <TableCell>
              <Badge variant="outline" :class="riskChipClass(entry.risk)" :data-risk="entry.risk" data-testid="key-risk">{{ t(`approvals.policies.risk.${entry.risk}`) }}</Badge>
            </TableCell>
            <TableCell data-testid="key-floor">{{ t(`approvals.policies.mode.${entry.floor}`) }}</TableCell>
            <TableCell data-testid="key-default">{{ t(`approvals.policies.mode.${entry.default}`) }}</TableCell>
            <TableCell data-testid="key-override-count">{{ overrideCount(entry.key, policies) }}</TableCell>
          </TableRow>
        </TableBody>
      </Table>
    </div>
  </details>
</template>

<script setup lang="ts">
/**
 * P3b US-008: the approvable keys, their floors and defaults, and how many policies already
 * override each one.
 *
 * The floor is the API's (`ApprovableKeyDto.floor`): the weakest mode a policy for that key may
 * choose. The default is what the engine does with no policy at all. `overrides` is the count of the
 * loaded policies whose pattern covers the key — which is why `useApprovalPolicies().list()` reads
 * every page: a count over the first page of 20 would understate it.
 */
import { computed, ref } from 'vue'
import { overrideCount } from '~/lib/approval-policies'
import type { ApprovalPolicy, ApprovableKey } from '~/lib/approval-policies'

const props = defineProps<{
  keys: ApprovableKey[]
  /** Every policy of the base, global ones included on a project page (US-009). */
  policies: ApprovalPolicy[]
}>()

const { t } = useI18n()

const query = ref('')
/** The keys whose name contains the search text, case-insensitively; every key when the search is empty. */
const visibleKeys = computed(() => {
  const needle = query.value.trim().toLowerCase()
  return needle === '' ? props.keys : props.keys.filter(entry => entry.key.toLowerCase().includes(needle))
})

// One token colour per level: a glance tells medium from critical. Colours come from the priority tokens.
const RISK_CHIP_CLASS: Record<ApprovableKey['risk'], string> = {
  low: 'border-priority-low text-priority-low',
  medium: 'border-priority-medium text-priority-medium',
  high: 'border-priority-high text-priority-high',
  critical: 'border-priority-critical bg-priority-critical text-destructive-foreground',
}
function riskChipClass(risk: ApprovableKey['risk']): string {
  return RISK_CHIP_CLASS[risk]
}
</script>
