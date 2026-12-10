<script setup lang="ts">
import { computed } from 'vue'
import { safePrUrl } from '~/lib/fleet-jobs'

const props = defineProps<{
  slug: string
  prUrl?: string | null
  prNumber?: number | null
  prError?: string | null
  /** Runner-written publish failure detail, always rendered as plain text. */
  prErrorDetail?: string | null
  prReviewJobId?: string | null
  prReviewError?: string | null
}>()
const { t } = useI18n()
const prHref = computed(() => safePrUrl(props.prUrl))
const hasStatus = computed(() => [props.prUrl, props.prNumber, props.prError, props.prErrorDetail, props.prReviewJobId, props.prReviewError]
  .some(value => value !== null && value !== undefined))
const prErrorCodes = ['no_credentials', 'push_rejected', 'push_failed', 'pr_failed', 'runner_outdated']
const reviewErrorCodes = ['not_allowed', 'budget_paused', 'dispatch_refused', 'dispatch_failed']
const prErrorText = computed(() => props.prError && prErrorCodes.includes(props.prError)
  ? t(`fleet.threads.pr.errors.${props.prError}`)
  : null)
const reviewErrorText = computed(() => props.prReviewError && reviewErrorCodes.includes(props.prReviewError)
  ? t(`fleet.threads.pr.reviewErrors.${props.prReviewError}`)
  : null)
const reviewJobHref = computed(() => props.prReviewJobId ? `/${props.slug}/fleet/jobs/${props.prReviewJobId}` : null)
</script>

<template>
  <section v-if="hasStatus" class="space-y-1 rounded-md border border-border bg-card px-3 py-2 text-sm" data-testid="thread-pr-status">
    <div v-if="prUrl || prNumber !== null && prNumber !== undefined">
      <a v-if="prHref" :href="prHref" target="_blank" rel="noopener noreferrer" class="text-link underline-offset-4 hover:underline" data-testid="thread-pr-link">
        {{ t('fleet.threads.pr.link', { number: prNumber }) }}
      </a>
      <span v-else class="text-foreground" data-testid="thread-pr-label">{{ t('fleet.threads.pr.link', { number: prNumber }) }}</span>
    </div>
    <NuxtLink v-if="reviewJobHref" :to="reviewJobHref" class="text-link underline-offset-4 hover:underline" data-testid="thread-pr-review-job">{{ t('fleet.threads.pr.reviewJob') }}</NuxtLink>
    <p v-if="prErrorText" class="text-xs text-muted-foreground" data-testid="thread-pr-error">{{ prErrorText }}</p>
    <p v-if="prErrorDetail" class="text-xs text-muted-foreground" data-testid="thread-pr-error-detail">{{ prErrorDetail }}</p>
    <p v-if="reviewErrorText" class="text-xs text-muted-foreground" data-testid="thread-pr-review-error">{{ reviewErrorText }}</p>
  </section>
</template>
