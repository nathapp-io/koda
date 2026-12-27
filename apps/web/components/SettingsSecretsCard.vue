<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import CiRemovalDialog from '~/components/secrets/CiRemovalDialog.vue'
import SecretFormDialog from '~/components/secrets/SecretFormDialog.vue'
import SecretTable from '~/components/secrets/SecretTable.vue'
import SecretTargetsDialog from '~/components/secrets/SecretTargetsDialog.vue'
import { apiErrorText, extractErrorStatus } from '~/composables/useApi'
import { useRepoChoices } from '~/composables/useProjectRepoChoices'
import { useSecrets } from '~/composables/useSecrets'
import { useSecretTargets } from '~/composables/useSecretTargets'
import type { IdentityProof, SecretInput, SecretsScope } from '~/composables/useSecrets'
import { failedRows, liveCount } from '~/lib/ci-targets'
import type { CiRepoChoice, FailedRows } from '~/lib/ci-targets'
import { focusById } from '~/lib/focus-target'
import { isProofRefusal, limitReason, secretFormError, syncErrorText } from '~/lib/secret-errors'
import type { SecretFormError } from '~/lib/secret-errors'
import { DELIVERY_KEYS, delivers, maskHostsToSend, offeredDeliveries } from '~/lib/secrets'
import type { SecretRow } from '~/lib/secrets'

/**
 * The named secrets of one scope, the admin's global list or a project's. Every write collects the
 * route's fields, asks for a proof of identity and only then calls the API. No value is ever read
 * back; one being written is held only until that write finishes, fails or is abandoned.
 */
const props = defineProps<{
  scope: SecretsScope
  /** A project's repos, as the page read them. */
  repos?: CiRepoChoice[]
  reposPending?: boolean
  reposFailed?: boolean
}>()

const { t } = useI18n()
const toast = useAppToast()
const { confirm } = useConfirm()
const isProject = props.scope.kind === 'project'
const { permissions, pending: permissionsPending } = props.scope.kind === 'project'
  ? useProjectPermissions(props.scope.slug)
  : useGlobalPermissions()
const prefix = isProject ? 'project' : 'fleet'
const can = (action: 'read' | 'create' | 'update' | 'delete') => permissions.value.has(`${prefix}.secret.${action}`)
const canRead = computed(() => can('read'))
const { secrets, pending, current, total, hasNext, hasPrev, load, create, rotate, setDisabled, setDeliveries, moveToRepo, remove } = useSecrets(props.scope)

const { targets: syncTargets, load: loadTargets, sync } = useSecretTargets(props.scope)
/** The admin page holds no repo list of its own; the targets of a global secret may go to any fleet repo. */
const fleetRepos = isProject ? null : useRepoChoices('/fleet/repos')
const mayReadRepos = computed(() => permissions.value.has('fleet.repo.read'))
const reposProblem = computed(() => {
  if (!mayReadRepos.value) return 'denied' as const
  return (fleetRepos ? fleetRepos.failed.value : props.reposFailed) ? 'failed' as const : null
})
const targetRepos = computed(() => (fleetRepos ? fleetRepos.choices.value : props.repos ?? []))

const settled = ref(false)
const refused = ref(false)
const failed = ref(false)
/** The clock the "changed" column is measured against, taken at each load. */
const now = ref(new Date())

async function reload(page?: number): Promise<void> {
  if (!canRead.value) return
  failed.value = false
  try {
    await load(page)
    // The last row of a later page is gone: show the page before it.
    if (secrets.value.length === 0 && current.value > 1) await load(current.value - 1)
  } catch (err: unknown) {
    if (extractErrorStatus(err) === 403) refused.value = true
    else failed.value = true
  } finally {
    now.value = new Date()
    settled.value = true
  }
}
watch(canRead, (allowed) => { if (allowed) void reload() }, { immediate: true })

/** The card's own button, where the focus goes when the row it was on has gone. */
const ADD_ID = 'secrets-add'

/** A write waiting for its proof. `run` is what holds a value, so dropping the write drops it. */
interface Write {
  form?: 'add' | 'rotate' | 'hosts'
  title: string
  body: string
  confirmLabel: string
  done: string
  /** The id of the menu button of the row it was started from; an added secret has none. */
  returnTo?: string
  run: (proof: IdentityProof) => Promise<unknown>
}
let write: Write | null = null
const asking = ref<Pick<Write, 'title' | 'body' | 'confirmLabel'> | null>(null)
const saving = ref(false)
const proofError = ref('')
const form = ref<{ mode: 'add' } | { mode: 'rotate' | 'hosts'; row: SecretRow } | null>(null)
const formError = ref<SecretFormError | null>(null)
const resetKey = ref(0)
const formDialog = ref<InstanceType<typeof SecretFormDialog> | null>(null)
let returnTo = ''

function ask(next: Write): void {
  write = next
  returnTo = next.returnTo ?? ''
  proofError.value = ''
  formError.value = null
  asking.value = { title: next.title, body: next.body, confirmLabel: next.confirmLabel }
}

/** The write is over, done or not: nothing keeps its value, the form included. */
function drop(): void {
  write = null
  asking.value = null
  resetKey.value += 1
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
  form.value = null
  toast.success(attempt.done)
  await reloadKeepingFocus(attempt.returnTo)
}

/** The read can take away the row whose button holds the focus, which would leave it on the page itself. */
async function reloadKeepingFocus(returnedTo: string | undefined): Promise<void> {
  await reload()
  await nextTick()
  const page = globalThis.document
  if (!returnedTo || !page || page.getElementById(returnedTo)) return
  if (page.activeElement && page.activeElement !== page.body) return
  focusById(ADD_ID)
}

function refuse(attempt: Write, err: unknown): void {
  const status = extractErrorStatus(err)
  if (status === 429) proofError.value = limitReason(err) ?? t('secrets.errors.tooMany')
  else if (isProofRefusal(err)) proofError.value = apiErrorText(err, t)
  else {
    drop()
    // A secret that is gone leaves its form nothing to act on.
    const gone = attempt.form !== 'add' && status === 404
    if (attempt.form && !gone) formError.value = secretFormError(err, attempt.form === 'add', t)
    else {
      if (gone) form.value = null
      toast.error(apiErrorText(err, t))
    }
    // The write may have been applied, or the row changed or gone under us: show what is there now.
    void reloadKeepingFocus(attempt.returnTo)
  }
}

/**
 * The proof dialog is closing. A form still open takes the focus at its value field, a row action gives it back
 * to its menu button, or to the Add button when the row has gone; otherwise the dialog is left to place it.
 */
function placeFocus(event: Event): void {
  if (form.value) {
    if (!formDialog.value) return
    formDialog.value.focusValue()
  } else if (!returnTo || !(focusById(returnTo) || focusById(ADD_ID))) return
  event.preventDefault()
}

function openForm(next: NonNullable<typeof form.value>): void {
  formError.value = null
  form.value = next
}

function submit(input: SecretInput | { value: string } | { maskHosts: string[] }): void {
  const open = form.value
  if (!open) return
  if (open.mode === 'hosts') {
    void askHosts((input as { maskHosts: string[] }).maskHosts)
  } else if (open.mode === 'rotate') {
    ask({
      form: 'rotate',
      title: t('secrets.proof.rotate.title'),
      body: t('secrets.proof.rotate.body', { name: open.row.name }),
      confirmLabel: t('secrets.actions.rotate'),
      done: t('secrets.toast.rotated'),
      returnTo: actionsOf(open.row),
      run: (proof) => rotate(open.row.id, (input as { value: string }).value, proof),
    })
  } else {
    const fields = input as SecretInput
    ask({
      form: 'add',
      title: t('secrets.proof.add.title'),
      body: t('secrets.proof.add.body', { name: fields.name }),
      confirmLabel: t('secrets.form.submitAdd'),
      done: t('secrets.toast.added'),
      run: (proof) => create(fields, proof),
    })
  }
}

const actionsOf = (row: SecretRow): string => `secret-actions-${row.id}`

/** One read at a time: a second click while the row is being read asks nothing twice. */
let reading = false

/**
 * The row as it stands now, for a change that asks about its CI copies or sends its deliveries: what is on screen
 * may be old. Used by disable and enable, both delivery switches, the hosts form and deletion. Null when it could
 * not be read, which is said, or is gone, which the list then shows.
 */
async function freshRow(row: SecretRow): Promise<SecretRow | null> {
  if (reading) return null
  reading = true
  try {
    await load()
  } catch (err: unknown) {
    toast.error(apiErrorText(err, t))
    return null
  } finally {
    reading = false
  }
  now.value = new Date()
  const found = secrets.value.find((other) => other.id === row.id) ?? null
  if (!found) await reloadKeepingFocus(actionsOf(row))
  return found
}

async function toggle(shown: SecretRow): Promise<void> {
  const enable = shown.disabled
  const row = await freshRow(shown)
  if (!row) return
  // Disabling takes the CI copies off the forges, which is asked about before the proof.
  if (!enable && liveCount(row.ciTargets) > 0 && !(await confirm({
    title: t('secrets.ci.disable.title', { name: row.name }),
    body: t('secrets.ci.disable.body'),
    confirmLabel: t('secrets.actions.disable'),
    destructive: true,
  }))) return
  // Enabling writes the value to the CI targets again, which the proof says when there are any.
  const enableBody = liveCount(row.ciTargets) > 0 ? 'secrets.proof.enable.bodyCi' : 'secrets.proof.enable.body'
  ask({
    title: enable ? t('secrets.proof.enable.title') : t('secrets.proof.disable.title'),
    body: t(enable ? enableBody : 'secrets.proof.disable.body', { name: row.name }),
    confirmLabel: enable ? t('secrets.actions.enable') : t('secrets.actions.disable'),
    done: enable ? t('secrets.toast.enabled') : t('secrets.toast.disabled'),
    returnTo: actionsOf(row),
    run: (proof) => setDisabled(row.id, !enable, proof),
  })
}

/** Turns masking on with these hosts, or replaces the hosts of a masked secret; other deliveries stay. */
async function askHosts(maskHosts: string[]): Promise<void> {
  const open = form.value
  if (open?.mode !== 'hosts') return
  const row = await freshRow(open.row)
  if (!row) {
    // A secret that is gone leaves its form nothing to act on; a failed read leaves it as it was.
    if (!secrets.value.some((other) => other.id === open.row.id)) form.value = null
    return
  }
  // The form may have been left while the row was read.
  if (form.value !== open) return
  const masked = delivers(row, 'MASKED_VARIABLE')
  const next: SecretRow['deliveries'] = masked ? row.deliveries : [...row.deliveries, 'MASKED_VARIABLE']
  const keys = DELIVERY_KEYS.MASKED_VARIABLE
  const proof = masked
    ? { title: t('secrets.masked.proofHosts.title'), body: t('secrets.masked.proofHosts.body', { name: row.name }) }
    : { title: t(`${keys.proofOn}.title`), body: t(`${keys.proofOn}.body`, { name: row.name }) }
  ask({
    form: 'hosts',
    ...proof,
    confirmLabel: t(masked ? 'secrets.masked.saveHosts' : keys.actionOn),
    done: t(masked ? 'secrets.masked.toastHosts' : keys.toastOn),
    returnTo: actionsOf(row),
    run: (proof) => setDeliveries(row.id, next, proof, maskHosts),
  })
}

/**
 * The way the switch goes is what the person saw; the other deliveries are those the row has now, so a change
 * made elsewhere is kept.
 */
async function changeDelivery(shown: SecretRow): Promise<void> {
  const delivery = offeredDeliveries(shown.level).find((other) => other !== 'MASKED_VARIABLE')
  if (!delivery) return
  const off = delivers(shown, delivery)
  const row = await freshRow(shown)
  if (!row) return
  // The API refuses this while targets exist; said here before a proof is asked for.
  if (off && delivery === 'CI_SECRET' && liveCount(row.ciTargets) > 0) {
    void offerTargets(row)
    return
  }
  askSwitch(row, delivery, off)
}

async function stopMasking(shown: SecretRow): Promise<void> {
  const row = await freshRow(shown)
  if (row) askSwitch(row, 'MASKED_VARIABLE', true)
}

function askSwitch(row: SecretRow, delivery: SecretRow['deliveries'][number], off: boolean): void {
  const keys = DELIVERY_KEYS[delivery]
  const others = row.deliveries.filter((other) => other !== delivery)
  const next = off ? others : [...others, delivery]
  const proofKey = off ? keys.proofOff : keys.proofOn
  ask({
    title: t(`${proofKey}.title`),
    body: t(`${proofKey}.body`, { name: row.name }),
    confirmLabel: t(off ? keys.actionOff : keys.actionOn),
    done: t(off ? keys.toastOff : keys.toastOn),
    returnTo: actionsOf(row),
    run: (proof) => setDeliveries(row.id, next, proof, maskHostsToSend(row, next)),
  })
}

function move(row: SecretRow, repoId: string | null): void {
  const target = repoId === null ? t('secrets.scopes.project') : (props.repos?.find((repo) => repo.id === repoId)?.label ?? repoId)
  ask({
    title: t('secrets.proof.move.title'),
    body: t('secrets.proof.move.body', { name: row.name, target }),
    confirmLabel: t('secrets.actions.move'),
    done: t('secrets.toast.moved'),
    returnTo: actionsOf(row),
    run: (proof) => moveToRepo(row.id, repoId, proof),
  })
}

/** A secret with CI copies, whose deletion also asks what happens to them. */
const deleting = ref<SecretRow | null>(null)

async function confirmDelete(shown: SecretRow): Promise<void> {
  const row = await freshRow(shown)
  if (!row) return
  if (liveCount(row.ciTargets) > 0) {
    deleting.value = row
    return
  }
  if (!(await confirm({
    title: t('secrets.delete.title', { name: row.name }),
    body: t('secrets.delete.body'),
    confirmLabel: t('secrets.actions.delete'),
    destructive: true,
  }))) return
  askDelete(row)
}

function confirmDeleteWithCopies(alsoDelete: boolean): void {
  const row = deleting.value
  deleting.value = null
  if (row) askDelete(row, !alsoDelete)
}

function askDelete(row: SecretRow, keepForgeCopies?: boolean): void {
  ask({
    title: t('secrets.proof.delete.title'),
    body: t('secrets.proof.delete.body', { name: row.name }),
    confirmLabel: t('secrets.actions.delete'),
    done: t('secrets.toast.deleted'),
    returnTo: actionsOf(row),
    run: (proof) => remove(row.id, proof, keepForgeCopies),
  })
}

async function offerTargets(row: SecretRow): Promise<void> {
  if (await confirm({
    title: t('secrets.ci.turnOff.title'),
    body: t('secrets.ci.turnOff.body', { name: row.name }),
    confirmLabel: t('secrets.ci.menu.targets'),
  })) await openTargets(row)
}

/** The secret whose CI targets are open. */
const targetsFor = ref<SecretRow | null>(null)

async function openTargets(row: SecretRow): Promise<void> {
  targetsFor.value = row
  if (!fleetRepos || !mayReadRepos.value) return
  // A failure is said in the dialog, where the list is missed.
  await fleetRepos.load().catch(() => undefined)
}

/** Its targets may have changed, and with them the counts of the table. */
async function closeTargets(): Promise<void> {
  const row = targetsFor.value
  targetsFor.value = null
  if (row) await reloadKeepingFocus(actionsOf(row))
}

/** The syncs asked for from the row menu, so the targets opened afterwards show what is being tried again. */
const syncedRows = ref<Record<string, { at: number; rows: FailedRows }>>({})

async function syncNow(row: SecretRow): Promise<void> {
  // Without this read the sync still goes ahead; only the "trying again" mark is lost.
  const rows = await loadTargets(row.id).then(() => failedRows(syncTargets.value ?? [])).catch(() => ({}))
  try {
    await sync(row.id)
    syncedRows.value = { ...syncedRows.value, [row.id]: { at: Date.now(), rows } }
  } catch (err: unknown) {
    toast.error(syncErrorText(err, t))
    return
  }
  toast.success(t('secrets.ci.toast.syncRequested'))
  await reloadKeepingFocus(actionsOf(row))
}
</script>

<template>
  <section class="min-w-0 space-y-4 rounded-md border border-border p-6" data-testid="secrets-card">
    <header class="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 class="text-lg font-semibold">{{ isProject ? t('secrets.projectTitle') : t('secrets.globalTitle') }}</h2>
        <p class="text-sm text-muted-foreground">{{ isProject ? t('secrets.projectDescription') : t('secrets.globalDescription') }}</p>
      </div>
      <Button v-if="canRead && !refused && can('create')" type="button" :id="ADD_ID" data-testid="secrets-add" @click="openForm({ mode: 'add' })">{{ t('secrets.add') }}</Button>
    </header>

    <div v-if="permissionsPending || (canRead && (!settled || (pending && secrets.length === 0)))" class="text-sm text-muted-foreground" data-testid="secrets-loading">{{ t('common.loading') }}</div>
    <p v-else-if="!canRead || refused" class="text-sm text-muted-foreground" data-testid="secrets-no-access">{{ t('secrets.noReadPermission') }}</p>
    <ErrorState v-else-if="failed" :message="t('secrets.loadFailed')" data-testid="secrets-load-failed" @retry="reload()" />
    <template v-else>
      <div v-if="secrets.length === 0" class="space-y-1 rounded-lg border border-dashed border-border p-6 text-center" data-testid="secrets-empty">
        <p class="font-medium">{{ t('secrets.empty') }}</p>
        <p class="text-sm text-muted-foreground">{{ t('secrets.emptyHint') }}</p>
      </div>
      <SecretTable
        v-else
        :rows="secrets"
        :repos="repos ?? []"
        :movable="isProject"
        :can-update="can('update')"
        :can-delete="can('delete')"
        :now="now"
        @rotate="(row: SecretRow) => openForm({ mode: 'rotate', row })"
        @toggle="toggle"
        @delivery="changeDelivery"
        @hosts="(row: SecretRow) => openForm({ mode: 'hosts', row })"
        @unmask="stopMasking"
        @move="move"
        @remove="confirmDelete"
        @targets="openTargets"
        @sync="syncNow"
      />
      <div v-if="hasPrev || hasNext" class="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" :disabled="pending || !hasPrev" data-testid="secrets-prev" @click="reload(current - 1)">{{ t('secrets.pager.prev') }}</Button>
        <span class="text-sm text-muted-foreground">{{ t('secrets.pager.info', { current, total }) }}</span>
        <Button type="button" variant="outline" :disabled="pending || !hasNext" data-testid="secrets-next" @click="reload(current + 1)">{{ t('secrets.pager.next') }}</Button>
      </div>
    </template>

    <SecretFormDialog
      v-if="form"
      ref="formDialog"
      :mode="form.mode"
      :name="form.mode === 'add' ? undefined : form.row.name"
      :rotating-level="form.mode === 'rotate' ? form.row.level : undefined"
      :hosts="form.mode === 'hosts' ? form.row.maskHosts : undefined"
      :masked="form.mode === 'hosts' && delivers(form.row, 'MASKED_VARIABLE')"
      :repos="repos ?? []"
      :error="formError"
      :locked="asking !== null"
      :reset-key="resetKey"
      @close="form = null"
      @submit="submit"
    />
    <SecretTargetsDialog
      v-if="targetsFor"
      :scope="scope"
      :row="targetsFor"
      :repos="targetRepos"
      :repos-pending="fleetRepos ? fleetRepos.pending.value : reposPending"
      :repos-problem="reposProblem"
      :synced="syncedRows[targetsFor.id]"
      :return-focus-id="actionsOf(targetsFor)"
      :can-update="can('update')"
      @close="closeTargets"
    />
    <CiRemovalDialog
      v-if="deleting"
      :title="t('secrets.delete.title', { name: deleting.name })"
      :body="t('secrets.delete.body')"
      :also-label="t('secrets.ci.removal.secretAlso')"
      :confirm-label="t('secrets.actions.delete')"
      @close="deleting = null"
      @confirm="confirmDeleteWithCopies"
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
  </section>
</template>
