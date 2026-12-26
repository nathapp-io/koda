<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import CiRemovalDialog from '~/components/secrets/CiRemovalDialog.vue'
import CiSyncToken from '~/components/secrets/CiSyncToken.vue'
import CiSyncTokenAction from '~/components/secrets/CiSyncTokenAction.vue'
import SecretTargetForm from '~/components/secrets/SecretTargetForm.vue'
import SecretTargetList from '~/components/secrets/SecretTargetList.vue'
import { apiErrorText, extractErrorStatus } from '~/composables/useApi'
import { useProjectPermissionsOf } from '~/composables/usePermissions'
import { useSecretTargets } from '~/composables/useSecretTargets'
import { TARGET_POLL_LIMIT_MS, useTargetPolling } from '~/composables/useTargetPolling'
import type { IdentityProof, SecretsScope } from '~/composables/useSecrets'
import { failedRows, forgeOf, isRetrying, isWaiting, whereText } from '~/lib/ci-targets'
import type { CiRepoChoice, CiTargetInput, CiTargetRow, FailedRows } from '~/lib/ci-targets'
import { focusById } from '~/lib/focus-target'
import { needsSyncToken } from '~/lib/ci-sync-token'
import type { CiTokenRights } from '~/lib/ci-sync-token'
import { ciTargetFormError, isProofRefusal, limitReason, syncErrorText } from '~/lib/secret-errors'
import type { CiTargetFormError } from '~/lib/secret-errors'
import { delivers } from '~/lib/secrets'
import type { SecretRow } from '~/lib/secrets'

/**
 * The CI targets of one secret. Every write asks for a proof of identity and only then calls the API,
 * except "Sync now". The list is read again while a copy is still being made or removed.
 */
const props = defineProps<{
  scope: SecretsScope
  row: SecretRow
  /** The repos the page may offer; a repo secret takes only its own. */
  repos: readonly CiRepoChoice[]
  reposPending?: boolean
  /** Why the list may be short: it could not be read, or this person may not read it. */
  reposProblem?: 'failed' | 'denied' | null
  canUpdate: boolean
  /** A sync asked for before the dialog was opened: the failed rows as they then stood. */
  synced?: { at: number; rows: FailedRows } | null
  /** Where the focus goes on closing; without it the dialog places it itself. */
  returnFocusId?: string
}>()
const emit = defineEmits<{ close: [] }>()

const { t } = useI18n()
const toast = useAppToast()
const { targets, load, add, remove, sync } = useSecretTargets(props.scope)

const failed = ref(false)
/** The clock the "when" of a target is measured against, taken at each read. */
const now = ref(new Date())
const offered = computed(() => (props.row.scope === 'REPO' ? props.repos.filter((repo) => repo.id === props.row.repoId) : props.repos))

const noReposKey = computed(() => {
  if (props.reposProblem === 'denied') return 'secrets.ci.form.reposDenied'
  return props.reposProblem === 'failed' ? 'secrets.ci.form.reposFailed' : 'secrets.ci.form.noRepos'
})

async function read(): Promise<void> {
  await load(props.row.id)
  now.value = new Date()
  failed.value = false
}
/** The failed rows koda was asked to try again, kept until each has news or the reading ends. */
const before = ref<FailedRows>(
  props.synced && Date.now() - props.synced.at < TARGET_POLL_LIMIT_MS ? props.synced.rows : {},
)
const retrying = computed(() => (targets.value ?? []).filter((target) => isRetrying(target, before.value)).map((target) => target.id))
const polling = useTargetPolling(
  () => retrying.value.length > 0 || (targets.value?.some(isWaiting) ?? false),
  read,
  () => { before.value = {} },
)

async function refresh(): Promise<void> {
  try {
    await read()
  } catch (err: unknown) {
    if (targets.value === null) failed.value = true
    else toast.error(apiErrorText(err, t))
  }
  polling.restart()
}
void refresh()

/** The list itself, where the focus goes when the button it was on has gone. */
const LIST_ID = 'ci-targets-list'

interface Write {
  title: string
  body: string
  confirmLabel: string
  done: string
  /** The id of the control it was started from. */
  returnTo: string
  /** A refused add is shown in the form. */
  adding?: boolean
  run: (proof: IdentityProof) => Promise<unknown>
}
let write: Write | null = null
const asking = ref<Pick<Write, 'title' | 'body' | 'confirmLabel'> | null>(null)
const saving = ref(false)
const proofError = ref('')
const formError = ref<CiTargetFormError | null>(null)
/** Raised once a target is added, which empties the form. */
const formKey = ref(0)
const removing = ref<CiTargetRow | null>(null)
let returnTo = ''

function ask(next: Write): void {
  write = next
  returnTo = next.returnTo
  proofError.value = ''
  formError.value = null
  asking.value = { title: next.title, body: next.body, confirmLabel: next.confirmLabel }
}

function drop(): void {
  write = null
  asking.value = null
}

/** The read can take away the button that holds the focus, which would leave it nowhere. */
async function refreshKeepingFocus(returnedTo: string): Promise<void> {
  await refresh()
  await nextTick()
  if (globalThis.document && !globalThis.document.getElementById(returnedTo)) focusById(LIST_ID)
}

async function prove(proof: IdentityProof): Promise<void> {
  const attempt = write
  if (!attempt || saving.value) return
  saving.value = true
  proofError.value = ''
  try {
    await attempt.run(proof)
  } catch (err: unknown) {
    refuse(attempt, err)
    return
  } finally {
    saving.value = false
  }
  drop()
  if (attempt.adding) formKey.value += 1
  toast.success(attempt.done)
  await refreshKeepingFocus(attempt.returnTo)
}

function refuse(attempt: Write, err: unknown): void {
  if (extractErrorStatus(err) === 429) proofError.value = limitReason(err) ?? t('secrets.errors.tooMany')
  else if (isProofRefusal(err)) proofError.value = apiErrorText(err, t)
  else {
    drop()
    if (attempt.adding) formError.value = ciTargetFormError(err, t)
    else toast.error(apiErrorText(err, t))
    // The write may have been applied, or a target changed or gone under us: show what is there now.
    void refreshKeepingFocus(attempt.returnTo)
  }
}

function placeFocus(event: Event): void {
  if (returnTo && (focusById(returnTo) || focusById(LIST_ID))) event.preventDefault()
}

function addTarget(input: CiTargetInput, repo: string): void {
  const where = whereText(t, {
    repo, kind: input.kind, environment: input.environment ?? '', protected: input.protected === true,
  })
  ask({
    title: t('secrets.ci.proof.add.title'),
    body: t('secrets.ci.proof.add.body', { name: input.name ?? props.row.name, repo: where }),
    confirmLabel: t('secrets.ci.proof.add.confirm'),
    done: t('secrets.ci.toast.added'),
    returnTo: 'ci-target-repo',
    adding: true,
    run: (proof) => add(props.row.id, input, proof),
  })
}

/** Adds the same destination again, now with consent to overwrite what the forge holds. */
function replace(target: CiTargetRow): void {
  const input: CiTargetInput = {
    repoId: target.repoId,
    kind: target.kind,
    ...(target.kind === 'GITHUB_ENVIRONMENT' ? { environment: target.environment } : {}),
    name: target.name,
    ...(target.kind === 'GITLAB_PROJECT' ? { protected: target.protected } : {}),
    replaceExisting: true,
  }
  ask({
    title: t('secrets.ci.proof.replace.title'),
    body: t('secrets.ci.proof.replace.body', { name: target.name, repo: whereText(t, target) }),
    confirmLabel: t('secrets.ci.proof.replace.confirm'),
    done: t('secrets.ci.toast.replaced'),
    returnTo: `ci-target-replace-${target.id}`,
    run: (proof) => add(props.row.id, input, proof),
  })
}

/** Asked nothing about the forge: koda had not written this value when the list was read, queued or not. */
const neverWritten = (target: CiTargetRow): boolean => target.failure === 'already_exists'

function askRemoval(target: CiTargetRow, keepForgeCopy: boolean, action: 'remove' | 'stop'): void {
  ask({
    title: t(`secrets.ci.proof.${action}.title`),
    body: t(`secrets.ci.proof.${action}.body`, { name: target.name, repo: whereText(t, target) }),
    confirmLabel: t(`secrets.ci.proof.${action}.confirm`),
    done: t(action === 'stop' ? 'secrets.ci.toast.stopped' : 'secrets.ci.toast.removed'),
    returnTo: `ci-target-${action}-${target.id}`,
    run: (proof) => remove(props.row.id, target.id, keepForgeCopy, proof),
  })
}

function confirmRemoval(alsoDelete: boolean): void {
  const target = removing.value
  removing.value = null
  // A queued replacement may have been written since. The copy is kept only where the person chose to keep it:
  // otherwise the API removes what koda wrote and leaves the rest, which it decides under the row lock.
  if (target) askRemoval(target, !neverWritten(target) && !alsoDelete, 'remove')
}

const syncing = ref(false)
async function syncNow(): Promise<void> {
  if (syncing.value) return
  syncing.value = true
  const asked = failedRows(targets.value ?? [])
  try {
    await sync(props.row.id)
    before.value = asked
    toast.success(t('secrets.ci.toast.syncRequested'))
    await refresh()
  } catch (err: unknown) {
    toast.error(syncErrorText(err, t))
  } finally {
    syncing.value = false
  }
}

/** The token route is the repo's project's; a global secret learns that project from the repo list. */
function slugOf(repoId: string): string | null {
  if (props.scope.kind === 'project') return props.scope.slug
  return props.repos.find((repo) => repo.id === repoId)?.projectSlug ?? null
}

/** The repo chosen in the add form. */
const addRepoId = ref('')
const tokenSlugs = computed(() => {
  const chosen = props.repos.find((repo) => repo.id === addRepoId.value && repo.provider === 'gitlab')
  const copies = (targets.value ?? []).filter((target) => target.kind === 'GITLAB_PROJECT')
  const repoIds = [...copies.map((target) => target.repoId), ...(chosen ? [chosen.id] : [])]
  return [...new Set(repoIds.map(slugOf))].filter((slug): slug is string => slug !== null)
})
const permissionsIn = useProjectPermissionsOf(() => tokenSlugs.value)

function rightsIn(slug: string): CiTokenRights {
  const held = permissionsIn(slug)
  return { read: held.has('project.secret.read'), update: held.has('project.secret.update') }
}

const TOKEN_PANEL_ID = 'ci-sync-token-panel'
/** The repo whose CI sync token is open. */
const tokenFor = ref<{ repoId: string; repo: string; slug: string; returnTo: string } | null>(null)
/** Raised once a token changes, so the actions read its state again. */
const tokenVersion = ref(0)

async function openToken(repoId: string, repo: string, returnTo: string): Promise<void> {
  const slug = slugOf(repoId)
  if (slug === null) return
  tokenFor.value = { repoId, repo, slug, returnTo }
  await nextTick()
  focusById(TOKEN_PANEL_ID)
}

async function closeToken(): Promise<void> {
  const returnTo = tokenFor.value?.returnTo
  tokenFor.value = null
  await nextTick()
  if (returnTo && !focusById(returnTo)) focusById(LIST_ID)
}

/** The API tries the repo's copies that waited for a working token again. */
async function tokenSaved(repoId: string): Promise<void> {
  before.value = failedRows((targets.value ?? []).filter((target) => target.repoId === repoId && needsSyncToken(target)))
  tokenVersion.value += 1
  await refresh()
}

async function tokenRemoved(): Promise<void> {
  tokenVersion.value += 1
  await refresh()
}

function close(): void {
  if (asking.value === null) emit('close')
}

function focusBack(event: Event): void {
  if (props.returnFocusId && focusById(props.returnFocusId)) event.preventDefault()
}
</script>

<template>
  <Dialog :open="true" @update:open="(open: boolean) => { if (!open) close() }">
    <DialogContent data-testid="secret-targets-dialog" @close-auto-focus="focusBack">
      <DialogHeader>
        <DialogTitle class="break-all">{{ t('secrets.ci.dialog.title', { name: row.name }) }}</DialogTitle>
      </DialogHeader>
      <DialogDescription>{{ t('secrets.ci.dialog.description') }}</DialogDescription>
      <div :id="LIST_ID" tabindex="-1" class="min-w-0 space-y-2">
        <ErrorState v-if="failed" :message="t('secrets.ci.dialog.loadFailed')" data-testid="ci-targets-failed" @retry="refresh()" />
        <p v-else-if="targets === null" class="text-sm text-muted-foreground" data-testid="ci-targets-loading">{{ t('common.loading') }}</p>
        <SecretTargetList
          v-else
          :targets="targets"
          :can-update="canUpdate"
          :now="now"
          :retrying="retrying"
          @replace="replace"
          @remove="(target: CiTargetRow) => { removing = target }"
          @stop="(target: CiTargetRow) => askRemoval(target, true, 'stop')"
        >
          <template #target-actions="{ target }">
            <CiSyncTokenAction
              v-if="target.kind === 'GITLAB_PROJECT' && slugOf(target.repoId)"
              :key="`${target.repoId}-${slugOf(target.repoId)}-${tokenVersion}`"
              :slug="slugOf(target.repoId) ?? ''"
              :repo-id="target.repoId"
              :repo-name="target.repo"
              :can-read="rightsIn(slugOf(target.repoId) ?? '').read"
              :can-update="rightsIn(slugOf(target.repoId) ?? '').update"
              :button-id="`ci-sync-token-open-${target.id}`"
              @open="openToken(target.repoId, target.repo, `ci-sync-token-open-${target.id}`)"
            />
          </template>
        </SecretTargetList>
        <div v-if="canUpdate && targets && targets.length > 0" class="flex justify-end">
          <Button type="button" variant="outline" class="max-sm:h-11 aria-disabled:opacity-50" :aria-disabled="syncing || undefined" data-testid="ci-target-sync" @click="syncNow">{{ t('secrets.ci.menu.sync') }}</Button>
        </div>
      </div>
      <div v-if="tokenFor" :id="TOKEN_PANEL_ID" tabindex="-1" role="group" :aria-labelledby="`ci-sync-token-${tokenFor.repoId}-title`" class="min-w-0 space-y-2 rounded-md border border-border p-3" data-testid="ci-sync-token-panel">
        <CiSyncToken
          :key="tokenFor.repoId"
          :slug="tokenFor.slug"
          :repo-id="tokenFor.repoId"
          :repo-name="tokenFor.repo"
          :rights="rightsIn(tokenFor.slug)"
          @saved="tokenSaved"
          @removed="tokenRemoved"
        />
        <div class="flex justify-end">
          <Button type="button" variant="ghost" size="sm" class="max-sm:h-11" data-testid="ci-sync-token-hide" @click="closeToken">{{ t('secrets.ci.token.hide') }}</Button>
        </div>
      </div>
      <template v-if="canUpdate && delivers(row, 'CI_SECRET')">
        <p v-if="reposPending" class="text-sm text-muted-foreground">{{ t('common.loading') }}</p>
        <p v-else-if="offered.length === 0" class="text-sm text-muted-foreground" data-testid="ci-target-no-repos">{{ t(noReposKey) }}</p>
        <SecretTargetForm
          v-else
          :key="formKey"
          :secret-name="row.name"
          :repos="offered"
          :error="formError"
          :locked="asking !== null"
          @submit="addTarget"
          @choose="(repoId: string) => { addRepoId = repoId }"
        >
          <template #gitlab="{ repo }">
            <CiSyncTokenAction
              v-if="slugOf(repo.id)"
              :key="`${repo.id}-${tokenVersion}`"
              :slug="slugOf(repo.id) ?? ''"
              :repo-id="repo.id"
              :repo-name="repo.label"
              :can-read="rightsIn(slugOf(repo.id) ?? '').read"
              :can-update="rightsIn(slugOf(repo.id) ?? '').update"
              button-id="ci-sync-token-open-add"
              @open="openToken(repo.id, repo.label, 'ci-sync-token-open-add')"
            />
          </template>
        </SecretTargetForm>
      </template>
      <DialogFooter>
        <Button type="button" variant="outline" class="max-sm:h-11" data-testid="ci-targets-close" @click="close">{{ t('secrets.ci.dialog.close') }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
  <CiRemovalDialog
    v-if="removing"
    :title="t('secrets.ci.removal.title', { name: removing.name, repo: whereText(t, removing) })"
    :body="neverWritten(removing) ? t('secrets.ci.removal.leftAlone', { forge: forgeOf(removing.kind) }) : t('secrets.ci.removal.body')"
    :also-label="neverWritten(removing) ? undefined : t('secrets.ci.removal.also', { forge: forgeOf(removing.kind) })"
    :confirm-label="t('secrets.ci.remove.action')"
    @close="removing = null"
    @confirm="confirmRemoval"
  />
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
</template>
