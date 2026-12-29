<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import MissionStartForm from '~/components/fleet/missions/MissionStartForm.vue'
import { useProjectRepos } from '~/composables/useProjectRepos'

definePageMeta({ layout: 'default' })

const route = useRoute()
const slug = route.params.project as string
const { t } = useI18n()
// missions-from-web US-006: the page follows the key the mission-create route requires.
const { permissions, pending: permissionsPending } = useProjectPermissions(slug)
const canCreate = computed(() => permissions.value.has('fleet.mission.create'))
const projectRepos = useProjectRepos(() => slug)
/** US-006 out of scope: missions run on GitHub repositories only, so GitLab ones are not offered. */
const repos = computed(() => projectRepos.repos.value.filter(repo => repo.provider === 'github'))
const reposPending = ref(true)
const reposUnavailable = ref(false)

/**
 * The repository list is read as soon as the viewer is known to hold the create key: the read needs
 * `fleet.repo.read`, which a viewer who may not start a mission is not asked for. A pending or
 * failed permissions read holds the page on its loading state (fail closed, as `useProjectPermissions`).
 */
let reposStarted = false
watch([permissionsPending, canCreate], ([pending, allowed]) => {
  if (pending) return
  if (!allowed) {
    reposPending.value = false
    return
  }
  if (reposStarted) return
  reposStarted = true
  void loadRepos()
}, { immediate: true })

async function loadRepos(): Promise<void> {
  reposPending.value = true
  try {
    await projectRepos.load()
    reposUnavailable.value = false
  }
  catch {
    // The page says the repositories could not be read and offers nothing else; the API's own text
    // adds nothing to a viewer who cannot read them.
    reposUnavailable.value = true
  }
  finally {
    reposPending.value = false
  }
}
</script>

<template>
  <div class="max-w-3xl space-y-5">
    <PageHeader :title="t('fleet.missions.start.title')" />
    <LoadingState v-if="permissionsPending || reposPending" />
    <p v-else-if="!canCreate" data-testid="mission-start-not-allowed" class="text-sm text-muted-foreground">
      {{ t('fleet.missions.start.notAllowed') }}
    </p>
    <p v-else-if="reposUnavailable" data-testid="mission-start-repos-unavailable" class="text-sm text-muted-foreground">
      {{ t('fleet.missions.start.reposUnavailable') }}
    </p>
    <MissionStartForm v-else :slug="slug" :repos="repos" />
  </div>
</template>
