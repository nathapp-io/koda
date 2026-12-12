<script setup lang="ts">
import type { ChipTone } from '~/lib/fleet-capabilities'
import { cellLabelKey, cellSource, cellTone, kodaKeyFor } from '~/lib/fleet-credential-board'
import type { BoardCell, CellSource, CredentialBoard, KodaKey } from '~/lib/fleet-credential-board'

/**
 * Fleet S3 §6: providers x runners; a runner with unreadable capabilities has no cells. C10 US-007
 * added the koda column (the GLOBAL key koda holds for that provider) and the per-runner "vault off"
 * marker, which is a runner capability, not a credential state.
 */
const props = defineProps<{ board: CredentialBoard }>()
const { t } = useI18n()

function variantOf(tone: ChipTone): 'secondary' | 'outline' | 'destructive' {
  if (tone === 'bad') return 'destructive'
  return tone === 'warn' ? 'outline' : 'secondary'
}

function cellText(cell: BoardCell, stale: boolean): string {
  const state = t(cellLabelKey(cell.state))
  const kind = t(`fleet.runners.chip.kind.${cell.kind}`)
  const until = cell.expires ? ` ${t('fleet.credentials.grid.expires', { date: cell.expires.slice(0, 10) })}` : ''
  if (cell.state === 'missing') return state
  const text = `${state} · ${kind}${until}`
  return stale ? `${t('fleet.credentials.grid.asReported')}: ${text}` : text
}

/** R3-37: a warning chip is outlined in the review token, so an expiring key does not read as OK. */
function toneClass(tone: ChipTone): string {
  return tone === 'warn' ? 'border-status-review text-status-review' : ''
}

/**
 * R3-37: an expiring or expired cell is an OAuth login stored on the runner (the API's credential board). Only that
 * runner can renew it, so the cell names the runner instead of linking to koda's API-key vault.
 */
function needsRenewal(state: string | undefined): boolean {
  return state === 'expiring' || state === 'expired'
}

function kodaKey(providerId: string): KodaKey | undefined {
  return kodaKeyFor(props.board, providerId)
}

function sourceFor(providerId: string, runner: CredentialBoard['runners'][number]): CellSource {
  const cell = props.board.providers.find((row) => row.providerId === providerId)?.cells[runner.id]
  return cellSource(cell, runner, kodaKey(providerId))
}

function sourceLabel(source: CellSource): string {
  return source === 'runner' ? t('fleet.credentials.source.runner') : t('fleet.credentials.source.koda')
}
</script>

<template>
  <Table data-testid="fleet-credentials-grid">
    <TableHeader>
      <TableRow>
        <TableHead>{{ t('fleet.credentials.grid.provider') }}</TableHead>
        <TableHead data-testid="fleet-credentials-koda-head">{{ t('fleet.credentials.grid.koda') }}</TableHead>
        <TableHead
          v-for="runner in board.runners"
          :key="runner.id"
          data-testid="fleet-credentials-runner-head"
          :data-runner="runner.id"
          :data-dimmed="!runner.online || !runner.enabled ? 'true' : 'false'"
          :class="!runner.online || !runner.enabled ? 'opacity-60' : ''"
        >
          <div class="font-medium">{{ runner.name }}</div>
          <div v-if="!runner.online" class="text-xs text-muted-foreground">
            <template v-if="runner.lastSeenAt"><span>{{ t('fleet.credentials.grid.lastReported') }} </span><FleetAge :iso="runner.lastSeenAt" :now="new Date(board.generatedAt)" mode="ago" /></template>
            <span v-else>{{ t('fleet.credentials.grid.neverReported') }}</span>
          </div>
          <div v-if="!runner.readable" class="text-xs text-muted-foreground">{{ t('fleet.credentials.grid.unreadable') }}</div>
          <div v-if="!runner.providerVault" class="text-xs text-muted-foreground" data-testid="fleet-credentials-vault-off">{{ t('fleet.credentials.grid.vaultOff') }}</div>
        </TableHead>
      </TableRow>
    </TableHeader>
    <TableBody>
      <TableRow
        v-for="row in board.providers"
        :key="row.providerId"
        data-testid="fleet-credentials-row"
        :data-provider="row.providerId"
      >
        <TableCell class="font-medium">{{ row.providerId }}</TableCell>
        <TableCell data-testid="fleet-credentials-koda" :data-provider="row.providerId">
          <template v-if="kodaKey(row.providerId)">
            <span class="font-medium">{{ kodaKey(row.providerId)?.name }}</span>
            <span class="text-xs text-muted-foreground"> · {{ kodaKey(row.providerId)?.last4 }}</span>
          </template>
          <span v-else class="text-muted-foreground">-</span>
        </TableCell>
        <TableCell
          v-for="runner in board.runners"
          :key="runner.id"
          data-testid="fleet-credentials-cell"
          :data-provider="row.providerId"
          :data-runner="runner.id"
          :data-state="row.cells[runner.id]?.state ?? 'none'"
          :data-source="sourceFor(row.providerId, runner)"
          :data-stale="!runner.online ? 'true' : undefined"
        >
          <template v-if="row.cells[runner.id] || sourceFor(row.providerId, runner) === 'koda'">
            <Badge
              :variant="sourceFor(row.providerId, runner) === 'koda' ? 'secondary' : !runner.online && row.cells[runner.id]?.state !== 'missing' ? 'secondary' : variantOf(cellTone(row.cells[runner.id]!.state))"
              :class="sourceFor(row.providerId, runner) === 'koda' ? '' : !runner.online && row.cells[runner.id]?.state !== 'missing' ? '' : toneClass(cellTone(row.cells[runner.id]!.state))"
            >{{ sourceFor(row.providerId, runner) === 'koda' ? t('fleet.credentials.state.ok') : cellText(row.cells[runner.id]!, !runner.online) }}</Badge>
            <p
              v-if="runner.readable && sourceFor(row.providerId, runner) !== 'none'"
              class="mt-1 text-xs text-muted-foreground"
              data-testid="fleet-credentials-source"
            >{{ sourceLabel(sourceFor(row.providerId, runner)) }}</p>
            <p
              v-if="sourceFor(row.providerId, runner) === 'runner' && runner.online && needsRenewal(row.cells[runner.id]?.state)"
              class="mt-1 text-xs text-muted-foreground"
              data-testid="fleet-credentials-renew-hint"
            >{{ t('fleet.credentials.grid.renew', { runner: runner.name }) }}</p>
          </template>
          <span v-else class="text-muted-foreground">-</span>
        </TableCell>
      </TableRow>
    </TableBody>
  </Table>
</template>
