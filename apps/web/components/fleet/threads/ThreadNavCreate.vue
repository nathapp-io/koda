<script setup lang="ts">
import { Plus } from 'lucide-vue-next'

// Parent keys this component by project so the permission request always uses the active slug.
const props = defineProps<{ slug?: string }>()
const { t } = useI18n()
const enabled = useState<boolean>('threads-enabled', () => true)
const { permissions } = props.slug ? useProjectPermissions(props.slug) : useGlobalPermissions()
const label = computed(() => props.slug ? t('nav.newProjectThread') : t('nav.newPersonalThread'))
</script>

<template>
  <NuxtLink
    v-if="enabled && permissions.has(slug ? 'thread.create' : 'thread.workspace.create')"
    :to="slug ? `/${slug}/threads/new` : '/threads/new'"
    class="flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-link focus-visible:ring-2 focus-visible:ring-ring"
    :aria-label="label"
    :title="label"
  >
    <Plus class="h-4 w-4" aria-hidden="true" />
  </NuxtLink>
</template>
