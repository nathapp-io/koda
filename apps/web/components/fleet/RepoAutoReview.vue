<template>
  <div class="flex flex-wrap items-center gap-2">
    <Switch :checked="repo.autoReview" :disabled="!allowed || saving" :aria-label="t('fleet.repos.autoReview.label')" @update:checked="toggle" />
    <span class="whitespace-nowrap text-xs" aria-hidden="true">{{ t('fleet.repos.autoReview.label') }}</span>
    <span v-if="repo.autoReview" class="text-xs text-muted-foreground">{{ repo.autoReviewProfiles.join(', ') }}</span>
    <Button v-if="repo.autoReview && allowed" size="sm" variant="outline" @click="openDialog(true)">{{ t('fleet.repos.autoReview.edit') }}</Button>
    <p v-if="notice" class="text-xs text-muted-foreground">{{ notice }}</p>
    <p v-if="error" role="alert" class="text-xs text-muted-foreground">{{ error }}</p>
    <Dialog :open="dialogOpen" @update:open="setDialogOpen">
      <DialogContent>
        <DialogHeader><DialogTitle>{{ t('fleet.repos.autoReview.title') }}</DialogTitle></DialogHeader>
        <form class="space-y-4" @submit="save">
          <div class="space-y-2">
            <label class="text-sm font-medium" for="review-trigger">{{ t('fleet.repos.reviewTiming.label') }}</label>
            <select id="review-trigger" :value="timingChoice" @change="setTimingChoice(($event.target as HTMLSelectElement).value)" data-testid="review-trigger" class="w-full rounded-md border border-input bg-background px-3 py-2 text-sm">
              <option value="default">{{ reviewSettings ? t('fleet.repos.reviewTiming.followDefault', { trigger: defaultTimingLabel }) : t('fleet.repos.project.inherit') }}</option>
              <option value="interval">{{ t('fleet.repos.reviewTiming.everyMinutes', { minutes: minutesDraft || effectiveInterval }) }}</option>
              <option value="instant">{{ t('fleet.repos.reviewTiming.instant') }}</option>
            </select>
            <Input v-if="timingChoice === 'interval'" :model-value="minutesDraft" @update:modelValue="setMinutes($event)" type="number" min="1" max="1440" inputmode="numeric" :aria-label="t('fleet.repos.reviewTiming.intervalMinutes')" />
            <p v-if="timingError" role="alert" class="text-xs text-status-rejected">{{ timingError }}</p>
          </div>
          <div v-if="showGitlabWebhook" class="space-y-2 rounded-md border border-border p-3">
            <p v-if="webhookUrl" class="break-all text-sm text-muted-foreground">{{ webhookUrl }}</p>
            <p v-else class="text-sm text-muted-foreground">{{ t('fleet.repos.reviewTiming.publicUrlUnavailable') }}</p>
            <Button v-if="credentialAllowed" type="button" variant="outline" :disabled="secretBusy" @click="createSecret">
              {{ gitlabWebhookSecretSet ? t('fleet.repos.reviewTiming.regenerateSecret') : t('fleet.repos.reviewTiming.createSecret') }}
            </Button>
            <p v-if="secretValue" class="break-all font-mono text-sm" data-testid="gitlab-webhook-secret">{{ secretValue }}</p>
            <Button v-if="secretValue" type="button" variant="outline" @click="copySecret">{{ t('fleet.repos.reviewTiming.copySecret') }}</Button>
            <p v-if="secretValue" class="text-xs text-muted-foreground">{{ t('fleet.repos.reviewTiming.secretInstructions') }}</p>
            <p v-if="secretPending" role="status" class="text-sm text-muted-foreground">{{ t('fleet.repos.reviewTiming.pendingSecret') }}</p>
            <p v-if="secretError" role="alert" class="text-sm text-status-rejected">{{ secretError }}</p>
          </div>
          <FormField v-slot="{ componentField }" name="profiles"><FormItem><FormLabel>{{ t('fleet.repos.autoReview.profiles') }}</FormLabel><FormControl><Input v-bind="componentField" /></FormControl><FormMessage /></FormItem></FormField>
          <FormField v-slot="{ componentField }" name="maxCost"><FormItem><FormLabel>{{ t('fleet.repos.autoReview.maxCost') }}</FormLabel><FormControl><Input v-bind="componentField" inputmode="decimal" /></FormControl><FormMessage /></FormItem></FormField>
          <div class="flex justify-end gap-2"><Button type="button" variant="outline" @click="closeDialog">{{ t('common.cancel') }}</Button><Button type="submit" :disabled="saving">{{ t('fleet.repos.autoReview.save') }}</Button></div>
        </form>
      </DialogContent>
    </Dialog>
  </div>
</template>
<script setup lang="ts">
import { computed, ref } from 'vue'
import { useForm } from 'vee-validate'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import * as z from 'zod'
import { extractApiError } from '~/composables/useApi'
import { useFleetRepos } from '~/composables/useFleetRepos'
import type { FleetRepo, FleetReviewSettings } from '~/lib/fleet-types'
const props = defineProps<{ commit?: (repo: FleetRepo) => void; repo: FleetRepo; projectView?: boolean; reviewSettings: FleetReviewSettings | null }>()
const emit = defineEmits<{ (e: 'saved', repo: FleetRepo): void }>()
const commit = props.commit ?? ((repo: FleetRepo) => emit('saved', repo))
const { t } = useI18n()
const { permissions } = useGlobalPermissions()
const allowed = computed(() => permissions.value.has('fleet.repo.review.configure'))
const credentialAllowed = computed(() => permissions.value.has('fleet.repo.credentials.update'))
const { setAutoReview, createGitlabWebhookSecret } = useFleetRepos()
const dialogOpen = ref(false), saving = ref(false), notice = ref(''), error = ref('')
const timingChoice = ref<'default' | 'interval' | 'instant'>('default')
const minutesDraft = ref('')
const timingChanged = ref(false), timingError = ref('')
const secretValue = ref(''), secretPending = ref(false), secretBusy = ref(false), secretError = ref('')
const gitlabWebhookSecretSet = ref(props.repo.gitlabWebhookSecretSet ?? false)
let secretSession = 0
const effectiveTrigger = computed(() => props.repo.autoReviewTrigger ?? props.reviewSettings?.trigger ?? 'interval')
const effectiveInterval = computed(() => props.repo.autoReviewTrigger === 'interval' && props.repo.autoReviewIntervalMinutes != null
  ? props.repo.autoReviewIntervalMinutes : props.reviewSettings?.intervalMinutes ?? 5)
const defaultTimingLabel = computed(() => props.reviewSettings?.trigger === 'instant'
  ? t('fleet.repos.reviewTiming.instant')
  : t('fleet.repos.reviewTiming.everyMinutes', { minutes: props.reviewSettings?.intervalMinutes ?? 5 }))
const showGitlabWebhook = computed(() => !props.projectView && props.repo.provider === 'gitlab' && effectiveTrigger.value === 'instant')
const webhookUrl = computed(() => props.reviewSettings?.webhookBaseUrl ? `${props.reviewSettings.webhookBaseUrl.replace(/\/$/, '')}/fleet/webhooks/gitlab/${encodeURIComponent(props.repo.id)}` : '')
const schema = toTypedSchema(z.object({
  profiles: z.string().refine((v) => v.split(',').map((p) => p.trim()).filter(Boolean).length <= 8 && v.split(',').every((p) => p.trim().length <= 64), { message: t('fleet.repos.autoReview.profilesInvalid') }),
  maxCost: z.string().refine((v) => { const n = Number(v); return /^\d+(\.\d{1,4})?$/.test(v) && n >= 0.0001 && n <= 10000 }, { message: t('fleet.repos.autoReview.maxCostInvalid') }),
}))
const { handleSubmit, resetForm } = useForm({ validationSchema: schema, initialValues: { profiles: '', maxCost: '1' } })
function setTimingChoice(choice: string) { if (choice === 'default' || choice === 'interval' || choice === 'instant') { timingChoice.value = choice; timingChanged.value = true; timingError.value = '' } }
/**
 * Editing the minutes is a timing edit too: a repo already on an interval override opens the dialog on
 * that choice, so changing its minutes alone must send both timing fields instead of being discarded.
 * An untouched draft still sends neither (openDialog resets `timingChanged`).
 */
function setMinutes(value: string | number) { minutesDraft.value = String(value); timingChanged.value = true; timingError.value = '' }
function clearSecret() { secretValue.value = ''; secretPending.value = false; secretBusy.value = false; secretError.value = '' }
function closeDialog() { secretSession += 1; clearSecret(); dialogOpen.value = false }
function setDialogOpen(open: boolean) { if (open) dialogOpen.value = true; else closeDialog() }
function openDialog(edit: boolean) {
  secretSession += 1
  notice.value = ''; error.value = ''; timingError.value = ''; timingChanged.value = false; clearSecret()
  timingChoice.value = props.repo.autoReviewTrigger === null || props.repo.autoReviewTrigger === undefined ? 'default' : props.repo.autoReviewTrigger
  minutesDraft.value = String(effectiveInterval.value)
  resetForm({ values: { profiles: edit ? props.repo.autoReviewProfiles.join(', ') : '', maxCost: edit ? String(Number(props.repo.autoReviewMaxCostUsd)) : '1' } })
  dialogOpen.value = true
}
async function toggle(value: boolean) {
  if (value) { openDialog(false); return }
  saving.value = true; notice.value = ''
  try { const result = await setAutoReview(props.repo.id, { enabled: false }); if (result.kind === 'pending') notice.value = t('fleet.repos.autoReview.pending'); else commit(result.repo) }
  catch (err: unknown) { error.value = extractApiError(err) } finally { saving.value = false }
}
async function createSecret() {
  const requestSession = secretSession
  secretBusy.value = true; secretError.value = ''; secretPending.value = false; secretValue.value = ''
  try {
    const result = await createGitlabWebhookSecret(props.repo.id)
    if (!dialogOpen.value || requestSession !== secretSession) return
    if ('permissionKey' in result) secretPending.value = true
    else {
      secretValue.value = result.secret
      gitlabWebhookSecretSet.value = true
    }
  } catch (err: unknown) {
    if (dialogOpen.value && requestSession === secretSession) secretError.value = extractApiError(err)
  } finally {
    if (dialogOpen.value && requestSession === secretSession) secretBusy.value = false
  }
}
async function copySecret() {
  if (!secretValue.value) return
  try { await navigator.clipboard.writeText(secretValue.value) }
  catch (err: unknown) { secretError.value = extractApiError(err) }
}
const save = handleSubmit(async (values) => {
  timingError.value = ''
  if (timingChanged.value && timingChoice.value === 'interval') {
    const minutes = Number(minutesDraft.value)
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) { timingError.value = t('fleet.repos.reviewTiming.intervalInvalid'); return }
  }
  saving.value = true; error.value = ''; notice.value = ''
  try {
    const body = { enabled: true as const, profiles: values.profiles.split(',').map((p) => p.trim()).filter(Boolean), maxCostUsd: Number(values.maxCost), ...(timingChanged.value ? timingChoice.value === 'default' ? { trigger: null, intervalMinutes: null } : timingChoice.value === 'instant' ? { trigger: 'instant' as const, intervalMinutes: null } : { trigger: 'interval' as const, intervalMinutes: Number(minutesDraft.value) } : {}) }
    const result = await setAutoReview(props.repo.id, body)
    if (result.kind === 'pending') notice.value = t('fleet.repos.autoReview.pending')
    else { commit(result.repo); closeDialog() }
  } catch (err: unknown) { error.value = extractApiError(err) } finally { saving.value = false }
})
</script>
