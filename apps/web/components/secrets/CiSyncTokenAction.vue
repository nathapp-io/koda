<script setup lang="ts">
import { computed, watch } from 'vue'
import { useCiSyncToken } from '~/composables/useCiSyncToken'

/**
 * The way into a GitLab repo's CI sync token from a list or a form: a button for whoever may save one, whatever
 * the token's state, which only words it. The parent keys it by repo, and again once a token changes.
 */
const props = defineProps<{
  slug: string
  repoId: string
  repoName: string
  buttonId: string
  /** The person may read, and may change, the secrets of the repo's project. */
  canRead?: boolean
  canUpdate?: boolean
}>()
const emit = defineEmits<{ open: [] }>()

const { t } = useI18n()
const { status, load } = useCiSyncToken(() => props.slug, () => props.repoId)

// Without an answer the button keeps its general words.
watch(() => props.canUpdate === true && props.canRead === true, async (ask) => {
  if (ask) await load().catch(() => undefined)
}, { immediate: true })

const missing = computed(() => status.value?.configured === false)
</script>

<template>
  <div v-if="canUpdate" class="flex justify-end">
    <Button
      :id="buttonId"
      type="button"
      variant="outline"
      size="sm"
      class="max-sm:h-11"
      :aria-label="t(missing ? 'secrets.ci.token.actionLabel' : 'secrets.ci.token.openLabel', { repo: repoName })"
      :data-testid="buttonId"
      @click="emit('open')"
    >{{ t(missing ? 'secrets.ci.token.action' : 'secrets.ci.token.title') }}</Button>
  </div>
</template>
