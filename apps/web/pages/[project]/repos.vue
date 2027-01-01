<script setup lang="ts">
import { ChevronDown, GitBranch, Plus } from 'lucide-vue-next'
import { useFleetRepos } from '~/composables/useFleetRepos'
import { useProjectRepos } from '~/composables/useProjectRepos'
import { useRepoImports } from '~/composables/useRepoImports'
import { pendingApproval } from '~/lib/approval-requests'
import type { FleetRepo, FleetReviewSettings, RepoImport } from '~/lib/fleet-types'

definePageMeta({ layout: 'default' })

const { t } = useI18n()
const route = useRoute()
const slug = computed(() => String(route.params.project))
const { permissions: projectPermissions } = useProjectPermissionsFor(() => slug.value)
const { permissions: globalPermissions } = useGlobalPermissions()
const canRead = computed(() => projectPermissions.value.has('fleet.repo.read'))
const canReadImports = computed(() => projectPermissions.value.has('vcs.connection.read'))
const canCreate = computed(() => globalPermissions.value.has('fleet.repo.create'))
const { repos, hasMore, loadFailed, pending, loadingMore, load, loadMore, append: storeRepo } = useProjectRepos(() => slug.value)
const canConfigure = computed(() => projectPermissions.value.has('fleet.repo.config.read'))
const canDispatch = computed(() => projectPermissions.value.has('fleet.job.dispatch'))
const canCheck = computed(() => globalPermissions.value.has('fleet.repo.check'))
const canReview = computed(() => globalPermissions.value.has('fleet.repo.review.configure'))
const canFix = computed(() => globalPermissions.value.has('fleet.repo.fix.unprotected'))
const canMissionMerge = computed(() => globalPermissions.value.has('fleet.repo.mission.merge'))
const canCiRerun = computed(() => projectPermissions.value.has('fleet.repo.ci.rerun'))
const canReleaseWatch = computed(() => projectPermissions.value.has('fleet.repo.release.watch'))
const { checks, check, getReviewSettings } = useFleetRepos()
const query = ref('')
const filtered = computed(() => {
  const term = query.value.trim().toLowerCase()
  return repos.value.filter(repo => [`${repo.owner}/${repo.name}`, repo.host, repo.defaultBranch]
    .some(field => field?.toLowerCase().includes(term)))
})
const expanded = ref<string | null>(null)
const defaults = ref<FleetReviewSettings | null>(null)
const defaultsFailed = ref(false)
const loadingDefaults = ref(false)

function connected(repo: FleetRepo): boolean {
  return Boolean(repo.provider === 'github' ? repo.githubInstallationId : repo.gitlab)
}

async function toggleAutomation(id: string) {
  expanded.value = expanded.value === id ? null : id
  if (!expanded.value || !canReview.value || !globalPermissions.value.has('fleet.repo.read')
    || defaults.value || loadingDefaults.value) return
  loadingDefaults.value = true
  defaultsFailed.value = false
  try {
    defaults.value = await getReviewSettings()
  } catch {
    defaultsFailed.value = true
  } finally {
    loadingDefaults.value = false
  }
}

function append(repo: FleetRepo) {
  query.value = ''
  storeRepo(repo)
}

// The panel may unmount during a save. Keep the completion callback on the page.
function updateRepo(updated: FleetRepo) {
  if (repos.value.some(repo => repo.id === updated.id)) storeRepo(updated)
}

const importsLoading = ref(false)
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
  const timestamp = ran ?? record?.lastSyncedAt
  return timestamp ? `${t('fleet.repos.project.lastSync')} · ${timestamp}` : t('vcs.repoImport.never')
}
const importControlAllowed = (repoId: string) => {
  const record = importFor(repoId)
  return canReadImports.value && !importsLoading.value && !importsFailed.value && projectPermissions.value.has(record ? 'vcs.connection.update' : 'vcs.connection.create')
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

watch(slug, () => {
  query.value = ''
  checks.value = {}
  expanded.value = null
  loadMoreFailed.value = false
  importDialogOpen.value = false
  selectedRepo.value = null
  addOpen.value = false
})

async function loadImports() {
  const request = ++importsGeneration
  importsFailed.value = false
  importsLoading.value = canRead.value && canReadImports.value
  if (!importsLoading.value) return
  try {
    await repoImports.load()
  } catch {
    if (request === importsGeneration) importsFailed.value = true
  } finally {
    if (request === importsGeneration) importsLoading.value = false
  }
}
watch([slug, canRead, canReadImports], loadImports, { immediate: true })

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
    <section v-else class="space-y-3" :aria-label="t('fleet.repos.project.title')">
      <div class="flex items-center gap-2">
        <input v-model="query" type="search" class="h-10 w-full min-w-0 max-w-md rounded-md border border-input bg-background px-3 text-sm"
          :aria-label="t('fleet.repos.project.search')" :placeholder="t('fleet.repos.project.search')" />
        <Button v-if="query" variant="ghost" size="sm" @click="query = ''">{{ t('fleet.repos.project.clear') }}</Button>
      </div>
      <p v-if="!filtered.length" role="status" class="text-sm text-muted-foreground">{{ t('fleet.repos.project.noMatches') }}</p>
      <div v-if="canReadImports && importsFailed" role="alert" class="flex flex-wrap items-center gap-2 text-sm text-status-rejected">
        {{ t('vcs.repoImport.loadFailed') }}
        <Button variant="outline" size="sm" @click="loadImports">{{ t('fleet.repos.project.retry') }}</Button>
      </div>
      <article v-for="repo in filtered" :key="repo.id" :data-testid="`project-repo-${repo.id}`"
        class="space-y-4 rounded-lg border bg-card p-4 text-sm [overflow-wrap:anywhere]" :aria-label="`${repo.owner}/${repo.name}`">
        <header class="flex flex-wrap items-center justify-between gap-3">
          <div class="min-w-0 space-y-1">
            <h2 class="font-semibold"><span class="sr-only">{{ t('fleet.repos.project.repository') }}</span> {{ repo.owner }}/{{ repo.name }}</h2>
            <p class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {{ t(`fleet.repos.provider.${repo.provider}`) }}
              <span v-if="repo.provider === 'gitlab'">{{ repo.host }}</span>
              <GitBranch class="size-3.5" aria-hidden="true" />
              <span><span class="sr-only">{{ t('fleet.repos.project.defaultBranch') }}</span> {{ repo.defaultBranch }}</span>
            </p>
          </div>
          <div class="flex flex-wrap gap-2">
            <NuxtLink v-if="canConfigure" :to="repositoryHref(repo)" class="rounded-md border px-3 py-2 hover:bg-muted">{{ t('fleet.repos.project.configure') }}</NuxtLink>
            <NuxtLink v-if="canDispatch" :to="dispatchHref(repo)" class="rounded-md bg-primary px-3 py-2 text-primary-foreground hover:bg-primary/90">{{ t('fleet.repos.project.dispatch') }}</NuxtLink>
          </div>
        </header>
        <div class="grid gap-4 border-t pt-3 md:grid-cols-2">
          <div class="space-y-3">
            <div v-if="canCheck" class="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="outline" :disabled="checks[repo.id]?.status === 'checking' || checks[repo.id]?.status === 'pending'" @click="check(repo.id)">
                {{ t('fleet.repos.project.check') }}
              </Button>
              <span role="status"><FleetRepoReachabilityBadge :state="checks[repo.id]" /></span>
            </div>
            <p>{{ t('fleet.repos.project.autoReview') }} · {{ t(repo.autoReview ? 'fleet.repos.project.on' : 'fleet.repos.project.off') }}</p>
          </div>
          <div v-if="canReadImports" class="space-y-2">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-medium">{{ t('vcs.repoImport.column') }}</span>
              <Switch
                :data-testid="`repo-import-${repo.id}`"
                :aria-label="t('vcs.repoImport.switchLabel', { repo: `${repo.owner}/${repo.name}` })"
                :checked="importFor(repo.id)?.syncMode === 'polling'"
                :disabled="!importControlAllowed(repo.id)"
                @update:checked="changeImport(repo, $event)"
              />
            </div>
            <template v-if="!importsFailed && !importsLoading">
              <p class="text-xs text-muted-foreground">{{ lastSyncLabel(importFor(repo.id)) }}</p>
              <!-- B7: error text on the page background is `status-rejected`, not `destructive` (a fill token). -->
              <p v-if="importFor(repo.id)?.lastSync?.errorMessage" class="text-xs text-status-rejected">
                {{ importFor(repo.id)?.lastSync?.errorMessage }}
              </p>
              <div class="flex flex-wrap gap-2">
                <Button v-if="importControlAllowed(repo.id)" type="button" variant="outline" @click="openImportSettings(repo)">{{ t('vcs.repoImport.settings') }}</Button>
                <Button v-if="importFor(repo.id) && canSyncImport" type="button" variant="outline" @click="syncImport(repo)">{{ t('vcs.repoImport.syncNow') }}</Button>
              </div>
            </template>
          </div>
        </div>
        <template v-if="canReview || canFix || canMissionMerge || canCiRerun || canReleaseWatch">
          <button v-if="connected(repo)" type="button" class="flex min-h-9 items-center gap-1 font-medium text-link hover:underline"
            :aria-expanded="expanded === repo.id" @click="toggleAutomation(repo.id)">
            {{ t('fleet.repos.project.automation') }}
            <ChevronDown class="size-4" :class="{ 'rotate-180': expanded === repo.id }" aria-hidden="true" />
          </button>
          <p v-else class="text-xs text-muted-foreground">{{ t('fleet.repos.project.connect') }}</p>
        </template>
        <div v-if="expanded === repo.id && connected(repo) && (canReview || canFix || canMissionMerge || canCiRerun || canReleaseWatch)" class="grid gap-4 border-t pt-4 md:grid-cols-2">
          <template v-if="canReview">
            <p v-if="loadingDefaults" role="status">{{ t('common.loading') }}</p>
            <FleetRepoAutoReview v-else project-view :repo="repo" :review-settings="defaults" :commit="updateRepo" />
            <p v-if="defaultsFailed" role="alert">{{ t('fleet.repos.project.defaultsFailed') }}</p>
            <FleetRepoFixChecks :repo="repo" :commit="updateRepo" />
            <FleetRepoCommentCommands :repo="repo" :commit="updateRepo" />
          </template>
          <FleetRepoFixUnprotected v-if="canFix" :repo="repo" :commit="updateRepo" />
          <FleetRepoMissionMerge v-if="canMissionMerge && repo.provider === 'github' && repo.githubInstallationId" :repo="repo" :commit="updateRepo" />
          <FleetRepoCiRerun v-if="canCiRerun && repo.provider === 'github' && repo.githubInstallationId" :allowed="canCiRerun" :repo="repo" :commit="updateRepo" />
          <FleetRepoReleaseWatch v-if="canReleaseWatch && repo.provider === 'github' && repo.githubInstallationId" :allowed="canReleaseWatch" :repo="repo" :commit="updateRepo" />
        </div>
      </article>
    </section>
    <p v-if="hasMore" class="text-sm text-muted-foreground">{{ t('fleet.repos.project.more') }}</p>
    <p v-if="loadMoreFailed" role="alert" data-testid="project-repos-load-more-failed" class="text-sm text-muted-foreground">
      {{ t('fleet.repos.project.loadMoreFailed') }}
    </p>
    <Button v-if="hasMore" variant="outline" data-testid="project-repos-load-more" :disabled="loadingMore" @click="loadMoreRepos">
      {{ loadingMore ? t('common.loading') : t('fleet.repos.project.loadMore') }}
    </Button>

    <FleetAddRepoDialog v-if="canCreate" :key="slug" v-model:open="addOpen" :projects="[]" :project-slug="slug" @created="append" />
    <FleetRepoImportDialog
      v-model:open="importDialogOpen"
      :record="selectedImport"
      :repo-label="selectedRepo ? `${selectedRepo.owner}/${selectedRepo.name}` : ''"
      @submit="saveImportSettings"
    />
  </div>
</template>
