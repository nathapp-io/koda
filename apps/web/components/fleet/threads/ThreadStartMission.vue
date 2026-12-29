<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useProjectRepos } from '~/composables/useProjectRepos'
import { useFleetMissions } from '~/composables/useFleetMissions'
import { missionStateKey } from '~/lib/fleet-missions'
import { loadAllRepoPages } from '~/lib/repo-pages'
import type { ThreadDetailDto } from '~/lib/thread-types'

const props = defineProps<{ slug: string; thread: ThreadDetailDto }>()
const { t } = useI18n()
const { permissions } = useProjectPermissions(props.slug)
const reposState = useProjectRepos(() => props.slug)
const reposLoaded = ref(false)
const reposFailed = ref(false)
const missions = useFleetMissions(props.slug)
const records = ref<Array<{ id: string; name: string; state: string }>>([])
const missionsFailed = ref(false)
/** The page of the thread's missions the list currently ends at, and whether the API holds another. */
const missionsPage = ref(1)
const hasMoreMissions = ref(false)
const loadingMore = ref(false)
const worktreeCount = computed(() => props.thread.worktrees?.length ?? 0)
const canCreate = computed(() => permissions.value.has('fleet.mission.create'))
const canRead = computed(() => permissions.value.has('fleet.mission.read'))
const visibleThread = computed(() => ['REPO', 'PROJECT'].includes(props.thread.kind) && props.thread.archivedAt === null)
const mounted = ref(false)
let reposRequested = false
const githubWorktrees = computed(() => {
  if (!reposLoaded.value || reposFailed.value) return []
  const byId = new Map(reposState.repos.value.map(repo => [repo.id, repo]))
  return (props.thread.worktrees ?? []).flatMap((worktree) => {
    const repo = byId.get(worktree.repoId)
    return repo?.provider === 'github' ? [{ worktree, repo }] : []
  })
})
async function loadRepos(): Promise<void> {
  // Every page of repositories: a worktree whose repository is not on the first page must still be joined.
  try { await loadAllRepoPages(reposState); reposFailed.value = false }
  catch { reposFailed.value = true }
  finally { reposLoaded.value = true }
}
async function loadMissions(first = true): Promise<void> {
  if (!canRead.value) { records.value = []; hasMoreMissions.value = false; return }
  const page = first ? 1 : missionsPage.value + 1
  if (!first) loadingMore.value = true
  try {
    const answer = await missions.list(page, props.thread.id)
    records.value = first ? answer.records : [...records.value, ...answer.records]
    missionsPage.value = answer.current ?? page
    hasMoreMissions.value = answer.hasNext === true
    missionsFailed.value = false
  }
  catch {
    if (first) { records.value = []; hasMoreMissions.value = false }
    missionsFailed.value = true
  }
  finally { loadingMore.value = false }
}
watch(canRead, () => { void loadMissions() })
// The keys fail closed until the permission read answers, so both the create permission and the thread's
// eligibility are watched: a grant that arrives after mount still reads the repositories.
watch([mounted, visibleThread, canCreate], ([isMounted, visible, allowed]) => {
  if (!isMounted || !visible || !allowed || reposRequested) return
  reposRequested = true
  void loadRepos()
}, { immediate: true })
onMounted(() => {
  mounted.value = true
  if (canRead.value) void loadMissions()
})
const missionPath = (id: string) => `/${props.slug}/missions/${id}`
</script>

<template>
  <section v-if="visibleThread" class="space-y-2" data-testid="thread-start-mission">
    <div v-if="canCreate && reposLoaded && !reposFailed" class="flex flex-wrap gap-2">
      <template v-for="({ worktree, repo }) in githubWorktrees" :key="worktree.repoId">
        <NuxtLink v-if="worktree.latestSpecVersion != null" class="rounded-md border border-border px-3 py-2 text-sm underline" :to="`/${slug}/missions/new?thread=${thread.id}&repo=${worktree.repoId}`">
          {{ t('fleet.missions.start.button') }}<span v-if="worktreeCount > 1"> — {{ repo.name }}</span>
        </NuxtLink>
        <Button v-else disabled>{{ t('fleet.missions.start.button') }}<span v-if="worktreeCount > 1"> — {{ repo.name }}</span></Button>
      </template>
      <p v-if="githubWorktrees.some(({ worktree }) => worktree.latestSpecVersion == null)" class="text-sm text-muted-foreground">{{ t('fleet.missions.start.noSpec') }}</p>
    </div>
    <p v-if="canRead && missionsFailed" role="status" class="text-sm text-muted-foreground">{{ t('fleet.missions.start.missionsUnavailable') }}</p>
    <section v-if="canRead && (records.length || hasMoreMissions)" class="space-y-2">
      <h2 class="text-sm font-medium">{{ t('fleet.missions.start.fromThread') }}</h2>
      <ul><li v-for="mission in records" :key="mission.id"><NuxtLink class="underline" :to="missionPath(mission.id)">{{ mission.name }} · {{ missionStateKey(mission.state) ? t(missionStateKey(mission.state)!) : mission.state }}</NuxtLink></li></ul>
      <button
        v-if="hasMoreMissions"
        type="button"
        data-testid="thread-missions-more"
        class="rounded-md border border-border bg-card px-3 py-1.5 text-sm hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
        :disabled="loadingMore"
        @click="loadMissions(false)"
      >{{ t('fleet.missions.start.loadMore') }}</button>
    </section>
  </section>
</template>
