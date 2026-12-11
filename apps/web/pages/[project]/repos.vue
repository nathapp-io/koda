<script setup lang="ts">
import { Plus } from 'lucide-vue-next'
import { useProjectRepos } from '~/composables/useProjectRepos'
import type { FleetRepo } from '~/lib/fleet-types'

definePageMeta({ layout: 'default' })

const { t } = useI18n()
const route = useRoute()
const slug = computed(() => String(route.params.project))
const { permissions: projectPermissions } = useProjectPermissionsFor(() => slug.value)
const { permissions: globalPermissions } = useGlobalPermissions()
const canRead = computed(() => projectPermissions.value.has('fleet.repo.read'))
const canCreate = computed(() => globalPermissions.value.has('fleet.repo.create'))
const { repos, hasMore, loadFailed, pending, loadingMore, load, loadMore, append } = useProjectRepos(() => slug.value)
const addOpen = ref(false)
const loadMoreFailed = ref(false)

watch([slug, canRead], ([, allowed]) => {
  if (allowed && repos.value.length === 0 && !pending.value && !loadFailed.value) void load().catch(() => undefined)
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
  </div>
</template>
