<script setup lang="ts">
import { Send } from 'lucide-vue-next'

// Keyed by slug in the layout. Share the project's existing permission read with
// the dispatch page and keep the palette in sync without a second request.
const props = defineProps<{ slug: string; linkClass: string; activeClass: string }>()
const emit = defineEmits<{ access: [slug: string | null] }>()
const { t } = useI18n()
const { permissions } = useProjectPermissions(props.slug)
const allowed = computed(() => permissions.value.has('fleet.job.dispatch'))
watch(allowed, value => emit('access', value ? props.slug : null), { immediate: true })
</script>

<template>
  <NuxtLink v-if="allowed" :to="`/${slug}/fleet/dispatch`" :class="linkClass" :active-class="activeClass">
    <Send class="h-4 w-4 shrink-0" />
    {{ t('nav.dispatch') }}
  </NuxtLink>
</template>
