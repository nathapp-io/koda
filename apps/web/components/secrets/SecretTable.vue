<script setup lang="ts">
import { deliversToJobs, offeredDeliveries, scopeOf } from '~/lib/secrets'
import type { SecretRow } from '~/lib/secrets'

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
  move: [row: SecretRow, repoId: string | null]
  remove: [row: SecretRow]
}>()

const { t } = useI18n()

/** The select item for "no repo": radix forbids an empty item value. */
const PROJECT_CHOICE = 'project'

const repoLabel = (id: string | null): string => props.repos.find((repo) => repo.id === id)?.label ?? id ?? ''

function scopeText(row: SecretRow): string {
  const scope = scopeOf(row)
  if (scope === 'repo') return repoLabel(row.repoId)
  return scope === 'global' ? t('secrets.scopes.global') : t('secrets.scopes.project')
}

/** The row's own repo when the choices do not include it, so the select can still show its current value. */
const unlistedRepos = (row: SecretRow): string[] =>
  row.repoId !== null && !props.repos.some((repo) => repo.id === row.repoId) ? [row.repoId] : []

function move(row: SecretRow, choice: string): void {
  const repoId = choice === PROJECT_CHOICE ? null : choice
  if (repoId !== row.repoId) emit('move', row, repoId)
}
</script>

<template>
  <Table :region-label="t('secrets.tableLabel')" data-testid="secrets-table">
    <TableHeader>
      <TableRow>
        <TableHead>{{ t('secrets.name') }}</TableHead>
        <TableHead>{{ t('secrets.level') }}</TableHead>
        <TableHead>{{ t('secrets.delivery') }}</TableHead>
        <TableHead>{{ t('secrets.scope') }}</TableHead>
        <TableHead>{{ t('secrets.version') }}</TableHead>
        <TableHead>{{ t('secrets.changed') }}</TableHead>
        <TableHead>{{ t('secrets.state') }}</TableHead>
        <TableHead />
      </TableRow>
    </TableHeader>
    <TableBody>
      <TableRow v-for="row in rows" :key="row.id" :data-testid="`secret-row-${row.id}`">
        <TableCell class="font-mono text-xs"><div class="min-w-[10rem] break-all">{{ row.name }}</div></TableCell>
        <TableCell><Badge variant="outline">{{ t(`secrets.levels.${row.level}`) }}</Badge></TableCell>
        <TableCell>{{ deliversToJobs(row) ? t('secrets.jobVariable') : '—' }}</TableCell>
        <TableCell>{{ scopeText(row) }}</TableCell>
        <TableCell>{{ row.version }}</TableCell>
        <TableCell class="whitespace-nowrap"><FleetAge :iso="row.updatedAt" :now="now" mode="ago" /></TableCell>
        <TableCell>
          <Badge :variant="row.disabled ? 'outline' : 'secondary'">{{ row.disabled ? t('secrets.disabled') : t('secrets.enabled') }}</Badge>
        </TableCell>
        <TableCell>
          <div class="flex flex-wrap items-center justify-end gap-2">
            <template v-if="canUpdate">
              <Button size="sm" variant="outline" :data-testid="`secret-rotate-${row.id}`" @click="emit('rotate', row)">{{ t('secrets.actions.rotate') }}</Button>
              <Button size="sm" variant="outline" :data-testid="`secret-toggle-${row.id}`" @click="emit('toggle', row)">{{ row.disabled ? t('secrets.actions.enable') : t('secrets.actions.disable') }}</Button>
              <Button v-if="offeredDeliveries(row.level).includes('JOB_VARIABLE')" size="sm" variant="outline" :data-testid="`secret-delivery-${row.id}`" @click="emit('delivery', row)">
                {{ deliversToJobs(row) ? t('secrets.actions.deliverOff') : t('secrets.actions.deliverOn') }}
              </Button>
              <Select v-if="movable" :model-value="row.repoId ?? PROJECT_CHOICE" :data-testid="`secret-move-${row.id}`" @update:model-value="(choice: string) => move(row, choice)">
                <SelectTrigger class="h-9 w-44" :aria-label="t('secrets.actions.move')"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem :value="PROJECT_CHOICE">{{ t('secrets.scopes.project') }}</SelectItem>
                  <SelectItem v-for="repo in repos" :key="repo.id" :value="repo.id">{{ repo.label }}</SelectItem>
                  <SelectItem v-for="id in unlistedRepos(row)" :key="id" :value="id">{{ id }}</SelectItem>
                </SelectContent>
              </Select>
            </template>
            <Button v-if="canDelete" size="sm" variant="destructive" :data-testid="`secret-delete-${row.id}`" @click="emit('remove', row)">{{ t('secrets.actions.delete') }}</Button>
          </div>
        </TableCell>
      </TableRow>
    </TableBody>
  </Table>
</template>
