<template>
  <div class="space-y-8">
    <PageHeader :title="t('nav.dashboard')" :subtitle="t('home.subtitle')">
      <template #actions>
        <Button v-if="canCreateProject" @click="goToProjectWizard">
          {{ t('projects.newProject') }}
        </Button>
      </template>
    </PageHeader>

    <LoadingState v-if="pending && !home" />
    <ErrorState v-else-if="error && !home" @retry="refresh()" />
    <template v-else>
      <EmptyState
        v-if="!home || home.projects.length === 0"
        :message="t(canCreateProject ? 'projects.noProjectsHint' : 'projects.noProjectsReadOnlyHint')"
        :icon="FolderPlus"
      >
        <template #action>
          <Button v-if="canCreateProject" class="mt-4" @click="goToProjectWizard">{{ t('projects.newProject') }}</Button>
        </template>
      </EmptyState>

      <template v-else>
        <section class="space-y-3" data-testid="home-needs-you">
          <h2 class="text-lg font-semibold">{{ t('home.needsYou') }}</h2>
          <HomeNeedsYou :needs-you="home.needsYou" :now="now" @dismissed="refresh()" />
        </section>

        <section class="space-y-3" data-testid="home-projects">
          <h2 class="text-lg font-semibold">{{ t('home.projects.title') }}</h2>
          <HomeProjectList :projects="home.projects" />
        </section>

        <section class="space-y-3" data-testid="home-activity">
          <h2 class="text-lg font-semibold">{{ t('home.activity.title') }}</h2>
          <HomeActivityList :activity="home.activity" :now="now" />
        </section>
      </template>
    </template>

  </div>
</template>

<script setup lang="ts">
import { FolderPlus } from 'lucide-vue-next'
import type { HomeSnapshot } from '~/lib/home-types'

definePageMeta({ layout: 'default' })

const { t } = useI18n()
const globalPermissions = useGlobalPermissions()
const canCreateProject = computed(() => globalPermissions.permissions.value.has('project.create'))
const goToProjectWizard = () => navigateTo('/projects/new')

const { $api } = useApi()

const { data: home, pending, error, refresh } = useAsyncData('home', () =>
  $api.get('/home') as Promise<HomeSnapshot>,
)

// Coarse clock for the relative ages; ages read "2m ago", so a 30 s tick is plenty.
const now = ref(new Date())
let clock: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  clock = setInterval(() => {
    now.value = new Date()
  }, 30_000)
})
onBeforeUnmount(() => {
  if (clock) clearInterval(clock)
})

</script>
