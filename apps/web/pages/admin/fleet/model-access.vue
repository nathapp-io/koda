<script setup lang="ts">
import { onMounted } from 'vue'
import { useFleetCredentialBoard } from '~/composables/useFleetCredentialBoard'
import { hasBoardContent, vaultInUse } from '~/lib/fleet-credential-board'
import { modelAccessTab } from '~/lib/model-access-tabs'
import type { ModelAccessTab } from '~/lib/model-access-tabs'

definePageMeta({ layout: 'default' })

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const { data, pending, forbidden, failed, load } = useFleetCredentialBoard()
const activeTab = computed(() => modelAccessTab(route.query?.tab))
const hasContent = computed(() => (data.value ? hasBoardContent(data.value) : false))

function onTabChange(value: string | number): void {
  const tab = modelAccessTab(value) as ModelAccessTab
  void router.replace({ query: { ...(route.query ?? {}), tab: tab === 'access' ? undefined : tab } })
}

onMounted(() => { void load() })
</script>

<template>
  <div class="space-y-6">
    <PageHeader :title="t('fleet.modelAccess.title')" :subtitle="t('fleet.modelAccess.subtitle')">
      <template #actions>
        <Button variant="outline" :disabled="pending || forbidden" data-testid="fleet-credentials-refresh" @click="load()">
          {{ t('fleet.credentials.refresh') }}
        </Button>
      </template>
    </PageHeader>

    <p v-if="forbidden" class="text-sm text-muted-foreground" data-testid="fleet-credentials-forbidden">{{ t('fleet.common.adminOnly') }}</p>
    <template v-else>
      <ErrorState v-if="failed && !data" @retry="load()" />
      <LoadingState v-else-if="!data" />
      <Tabs v-else :model-value="activeTab" @update:model-value="onTabChange">
        <TabsList>
          <TabsTrigger value="access" data-testid="fleet-credentials-tab-grid">{{ t('fleet.modelAccess.tabs.access') }}</TabsTrigger>
          <TabsTrigger value="keys" data-testid="model-access-tab-keys">{{ t('fleet.modelAccess.tabs.keys') }}</TabsTrigger>
          <TabsTrigger value="profiles" data-testid="fleet-credentials-tab-profiles">{{ t('fleet.credentials.tabs.profiles') }}</TabsTrigger>
        </TabsList>
        <TabsContent value="access" class="overflow-x-auto">
          <ErrorState v-if="failed" @retry="load()" />
          <LoadingState v-else-if="pending" />
          <EmptyState v-else-if="!hasContent" :message="t('fleet.credentials.empty')" />
          <FleetCredentialsCredentialGrid v-else :board="data" />
        </TabsContent>
        <TabsContent value="keys" class="space-y-4">
          <p v-if="activeTab === 'keys' && data && !vaultInUse(data)" class="rounded-md border border-border bg-muted px-3 py-2 text-sm" role="status" data-testid="model-access-vault-off">
            {{ t('fleet.modelAccess.vaultOff') }}
          </p>
          <FleetCredentialsStoredKeys v-if="activeTab === 'keys'" />
        </TabsContent>
        <TabsContent value="profiles" class="overflow-x-auto">
          <!-- US-005 / finding 17-01: a failed read and an answered-but-empty inventory are not the
               same state — only a successful answer with nothing to show names what to do next. -->
          <ErrorState v-if="failed" @retry="load()" />
          <FleetCredentialsProfileInventory v-else-if="hasContent" :board="data" />
          <EmptyState v-else :message="t('fleet.modelAccess.profilesEmpty')" />
        </TabsContent>
      </Tabs>
    </template>
  </div>
</template>
