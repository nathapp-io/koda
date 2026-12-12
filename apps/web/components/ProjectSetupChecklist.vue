<script setup lang="ts">
import { computed, watch } from 'vue'
import { useProjectPermissionsFor } from '~/composables/usePermissions'
import { useProjectSetupStatus } from '~/composables/useProjectSetupStatus'

const SETUP_DISMISS_PREFIX = 'koda.projectSetup.dismissed.'
const props = defineProps<{ slug: string }>()
const permissionState = useProjectPermissionsFor(() => props.slug)
const setup = useProjectSetupStatus(() => props.slug, key => permissionState.permissions.value.has(key))
const dismissed = ref(false)
const sessionDismissed = ref(false)
const dismissalKey = computed(() => `${SETUP_DISMISS_PREFIX}${props.slug}`)

function readDismissal(): boolean {
  try {
    return globalThis.localStorage.getItem(dismissalKey.value) === '1'
  } catch {
    return false
  }
}

watch(() => [props.slug, permissionState.permissions.value, permissionState.pending.value] as const, (next, previous) => {
  const [slug, , pending] = next
  if (previous && slug !== previous[0]) sessionDismissed.value = false
  dismissed.value = readDismissal()
  if (!pending) void setup.load()
}, { immediate: true })

const visible = computed(() => !setup.pending.value && !dismissed.value && !sessionDismissed.value
  && setup.items.value.length > 0 && setup.items.value.some(item => !item.done))

function dismiss() {
  sessionDismissed.value = true
  try {
    globalThis.localStorage.setItem(dismissalKey.value, '1')
  } catch {
    // Keep this visit dismissed even when browser storage is unavailable.
  }
}

const itemHref = (key: string): string | null => {
  if (key === 'repos') return `/${props.slug}/repos`
  if (key === 'agents') return `/${props.slug}/settings?tab=members`
  if (key === 'knowledge') return `/${props.slug}/settings?tab=knowledge`
  if (key === 'model') return `/${props.slug}/settings?tab=provider-keys`
  return null
}
const { t } = useI18n()
</script>

<template>
  <section v-if="visible" data-testid="project-setup-checklist" class="rounded-lg border border-border bg-card p-4">
    <div class="flex items-start justify-between gap-4">
      <div class="space-y-3">
        <h2 class="text-lg font-semibold">{{ t('projects.setup.title') }}</h2>
        <ul class="space-y-2">
          <li v-for="item in setup.items.value" :key="item.key" :data-testid="`project-setup-item-${item.key}`" class="flex items-center gap-2">
            <span>{{ t(`projects.setup.items.${item.key}`) }}</span>
            <span v-if="item.done" class="text-sm text-muted-foreground">{{ t('projects.setup.done') }}</span>
            <template v-else-if="item.key === 'runner'"><span class="text-sm text-muted-foreground">{{ t('projects.setup.runnerHint') }}</span></template>
            <template v-else-if="item.key === 'model'">
              <span class="text-sm text-muted-foreground">{{ t('projects.setup.modelHint') }}</span>
              <NuxtLink :to="itemHref(item.key) ?? undefined" class="text-sm text-link underline-offset-4 hover:underline">{{ t('projects.setup.fix') }}</NuxtLink>
            </template>
            <NuxtLink v-else-if="itemHref(item.key)" :to="itemHref(item.key) ?? undefined" class="text-sm text-link underline-offset-4 hover:underline">{{ t('projects.setup.fix') }}</NuxtLink>
          </li>
        </ul>
        <NuxtLink :to="{ path: '/projects/new', query: { project: slug, step: 'repos' } }" class="text-sm text-link underline-offset-4 hover:underline">{{ t('projects.setup.continue') }}</NuxtLink>
      </div>
      <button type="button" class="text-sm text-muted-foreground underline" @click="dismiss">{{ t('projects.setup.dismiss') }}</button>
    </div>
  </section>
</template>
