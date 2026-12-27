<script setup lang="ts">
import { computed } from 'vue'
import SecretRowMenu from '~/components/secrets/SecretRowMenu.vue'
import { countParts } from '~/lib/ci-targets'
import { DELIVERY_KEYS, delivers, scopeOf } from '~/lib/secrets'
import type { OfferedDelivery, SecretRow } from '~/lib/secrets'

/** The secrets of one page, with the row actions the person's keys allow. It reports clicks and writes nothing. */
const props = defineProps<{
  rows: readonly SecretRow[]
  repos: ReadonlyArray<{ id: string; label: string }>
  /** A project's secrets may move between the project and its repos. */
  movable: boolean
  canUpdate: boolean
  canDelete: boolean
  now: Date
}>()
const emit = defineEmits<{
  rotate: [row: SecretRow]
  toggle: [row: SecretRow]
  delivery: [row: SecretRow]
  hosts: [row: SecretRow]
  unmask: [row: SecretRow]
  move: [row: SecretRow, repoId: string | null]
  remove: [row: SecretRow]
  targets: [row: SecretRow]
  sync: [row: SecretRow]
}>()

const { t } = useI18n()

/** The warning of the add form, repeated wherever a Low secret is on show. */
const hasLow = computed(() => props.rows.some((row) => row.level === 'LOW'))

const repoLabel = (id: string | null): string => props.repos.find((repo) => repo.id === id)?.label ?? id ?? ''

function deliveryText(row: SecretRow): string {
  const labels = (Object.keys(DELIVERY_KEYS) as OfferedDelivery[])
    .filter((delivery) => delivers(row, delivery))
    .map((delivery) => t(DELIVERY_KEYS[delivery].label))
  return labels.join(t('secrets.ci.countSeparator')) || '—'
}

const maskHosts = (row: SecretRow): readonly string[] => delivers(row, 'MASKED_VARIABLE') ? row.maskHosts ?? [] : []

const ciText = (row: SecretRow): string => countParts(row.ciTargets)
  .map(([state, count]) => t(`secrets.ci.count.${state}`, { count }))
  .join(t('secrets.ci.countSeparator')) || '—'

function scopeText(row: SecretRow): string {
  const scope = scopeOf(row)
  if (scope === 'repo') return repoLabel(row.repoId)
  return scope === 'global' ? t('secrets.scopes.global') : t('secrets.scopes.project')
}
</script>

<template>
  <div class="min-w-0 space-y-2">
    <Table :region-label="t('secrets.tableLabel')" scroll-test-id="secrets-table-scroll" data-testid="secrets-table">
      <TableHeader>
        <TableRow>
          <TableHead>{{ t('secrets.name') }}</TableHead>
          <TableHead>{{ t('secrets.level') }}</TableHead>
          <TableHead>{{ t('secrets.delivery') }}</TableHead>
          <TableHead>{{ t('secrets.ci.column') }}</TableHead>
          <TableHead>{{ t('secrets.scope') }}</TableHead>
          <TableHead>{{ t('secrets.version') }}</TableHead>
          <TableHead>{{ t('secrets.changed') }}</TableHead>
          <TableHead>{{ t('secrets.state') }}</TableHead>
          <TableHead><span class="sr-only" data-testid="secrets-actions-header">{{ t('secrets.actionsColumn') }}</span></TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableRow v-for="row in rows" :key="row.id" :data-testid="`secret-row-${row.id}`">
          <TableCell class="font-mono text-xs"><div class="min-w-[10rem] break-all">{{ row.name }}</div></TableCell>
          <TableCell><Badge variant="outline">{{ t(`secrets.levels.${row.level}`) }}</Badge></TableCell>
          <TableCell>
            <div class="min-w-[7rem] max-w-[14rem]">
              {{ deliveryText(row) }}
              <ul v-if="maskHosts(row).length > 0" class="text-xs text-muted-foreground" :data-testid="`secret-mask-hosts-${row.id}`">
                <li v-for="host in maskHosts(row)" :key="host" class="break-all font-mono">{{ host }}</li>
              </ul>
            </div>
          </TableCell>
          <TableCell class="whitespace-nowrap"><span :data-testid="`secret-ci-${row.id}`">{{ ciText(row) }}</span></TableCell>
          <TableCell>{{ scopeText(row) }}</TableCell>
          <TableCell>{{ row.version }}</TableCell>
          <TableCell class="whitespace-nowrap"><FleetAge :iso="row.updatedAt" :now="now" mode="ago" /></TableCell>
          <TableCell>
            <Badge :variant="row.disabled ? 'outline' : 'secondary'">{{ row.disabled ? t('secrets.disabled') : t('secrets.enabled') }}</Badge>
          </TableCell>
          <TableCell>
            <div class="flex justify-end">
              <SecretRowMenu
                :row="row"
                :repos="repos"
                :movable="movable"
                :can-update="canUpdate"
                :can-delete="canDelete"
                @rotate="(chosen: SecretRow) => emit('rotate', chosen)"
                @toggle="(chosen: SecretRow) => emit('toggle', chosen)"
                @delivery="(chosen: SecretRow) => emit('delivery', chosen)"
                @hosts="(chosen: SecretRow) => emit('hosts', chosen)"
                @unmask="(chosen: SecretRow) => emit('unmask', chosen)"
                @move="(chosen: SecretRow, repoId: string | null) => emit('move', chosen, repoId)"
                @remove="(chosen: SecretRow) => emit('remove', chosen)"
                @targets="(chosen: SecretRow) => emit('targets', chosen)"
                @sync="(chosen: SecretRow) => emit('sync', chosen)"
              />
            </div>
          </TableCell>
        </TableRow>
      </TableBody>
    </Table>
    <p v-if="hasLow" class="text-xs text-muted-foreground" data-testid="secrets-low-warning">{{ t('secrets.lowHint') }}</p>
  </div>
</template>
