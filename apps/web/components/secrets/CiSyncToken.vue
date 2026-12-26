<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import SecretValueField from '~/components/secrets/SecretValueField.vue'
import { apiErrorText, extractErrorStatus, extractFieldError } from '~/composables/useApi'
import { useCiSyncToken } from '~/composables/useCiSyncToken'
import type { IdentityProof } from '~/composables/useSecrets'
import { expiryState } from '~/lib/ci-sync-token'
import type { CiTokenRights } from '~/lib/ci-sync-token'
import { isProofRefusal, limitReason } from '~/lib/secret-errors'

/**
 * The CI sync token of one GitLab repo: what is known of it, and saving or removing it. The token is held in
 * one local ref and in the write waiting for its proof; both are emptied once that write finishes, fails or
 * is abandoned, the move to another repo included.
 */
const props = defineProps<{
  slug: string
  repoId: string
  /** `owner/name`, where the surroundings do not already say which repo is meant. */
  repoName?: string
  /** What the surroundings already know the person may do; without it the component asks. */
  rights?: CiTokenRights
}>()
const emit = defineEmits<{ saved: [repoId: string]; removed: [repoId: string] }>()

const { t } = useI18n()
const toast = useAppToast()
const { confirm } = useConfirm()
const { permissions } = useProjectPermissionsFor(() => (props.rights ? null : props.slug))
const canRead = computed(() => props.rights?.read ?? permissions.value.has('project.secret.read'))
const canUpdate = computed(() => props.rights?.update ?? permissions.value.has('project.secret.update'))
const { status, load, save, remove } = useCiSyncToken(() => props.slug, () => props.repoId)

/** Changes when the component is moved to another repo. */
const repoKey = computed(() => `${props.slug}/${props.repoId}`)
const fieldId = computed(() => `ci-sync-token-${props.repoId}`)
const failed = ref(false)
/** The clock the expiry is measured against, taken at each read. */
const now = ref(Date.now())
const expiry = computed(() => expiryState(status.value?.expiresAt ?? null, now.value))

async function read(): Promise<void> {
  const at = repoKey.value
  failed.value = false
  try {
    await load()
  } catch {
    if (at === repoKey.value) failed.value = true
  } finally {
    now.value = Date.now()
  }
}
const value = ref('')
const error = ref('')
const field = ref<InstanceType<typeof SecretValueField> | null>(null)

interface Write {
  title: string
  body: string
  confirmLabel: string
  done: string
  /** A refused save is shown beside the field. */
  saving: boolean
  run: (proof: IdentityProof) => Promise<unknown>
}
let write: Write | null = null
const asking = ref<Pick<Write, 'title' | 'body' | 'confirmLabel'> | null>(null)
const saving = ref(false)
const proofError = ref('')

function ask(next: Write): void {
  write = next
  proofError.value = ''
  error.value = ''
  asking.value = { title: next.title, body: next.body, confirmLabel: next.confirmLabel }
}

/** The write is over, done or not: nothing keeps the token. */
function drop(): void {
  write = null
  asking.value = null
  value.value = ''
}
onBeforeUnmount(drop)

/** Nothing typed, asked or read for one repo is kept for another. */
watch([repoKey, canRead], ([next], [previous]) => {
  if (previous !== undefined && previous !== next) {
    drop()
    status.value = null
    error.value = ''
    failed.value = false
  }
  if (canRead.value) void read()
}, { immediate: true })

function submit(): void {
  if (asking.value) return
  const token = value.value
  if (token === '') {
    error.value = t('secrets.ci.token.required')
    return
  }
  ask({
    title: t('secrets.ci.token.proof.save.title'),
    body: t('secrets.ci.token.proof.save.body'),
    confirmLabel: t('secrets.ci.token.save'),
    done: t('secrets.ci.token.toast.saved'),
    saving: true,
    run: (proof) => save(token, proof),
  })
}

async function askRemove(): Promise<void> {
  const at = repoKey.value
  if (!(await confirm({
    title: t('secrets.ci.token.removal.title'),
    body: t('secrets.ci.token.removal.body'),
    confirmLabel: t('secrets.ci.token.remove'),
    destructive: true,
  })) || at !== repoKey.value) return
  ask({
    title: t('secrets.ci.token.proof.remove.title'),
    body: t('secrets.ci.token.proof.remove.body'),
    confirmLabel: t('secrets.ci.token.remove'),
    done: t('secrets.ci.token.toast.removed'),
    saving: false,
    run: (proof) => remove(proof),
  })
}

async function prove(proof: IdentityProof): Promise<void> {
  const attempt = write
  if (!attempt || saving.value) return
  const at = repoKey.value
  const repoId = props.repoId
  saving.value = true
  proofError.value = ''
  try {
    await attempt.run(proof)
  } catch (err: unknown) {
    if (at === repoKey.value) refuse(attempt, err)
    return
  } finally {
    saving.value = false
  }
  // Moved on while in flight: the field now belongs to another repo.
  if (at === repoKey.value) drop()
  toast.success(attempt.done)
  now.value = Date.now()
  if (attempt.saving) emit('saved', repoId)
  else emit('removed', repoId)
}

function refuse(attempt: Write, err: unknown): void {
  if (extractErrorStatus(err) === 429) proofError.value = limitReason(err) ?? t('secrets.errors.tooMany')
  else if (isProofRefusal(err)) proofError.value = apiErrorText(err, t)
  else {
    drop()
    if (attempt.saving) error.value = extractFieldError(err, 'token') ?? apiErrorText(err, t)
    else toast.error(apiErrorText(err, t))
    // The write may have been applied all the same: show what is there now.
    if (canRead.value) void read()
  }
}

function placeFocus(event: Event): void {
  if (!field.value) return
  field.value.focus()
  event.preventDefault()
}
</script>

<template>
  <section v-if="canRead || canUpdate" class="min-w-0 space-y-3" :aria-labelledby="`${fieldId}-title`" data-testid="ci-sync-token">
    <div class="space-y-1">
      <h3 :id="`${fieldId}-title`" class="text-sm font-semibold">{{ t('secrets.ci.token.title') }}</h3>
      <p v-if="repoName" class="break-all text-sm">{{ repoName }}</p>
      <p class="text-sm text-muted-foreground">{{ t('secrets.ci.token.description') }}</p>
    </div>
    <template v-if="canRead">
      <ErrorState v-if="failed" :message="t('secrets.ci.token.loadFailed')" data-testid="ci-sync-token-failed" @retry="read()" />
      <p v-else-if="status === null" class="text-sm text-muted-foreground" data-testid="ci-sync-token-loading">{{ t('common.loading') }}</p>
      <div v-else class="space-y-1 text-sm" data-testid="ci-sync-token-state">
        <p v-if="!status.configured">{{ t('secrets.ci.token.notSet') }}</p>
        <template v-else>
          <p>{{ t('secrets.ci.token.set') }}</p>
          <p v-if="status.username" class="break-all text-muted-foreground">{{ t('secrets.ci.token.username', { username: status.username }) }}</p>
          <p v-if="status.savedAt" class="text-muted-foreground">{{ t('secrets.ci.token.savedAt', { date: status.savedAt.slice(0, 10) }) }}</p>
          <p v-if="status.expiresAt" class="text-muted-foreground">{{ t('secrets.ci.token.expiresAt', { date: status.expiresAt.slice(0, 10) }) }}</p>
          <p v-if="expiry" class="text-priority-high" data-testid="ci-sync-token-expiry">{{ t(`secrets.ci.token.${expiry}`) }}</p>
          <p v-if="status.invalid" class="text-status-rejected" data-testid="ci-sync-token-invalid">{{ t('secrets.ci.token.invalid') }}</p>
        </template>
      </div>
    </template>
    <form v-if="canUpdate" class="space-y-2" data-testid="ci-sync-token-form" @submit.prevent="submit">
      <Label :for="fieldId">{{ t(status?.configured ? 'secrets.ci.token.newToken' : 'secrets.ci.token.token') }}</Label>
      <SecretValueField
        :id="fieldId"
        ref="field"
        test-id="ci-sync-token-value"
        :model-value="value"
        :hint="t('secrets.ci.token.hint')"
        :break-warning="t('secrets.ci.token.trailingBreak')"
        :invalid="error !== ''"
        :described-by="[error !== '' && `${fieldId}-error`]"
        :disabled="asking !== null"
        @update:model-value="(next: string) => { value = next; error = '' }"
      />
      <p v-if="error" :id="`${fieldId}-error`" role="alert" class="text-sm text-status-rejected" data-testid="ci-sync-token-error">{{ error }}</p>
      <div class="flex flex-wrap justify-end gap-2">
        <Button v-if="canRead && status?.configured" type="button" variant="outline" class="max-sm:h-11" :disabled="asking !== null" data-testid="ci-sync-token-remove" @click="askRemove">{{ t('secrets.ci.token.remove') }}</Button>
        <Button type="submit" class="max-sm:h-11" :disabled="asking !== null" data-testid="ci-sync-token-save">{{ t(status?.configured ? 'secrets.ci.token.replace' : 'secrets.ci.token.save') }}</Button>
      </div>
    </form>
    <IdentityProofDialog
      v-if="asking"
      :title="asking.title"
      :body="asking.body"
      :confirm-label="asking.confirmLabel"
      :saving="saving"
      :error="proofError"
      @close="drop"
      @close-auto-focus="placeFocus"
      @confirm="prove"
    />
  </section>
</template>
