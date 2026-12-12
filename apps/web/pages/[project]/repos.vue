<script setup lang="ts">
import { Plus } from 'lucide-vue-next'
import { useProjectRepos } from '~/composables/useProjectRepos'
import { useRepoImports } from '~/composables/useRepoImports'
import { pendingApproval } from '~/lib/approval-requests'
import type { FleetRepo, RepoImport } from '~/lib/fleet-types'

definePageMeta({ layout: 'default' })

const { t } = useI18n()
const route = useRoute()
const slug = computed(() => String(route.params.project))
const { permissions: projectPermissions } = useProjectPermissionsFor(() => slug.value)
const { permissions: globalPermissions } = useGlobalPermissions()
const canRead = computed(() => projectPermissions.value.has('fleet.repo.read'))
const canReadImports = computed(() => projectPermissions.value.has('vcs.connection.read'))
const canCreate = computed(() => globalPermissions.value.has('fleet.repo.create'))
const { repos, hasMore, loadFailed, pending, loadingMore, load, loadMore, append } = useProjectRepos(() => slug.value)
const repoImports = useRepoImports(() => slug.value)
const importsFailed = ref(false)
const toast = useAppToast()
let importsGeneration = 0
const importFor = (repoId: string) => repoImports.imports.value[repoId]
/**
 * B2 follow-through: `lastSyncedAt` is the polling cursor (the newest issue update a poll saw), not a
 * completion stamp, so it is not the time a sync ran. The row shows the newest sync log's time when there
 * is one, and the cursor — or "never" — otherwise.
 */
const lastSyncLabel = (record: RepoImport | undefined): string => {
  const ran = record?.lastSync?.completedAt ?? record?.lastSync?.startedAt
  return ran ?? record?.lastSyncedAt ?? t('vcs.repoImport.never')
}
const importControlAllowed = (repoId: string) => {
  const record = importFor(repoId)
  return canReadImports.value && !importsFailed.value && projectPermissions.value.has(record ? 'vcs.connection.update' : 'vcs.connection.create')
}

async function changeImport(repo: FleetRepo, enabled: boolean): Promise<void> {
  const record = importFor(repo.id)
  const permissionKey = record ? 'vcs.connection.update' : 'vcs.connection.create'
  try {
    const result = record
      ? await repoImports.update(repo.id, { syncMode: enabled ? 'polling' : 'off' })
      : await repoImports.create(repo.id, { syncMode: 'polling' })
    if (pendingApproval(result, permissionKey)) toast.error(t('vcs.repoImport.pending'))
  } catch {
    toast.error(t('vcs.repoImport.failed'))
  }
}

const addOpen = ref(false)
const loadMoreFailed = ref(false)
const importDialogOpen = ref(false)
const selectedRepo = ref<FleetRepo | null>(null)
const selectedImport = computed(() => selectedRepo.value ? importFor(selectedRepo.value.id) ?? null : null)
const canEditImport = (repoId: string) => {
  const record = importFor(repoId)
  return canReadImports.value && !importsFailed.value && projectPermissions.value.has(record ? 'vcs.connection.update' : 'vcs.connection.create')
}
const canSyncImport = computed(() => canReadImports.value && projectPermissions.value.has('vcs.sync.all'))
function openImportSettings(repo: FleetRepo): void {
  selectedRepo.value = repo
  importDialogOpen.value = true
}
async function saveImportSettings(body: { pollingIntervalMs: number; allowedAuthors: string[] }): Promise<void> {
  if (!selectedRepo.value) return
  const repo = selectedRepo.value
  const permissionKey = importFor(repo.id) ? 'vcs.connection.update' : 'vcs.connection.create'
  try {
    const result = importFor(repo.id)
      ? await repoImports.update(repo.id, body)
      : await repoImports.create(repo.id, body)
    if (pendingApproval(result, permissionKey)) toast.error(t('vcs.repoImport.pending'))
    else importDialogOpen.value = false
  } catch {
    toast.error(t('vcs.repoImport.failed'))
  }
}
async function syncImport(repo: FleetRepo): Promise<void> {
  try {
    const result = await repoImports.sync(repo.id)
    if (pendingApproval(result, 'vcs.sync.all')) toast.error(t('vcs.repoImport.pending'))
    else await repoImports.load()
  } catch {
    toast.error(t('vcs.repoImport.failed'))
  }
}

watch([slug, canRead], ([, allowed]) => {
  if (allowed && repos.value.length === 0 && !pending.value && !loadFailed.value) void load().catch(() => undefined)
}, { immediate: true })

watch([slug, canReadImports], ([, allowed]) => {
  const request = ++importsGeneration
  importsFailed.value = false
  if (allowed) {
    void repoImports.load()
      .then(() => { if (request === importsGeneration) importsFailed.value = false })
      .catch(() => { if (request === importsGeneration) importsFailed.value = true })
  }
}, { immediate: true })

/** A later page that fails to load leaves the listed rows alone; the button stays for another try. */
async function loadMoreRepos(): Promise<void> {
  loadMoreFailed.value = false
  try {
    await loadMore()
  } catch {
    loadMoreFailed.value = true
  }
}

function repositoryHref(repo: FleetRepo): string {
  return `/${slug.value}/fleet/repos/${encodeURIComponent(repo.id)}/config`
}
function dispatchHref(repo: FleetRepo): string {
  return `/${slug.value}/fleet/dispatch?repoId=${encodeURIComponent(repo.id)}`
}
</script>

<template>
  <div class="space-y-6">
    <PageHeader :title="t('fleet.repos.project.title')">
      <template #actions>
        <Button v-if="canCreate" @click="addOpen = true"><Plus class="mr-2 h-4 w-4" />{{ t('fleet.repos.project.add') }}</Button>
        <p v-else class="text-sm text-muted-foreground">{{ t('fleet.repos.project.askAdmin') }}</p>
      </template>
    </PageHeader>

    <p v-if="!canRead" class="text-sm text-muted-foreground">{{ t('fleet.repos.project.noPermission') }}</p>
    <LoadingState v-else-if="pending && repos.length === 0" />
    <ErrorState v-else-if="loadFailed" @retry="load" />
    <EmptyState v-else-if="repos.length === 0" :message="t('fleet.repos.project.empty')">
      <template #action>
        <Button v-if="canCreate" class="mt-4" @click="addOpen = true">{{ t('fleet.repos.project.add') }}</Button>
      </template>
    </EmptyState>
    <Table v-else>
      <TableHeader><TableRow>
        <TableHead>{{ t('fleet.repos.project.repository') }}</TableHead>
        <TableHead>{{ t('fleet.repos.project.defaultBranch') }}</TableHead>
        <TableHead>{{ t('fleet.repos.project.autoReview') }}</TableHead>
        <TableHead v-if="canReadImports">{{ t('vcs.repoImport.column') }}</TableHead>
        <TableHead />
      </TableRow></TableHeader>
      <TableBody>
        <TableRow v-for="repo in repos" :key="repo.id" :data-testid="`project-repo-${repo.id}`">
          <TableCell>
            <NuxtLink :to="repositoryHref(repo)" class="text-link hover:underline">{{ repo.owner }}/{{ repo.name }}</NuxtLink>
            <span v-if="repo.provider === 'gitlab'" class="ml-2 text-sm text-muted-foreground">{{ repo.host }}</span>
          </TableCell>
          <TableCell>{{ repo.defaultBranch }}</TableCell>
          <TableCell>{{ t(repo.autoReview ? 'fleet.repos.project.on' : 'fleet.repos.project.off') }}</TableCell>
          <TableCell v-if="canReadImports">
            <div class="space-y-2">
              <!--
                B6: a failed imports read keeps every switch on screen, disabled — the reader still sees
                which repositories exist and that their import is unavailable, instead of the column's
                controls vanishing. Only what needs the loaded settings (last sync, Settings, Sync now)
                is withheld.
              -->
              <span v-if="importsFailed" role="alert" class="text-xs text-status-rejected">{{ t('vcs.repoImport.loadFailed') }}</span>
              <Switch
                :data-testid="`repo-import-${repo.id}`"
                :aria-label="t('vcs.repoImport.switchLabel', { repo: `${repo.owner}/${repo.name}` })"
                :checked="importFor(repo.id)?.syncMode === 'polling'"
                :disabled="!importControlAllowed(repo.id) || importsFailed"
                @update:checked="changeImport(repo, $event)"
              />
              <template v-if="!importsFailed">
                <p class="text-xs text-muted-foreground">{{ lastSyncLabel(importFor(repo.id)) }}</p>
                <!-- B7: error text on the page background is `status-rejected`, not `destructive` (a fill token). -->
                <p v-if="importFor(repo.id)?.lastSync?.errorMessage" class="text-xs text-status-rejected">
                  {{ importFor(repo.id)?.lastSync?.errorMessage }}
                </p>
                <div class="flex gap-2">
                  <Button v-if="canEditImport(repo.id)" type="button" variant="outline" @click="openImportSettings(repo)">{{ t('vcs.repoImport.settings') }}</Button>
                  <Button v-if="importFor(repo.id) && canSyncImport" type="button" variant="outline" @click="syncImport(repo)">{{ t('vcs.repoImport.syncNow') }}</Button>
                </div>
              </template>
            </div>
          </TableCell>
          <TableCell><NuxtLink :to="dispatchHref(repo)" class="text-link hover:underline">{{ t('fleet.repos.project.dispatch') }}</NuxtLink></TableCell>
        </TableRow>
      </TableBody>
    </Table>
    <p v-if="hasMore" class="text-sm text-muted-foreground">{{ t('fleet.repos.project.more') }}</p>
    <p v-if="loadMoreFailed" role="alert" data-testid="project-repos-load-more-failed" class="text-sm text-muted-foreground">
      {{ t('fleet.repos.project.loadMoreFailed') }}
    </p>
    <Button v-if="hasMore" variant="outline" data-testid="project-repos-load-more" :disabled="loadingMore" @click="loadMoreRepos">
      {{ loadingMore ? t('common.loading') : t('fleet.repos.project.loadMore') }}
    </Button>

    <FleetAddRepoDialog v-if="canCreate" v-model:open="addOpen" :projects="[]" :project-slug="slug" @created="append" />
    <FleetRepoImportDialog
      v-model:open="importDialogOpen"
      :record="selectedImport"
      :repo-label="selectedRepo ? `${selectedRepo.owner}/${selectedRepo.name}` : ''"
      @submit="saveImportSettings"
    />
  </div>
</template>
