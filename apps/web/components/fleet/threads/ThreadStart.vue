<script setup lang="ts">
import ProjectThreadForm from './ProjectThreadForm.vue'
import WorkspaceThreadForm from './WorkspaceThreadForm.vue'
import { Folder, LockKeyhole } from 'lucide-vue-next'

const props = defineProps<{ project?: string }>()
const { t } = useI18n()
const { $api } = useApi()
const auth = useAuth()
const { permissions } = useGlobalPermissions()
const canCreatePersonal = computed(() => permissions.value.has('thread.workspace.create'))
const audience = ref(props.project ?? '')
const projects = ref<{ name: string, slug: string }[]>([])
const busy = ref(false)
// While a file or message is in flight its final ID is unknown. Let the request settle
// before leaving. Successful creation clears busy before navigating to the new thread.
onBeforeRouteLeave(to => !busy.value || to.path === '/login')
onBeforeRouteUpdate(() => !busy.value)
const failed = ref(false)
const route = useRoute()
const ticket = typeof route.query.ticket === 'string' ? route.query.ticket : undefined
const destinations = computed(() => {
  if (!props.project || projects.value.some(p => p.slug === props.project)) return projects.value
  return [{ slug: props.project, name: props.project }, ...projects.value]
})

async function loadProjects() {
  failed.value = false
  try {
    projects.value = await $api.get('/projects')
  } catch {
    failed.value = true
  }
}
onMounted(loadProjects)
</script>

<template>
  <section class="space-y-3 pb-3 pt-2 sm:pt-4">
    <h1 class="text-2xl font-semibold tracking-tight sm:text-3xl">{{ t('fleet.threads.start.heading') }}</h1>
    <div class="flex flex-wrap items-center gap-3">
      <label class="flex max-w-full items-center gap-2 rounded-lg border bg-card px-3 py-2 text-sm font-medium focus-within:ring-2 focus-within:ring-ring">
        <component :is="audience ? Folder : LockKeyhole" class="h-4 w-4 shrink-0 text-link" aria-hidden="true" />
        <select v-model="audience" :aria-label="t('fleet.threads.start.audience')" :disabled="busy || !!ticket" class="min-w-0 max-w-full bg-card text-foreground outline-none" data-testid="thread-audience">
          <option value="" :disabled="!canCreatePersonal">{{ t('fleet.threads.start.personal') }}</option>
          <option v-for="project in destinations" :key="project.slug" :value="project.slug">{{ project.name }} ({{ project.slug }})</option>
        </select>
      </label>
      <span class="text-xs text-muted-foreground" aria-live="polite">
        {{ audience ? t('fleet.threads.start.shared', { project: audience }) : t('fleet.threads.start.private') }}
      </span>
      <Button v-if="failed" variant="outline" size="sm" @click="loadProjects">{{ t('fleet.threads.start.retry') }}</Button>
    </div>
    <!-- Each tab-local draft owns its fields and uploads. Changing audience never copies them. -->
    <p v-if="!audience && !canCreatePersonal" class="text-sm text-muted-foreground">{{ t('fleet.threads.start.pickProject') }}</p>
    <KeepAlive :key="auth.user.value?.id">
      <ProjectThreadForm v-if="audience" :key="'project:' + audience" :project="audience" @busy="busy = $event" />
      <WorkspaceThreadForm v-else-if="canCreatePersonal" key="personal" :project-options="projects" @busy="busy = $event" />
    </KeepAlive>
  </section>
</template>
