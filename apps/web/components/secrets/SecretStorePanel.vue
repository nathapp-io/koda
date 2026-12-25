<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { extractErrorStatus } from '~/composables/useApi'
import { useSecretStores } from '~/composables/useSecrets'
import type { SecretLevel, SecretStoreStatus } from '~/lib/secrets'

/** Which secret store holds which level, and the state each store is in. Read only. */
type Store = SecretStoreStatus['stores'][number]
type StoreState = 'reachable' | 'locked' | 'unreachable'

const { t } = useI18n()
const { status, pending, load } = useSecretStores()

const refused = ref(false)
const failed = ref(false)

async function reload(): Promise<void> {
  refused.value = false
  failed.value = false
  try {
    await load()
  } catch (err: unknown) {
    if (extractErrorStatus(err) === 403) refused.value = true
    else failed.value = true
  }
}
onMounted(reload)

function stateOf(store: Store): StoreState {
  if (!store.reachable) return 'unreachable'
  return store.locked ? 'locked' : 'reachable'
}

const VARIANTS = { reachable: 'secondary', locked: 'outline', unreachable: 'destructive' } as const

const levels = computed(() => (status.value?.bindings ?? []).map((binding) => {
  const store = status.value?.stores.find((candidate) => candidate.id === binding.storeId)
  return { ...binding, state: store ? stateOf(store) : null }
}))

const others = computed(() => {
  const bound = new Set((status.value?.bindings ?? []).map((binding) => binding.storeId))
  return (status.value?.stores ?? [])
    .filter((store) => !bound.has(store.id))
    .map((store) => ({ id: store.id, state: stateOf(store) }))
})

const unbindable = (level: SecretLevel, storeId: string | null): boolean => level === 'HIGH' && storeId === null

const offBoundText = (n: number): string => t(n === 1 ? 'secrets.stores.offBoundOne' : 'secrets.stores.offBoundMany', { n })
</script>

<template>
  <section class="min-w-0 space-y-4 rounded-md border border-border p-6" data-testid="secret-stores-panel">
    <header class="flex flex-wrap items-center justify-between gap-3">
      <h2 class="text-lg font-semibold">{{ t('secrets.stores.title') }}</h2>
      <Button type="button" variant="outline" :disabled="pending" data-testid="secret-stores-reload" @click="reload">{{ t('secrets.stores.reload') }}</Button>
    </header>

    <p v-if="refused" class="text-sm text-muted-foreground" data-testid="secret-stores-no-access">{{ t('secrets.stores.noAccess') }}</p>
    <p v-else-if="failed" class="text-sm text-status-rejected" data-testid="secret-stores-failed">{{ t('secrets.stores.loadFailed') }}</p>
    <div v-else-if="!status" class="text-sm text-muted-foreground" data-testid="secret-stores-loading">{{ t('common.loading') }}</div>
    <template v-else>
      <Table :region-label="t('secrets.stores.title')">
        <TableHeader>
          <TableRow>
            <TableHead>{{ t('secrets.level') }}</TableHead>
            <TableHead>{{ t('secrets.stores.store') }}</TableHead>
            <TableHead>{{ t('secrets.state') }}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow v-for="row in levels" :key="row.level" :data-testid="`secret-level-${row.level}`">
            <TableCell>{{ t(`secrets.levels.${row.level}`) }}</TableCell>
            <TableCell>
              <div class="break-all" :class="row.storeId === null ? 'text-muted-foreground' : 'font-mono text-xs'">{{ row.storeId ?? t('secrets.stores.notBound') }}</div>
              <p v-if="unbindable(row.level, row.storeId)" class="text-xs text-muted-foreground">{{ t('secrets.stores.highNotBindable') }}</p>
              <p v-if="row.offBoundStore > 0" class="text-xs text-muted-foreground" :data-testid="`secret-level-off-bound-${row.level}`">{{ offBoundText(row.offBoundStore) }}</p>
            </TableCell>
            <TableCell>
              <Badge v-if="row.state" :variant="VARIANTS[row.state]" :data-testid="`secret-level-state-${row.level}`">{{ t(`secrets.stores.${row.state}`) }}</Badge>
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>
      <div v-if="others.length > 0" class="space-y-2" data-testid="secret-stores-other">
        <h3 class="text-sm font-medium">{{ t('secrets.stores.other') }}</h3>
        <ul class="space-y-1">
          <li v-for="store in others" :key="store.id" class="flex flex-wrap items-center gap-2" :data-testid="`secret-store-other-${store.id}`">
            <span class="break-all font-mono text-xs">{{ store.id }}</span>
            <Badge :variant="VARIANTS[store.state]">{{ t(`secrets.stores.${store.state}`) }}</Badge>
          </li>
        </ul>
      </div>
    </template>

    <p class="text-sm text-muted-foreground">{{ t('secrets.stores.bindingNote') }}</p>
  </section>
</template>
