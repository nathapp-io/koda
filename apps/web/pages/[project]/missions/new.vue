<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import MissionStartForm from '~/components/fleet/missions/MissionStartForm.vue'
import { useProjectRepos } from '~/composables/useProjectRepos'
import { useApi } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'
import { loadAllRepoPages } from '~/lib/repo-pages'
import type { ThreadDetailDto } from '~/lib/thread-types'

definePageMeta({ layout: 'default' })
const route = useRoute()
const slug = route.params.project as string
const threadId = typeof route.query.thread === 'string' ? route.query.thread : null
const repoId = typeof route.query.repo === 'string' ? route.query.repo : null
const { t } = useI18n()
const { $api } = useApi()
const { permissions, pending: permissionsPending } = useProjectPermissions(slug)
const canCreate = computed(() => permissions.value.has('fleet.mission.create'))
const projectRepos = useProjectRepos(() => slug)
const repos = computed(() => projectRepos.repos.value.filter(repo => repo.provider === 'github'))
const reposPending = ref(true)
const reposUnavailable = ref(false)
const threadPlan = ref<null | { threadId: string; version: number; title: string; feature: string; content: string; repoId: string; repoName: string }>(null)
const threadUnavailable = ref(false)
const threadPending = ref(threadId !== null)
let started = false
watch([permissionsPending, canCreate], async ([pending, allowed]) => {
  if (pending || started) return
  started = true
  if (!allowed) { reposPending.value = false; threadPending.value = false; return }
  // Every page of the project's repositories: a repository past the first page is still choosable, and a
  // thread whose worktree names one of them is not called unavailable.
  try { await loadAllRepoPages(projectRepos) }
  catch { reposUnavailable.value = true }
  finally { reposPending.value = false }
  if (!threadId || !repoId || reposUnavailable.value) { threadPending.value = false; return }
  try {
    const thread = await $api.get<ThreadDetailDto>(apiPath`/projects/${slug}/threads/${threadId}`)
    const worktree = (thread.worktrees ?? []).find(item => item.repoId === repoId)
    const repo = repos.value.find(item => item.id === repoId)
    if (!worktree || !repo) throw new Error('unavailable')
    const versionsPath = apiPath`/projects/${slug}/threads/${threadId}/worktrees/${repoId}/spec-versions`
    const versions = await $api.get<Array<{ version: number }>>(versionsPath)
    const latest = versions.find(row => row.version === worktree.latestSpecVersion) ?? versions[0]
    if (!latest) throw new Error('unavailable')
    const version = await $api.get<{ version: number; content: string }>(`${versionsPath}/${latest.version}`)
    threadPlan.value = { threadId, version: version.version, title: thread.title, feature: worktree.feature, content: version.content, repoId, repoName: repo.name }
  }
  catch { threadUnavailable.value = true }
  finally { threadPending.value = false }
}, { immediate: true })
</script>

<template>
  <div class="max-w-3xl space-y-5">
    <PageHeader :title="t('fleet.missions.start.title')" />
    <LoadingState v-if="permissionsPending || reposPending || threadPending" />
    <p v-else-if="!canCreate" data-testid="mission-start-not-allowed" class="text-sm text-muted-foreground">{{ t('fleet.missions.start.notAllowed') }}</p>
    <p v-else-if="reposUnavailable" data-testid="mission-start-repos-unavailable" class="text-sm text-muted-foreground">{{ t('fleet.missions.start.reposUnavailable') }}</p>
    <p v-else-if="threadUnavailable" data-testid="mission-start-thread-unavailable" class="text-sm text-muted-foreground">{{ t('fleet.missions.start.threadUnavailable') }}</p>
    <template v-else-if="threadPlan">
      <NuxtLink class="underline" :to="`/${slug}/threads/${threadPlan.threadId}`">{{ threadPlan.title }}</NuxtLink>
      <p>{{ threadPlan.repoName }} · {{ t('fleet.missions.start.version', { version: threadPlan.version }) }}</p>
      <details><summary>{{ t('fleet.missions.start.spec') }}</summary><pre class="whitespace-pre-wrap">{{ threadPlan.content }}</pre></details>
      <p>{{ t('fleet.missions.start.versionNote') }}</p><p>{{ t('fleet.missions.start.noThreadCode') }}</p>
      <MissionStartForm :slug="slug" :repos="repos" :thread-plan="threadPlan" />
    </template>
    <MissionStartForm v-else :slug="slug" :repos="repos" />
  </div>
</template>
