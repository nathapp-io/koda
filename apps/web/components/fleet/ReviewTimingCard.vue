<script setup lang="ts">
import { ref, watch } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { useFleetRepos } from '~/composables/useFleetRepos'
import type { FleetReviewSettings } from '~/lib/fleet-types'

const props = defineProps<{ reviewSettings: FleetReviewSettings }>()
const emit = defineEmits<{ (event: 'saved', settings: FleetReviewSettings): void }>()
const { t } = useI18n()
const { permissions } = useGlobalPermissions()
const allowed = computed(() => permissions.value.has('fleet.repo.review.configure'))
const { setReviewSettings } = useFleetRepos()
const trigger = ref(props.reviewSettings.trigger)
const minutes = ref(String(props.reviewSettings.intervalMinutes))
const error = ref('')
const notice = ref('')
const saving = ref(false)

watch(() => props.reviewSettings, (settings) => {
  trigger.value = settings.trigger
  minutes.value = String(settings.intervalMinutes)
})

async function copyGithubWebhookUrl(): Promise<void> {
  if (!props.reviewSettings.githubWebhookUrl) return
  try {
    await navigator.clipboard.writeText(props.reviewSettings.githubWebhookUrl)
    notice.value = t('fleet.repos.reviewTiming.urlCopied')
    error.value = ''
  } catch (err: unknown) {
    error.value = extractApiError(err)
  }
}

async function save(): Promise<void> {
  error.value = ''
  notice.value = ''
  const value = Number(minutes.value)
  if (!Number.isInteger(value) || value < 1 || value > 1440) {
    error.value = t('fleet.repos.reviewTiming.validation')
    return
  }
  saving.value = true
  try {
    const result = await setReviewSettings({ trigger: trigger.value, intervalMinutes: value })
    if (result.kind === 'pending') notice.value = t('fleet.repos.reviewTiming.pending')
    else {
      emit('saved', result.settings)
      notice.value = t('fleet.repos.reviewTiming.saved')
    }
  } catch (err: unknown) {
    error.value = extractApiError(err)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <section class="rounded-lg border border-border bg-card p-4 space-y-4" aria-labelledby="review-timing-title">
    <h2 id="review-timing-title" class="text-base font-semibold">{{ t('fleet.repos.reviewTiming.title') }}</h2>
    <fieldset class="space-y-3">
      <legend class="sr-only">{{ t('fleet.repos.reviewTiming.title') }}</legend>
      <label class="flex items-center gap-2 text-sm">
        <input type="radio" value="interval" name="review-trigger" :checked="trigger === 'interval'" :disabled="!allowed || saving" class="accent-primary" @change="trigger = 'interval'">
        <span>{{ t('fleet.repos.reviewTiming.every') }}</span>
        <input :value="minutes" type="number" min="1" max="1440" step="1" :disabled="!allowed || saving" :aria-label="t('fleet.repos.reviewTiming.minutes')" class="h-9 w-24 rounded-md border border-input bg-background px-3 text-sm" @input="minutes = ($event.target as HTMLInputElement).value">
        <span>{{ t('fleet.repos.reviewTiming.minutes') }}</span>
      </label>
      <label class="flex items-center gap-2 text-sm">
        <input type="radio" value="instant" name="review-trigger" :checked="trigger === 'instant'" :disabled="!allowed || saving" class="accent-primary" @change="trigger = 'instant'">
        <span>{{ t('fleet.repos.reviewTiming.instant') }}</span>
      </label>
      <p v-if="trigger === 'instant'" class="pl-6 text-sm text-muted-foreground">{{ t('fleet.repos.reviewTiming.backup', { minutes: reviewSettings.intervalMinutes }) }}</p>
    </fieldset>
    <p v-if="error" role="alert" class="text-sm text-status-rejected">{{ error }}</p>
    <p v-if="notice" role="status" class="text-sm text-muted-foreground">{{ notice }}</p>
    <div class="space-y-2 text-sm text-muted-foreground">
      <div v-if="reviewSettings.githubWebhookUrl">
        <p class="flex flex-wrap items-center gap-2"><span class="font-medium text-foreground">{{ t('fleet.repos.reviewTiming.githubUrl') }}:</span> <span class="break-all" data-testid="github-webhook-url">{{ reviewSettings.githubWebhookUrl }}</span><Button type="button" size="sm" variant="outline" data-testid="copy-github-webhook-url" @click="copyGithubWebhookUrl">{{ t('fleet.repos.reviewTiming.copyUrl') }}</Button></p>
        <p>{{ t('fleet.repos.reviewTiming.githubEvents') }}</p>
      </div>
      <p v-if="!reviewSettings.githubWebhookConfigured">{{ t('fleet.repos.reviewTiming.githubSecret') }}</p>
      <p v-if="reviewSettings.webhookBaseUrl === null">{{ t('fleet.repos.reviewTiming.publicUrl') }}</p>
    </div>
    <div v-if="allowed" class="flex justify-end">
      <Button :disabled="saving" @click="save">{{ saving ? t('fleet.repos.reviewTiming.saving') : t('fleet.repos.reviewTiming.save') }}</Button>
    </div>
  </section>
</template>
