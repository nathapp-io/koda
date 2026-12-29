<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useProjectRepos } from '~/composables/useProjectRepos'
import { useFleetMissions } from '~/composables/useFleetMissions'
import { missionStateKey } from '~/lib/fleet-missions'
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
const worktreeCount = computed(() => props.thread.worktrees?.length ?? 0)
const canCreate = computed(() => permissions.value.has('fleet.mission.create'))
const canRead = computed(() => permissions.value.has('fleet.mission.read'))
const visibleThread = computed(() => ['REPO', 'PROJECT'].includes(props.thread.kind) && props.thread.archivedAt === null)
const githubWorktrees = computed(() => {
  if (!reposLoaded.value || reposFailed.value) return []
  const byId = new Map(reposState.repos.value.map(repo => [repo.id, repo]))
  return (props.thread.worktrees ?? []).flatMap((worktree) => {
    const repo = byId.get(worktree.repoId)
    return repo?.provider === 'github' ? [{ worktree, repo }] : []
  })
})
async function loadRepos(): Promise<void> {
  try { await reposState.load(); reposFailed.value = false }
  catch { reposFailed.value = true }
  finally { reposLoaded.value = true }
}
async function loadMissions(): Promise<void> {
  if (!canRead.value) { records.value = []; return }
  try {
    records.value = (await missions.list(1, props.thread.id)).records
    missionsFailed.value = false
  }
  catch {
    records.value = []
    missionsFailed.value = true
  }
}
watch(canRead, () => { void loadMissions() })
onMounted(() => { if (visibleThread.value && canCreate.value) void loadRepos(); if (canRead.value) void loadMissions() })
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
    <section v-if="canRead && records.length" class="space-y-2">
      <h2 class="text-sm font-medium">{{ t('fleet.missions.start.fromThread') }}</h2>
      <ul><li v-for="mission in records" :key="mission.id"><NuxtLink class="underline" :to="missionPath(mission.id)">{{ mission.name }} · {{ missionStateKey(mission.state) ? t(missionStateKey(mission.state)!) : mission.state }}</NuxtLink></li></ul>
    </section>
  </section>
</template>
