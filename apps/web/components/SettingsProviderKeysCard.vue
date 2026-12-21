<script setup lang="ts">
import { computed, defineComponent, h, ref, watch } from 'vue'
import { useForm } from 'vee-validate'
import SettingsToolTokenForm from './SettingsToolTokenForm.vue'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import { extractApiError } from '~/composables/useApi'
import { useProviderCredentials, type ProviderCredentialRow } from '~/composables/useProviderCredentials'
import { useModelProviders } from '~/composables/useModelProviders'
import { useToolTokenProviders } from '~/composables/useToolTokenProviders'
import { OTHER_PROVIDER, isToolProvider, modelKeyFormSchema, providerKeySchema } from '~/lib/provider-credentials'
import { repoChoices } from '~/lib/fleet-repo-choices'
import { apiPath } from '~/lib/api-path'

const props = defineProps<{ slug: string }>()
const { t } = useI18n()
const { confirm } = useConfirm()
const toast = useAppToast()
const { $api } = useApi()
const { permissions } = useProjectPermissions(props.slug)
const vault = useProviderCredentials({ kind: 'project', slug: props.slug })
/**
 * US-008: the providers this project can reach and how many usable runners run with the vault on.
 *
 * The read is a convenience, not a requirement: `failed` leaves `data` null, the picker then offers
 * Other alone and the section says nothing about the vault. It never toasts, because a project can
 * add its first key without it.
 */
const modelProviders = useModelProviders(() => props.slug)
const toolTokenProviders = useToolTokenProviders(() => props.slug)
interface Repo { id: string; owner: string; name: string; host?: string }
const repos = ref<Repo[]>([])
/** US-005: the REPO scope chooser labels a name two repos share with its host; `repoName` stays plain. */
const repoScopeOptions = computed(() => repoChoices(repos.value))
const can = (key: string) => permissions.value.has(key)
const canRead = computed(() => can('project.credential.read'))
const rotateKeys = ref<Record<string, string>>({})
const pendingNotice = ref(false)
/**
 * B2: one write in flight per row (plus `adding` for the add form), like the GLOBAL page. Without it a completed
 * rotation left the row's field and actions live, so a key typed while the PATCH was outstanding could be erased by
 * the response that was already on its way; `clearSubmittedDraft` keeps even that from happening.
 */
const saving = ref<Record<string, boolean>>({})
const adding = ref(false)
const isSaving = (id: string) => saving.value[id] === true
function setSaving(id: string, busy: boolean): void {
  const next = { ...saving.value }
  if (busy) next[id] = true
  else delete next[id]
  saving.value = next
}
/** Only the draft that was submitted is cleared: a key typed meanwhile is the user's next rotation, not leftovers. */
function clearSubmittedDraft(id: string, submitted: string): void {
  if ((rotateKeys.value[id] ?? '') === submitted) rotateKeys.value[id] = ''
}
const repoName = (id: string | null) => { const repo = repos.value.find(item => item.id === id); return repo ? `${repo.owner}/${repo.name}` : t('fleet.providerKeys.unknownRepo') }
const projects = computed(() => vault.credentials.value.filter(row => row.scope === 'PROJECT'))
const repoRows = computed(() => vault.credentials.value.filter(row => row.scope === 'REPO'))
/**
 * US-008: a tool token (an `mcp-*` server, or a search backend) is not a model key. The Model keys section
 * keeps the rest, and the tool-provider rows render below it until US-009 gives them their own section.
 */
const modelRows = (rows: ProviderCredentialRow[]) => rows.filter(row => !isToolProvider(row.providerId))
const toolRows = (rows: ProviderCredentialRow[]) => rows.filter(row => isToolProvider(row.providerId))
function groupByRepo(rows: ProviderCredentialRow[]): { repoId: string; rows: ProviderCredentialRow[] }[] {
  return [...new Set(rows.map(row => row.repoId ?? ''))].map(repoId => ({ repoId, rows: rows.filter(row => (row.repoId ?? '') === repoId) }))
}
const modelProjectRows = computed(() => modelRows(projects.value))
const toolProjectRows = computed(() => toolRows(projects.value))
const modelRepoGroups = computed(() => groupByRepo(modelRows(repoRows.value)))
const toolRepoGroups = computed(() => groupByRepo(toolRows(repoRows.value)))
/** No usable runner runs with the vault on: a stored key would sit unused, so the section says how to change that. */
const vaultOff = computed(() => modelProviders.data.value !== null && modelProviders.data.value.vaultRunners === 0)
/** The provider picker's items: what the API reports this project can reach, in its order. */
const providerChoices = computed(() => (modelProviders.data.value?.providers ?? []).map(provider => provider.providerId))
const CredentialRows = defineComponent({
  props: { rows: { type: Array as () => ProviderCredentialRow[], required: true }, canUpdate: Boolean, canDelete: Boolean, saving: { type: Object as () => Record<string, boolean>, required: true } },
  emits: ['rotate', 'disable', 'enable', 'remove'],
  setup(props, { emit }) {
    const busy = (id: string) => props.saving[id] === true
    return () => h('div', { class: 'space-y-2' }, props.rows.map(row => h('div', { key: row.id, class: 'rounded-md border border-border p-3 space-y-2' }, [
      h('div', { class: 'flex flex-wrap items-center gap-2' }, [h('span', `${row.providerId} · ${row.name}`), h('code', `•••• ${row.last4}`), h('code', row.fingerprint), h('span', row.disabled ? t('fleet.providerKeys.disabled') : t('fleet.providerKeys.enabled'))]),
      props.canUpdate ? h('div', { class: 'flex flex-wrap gap-2' }, [h('input', { 'aria-label': t('fleet.providerKeys.newKey'), type: 'password', value: rotateKeys.value[row.id] ?? '', disabled: busy(row.id), 'data-testid': `provider-key-rotate-input-${row.id}`, onInput: (event: Event) => { rotateKeys.value[row.id] = (event.target as HTMLInputElement).value } }), h('button', { type: 'button', disabled: busy(row.id), 'data-testid': `provider-key-rotate-${row.id}`, onClick: () => emit('rotate', row) }, t('fleet.providerKeys.rotate')), h('button', { type: 'button', disabled: busy(row.id), 'data-testid': `provider-key-${row.disabled ? 'enable' : 'disable'}-${row.id}`, onClick: () => emit(row.disabled ? 'enable' : 'disable', row) }, t(row.disabled ? 'fleet.providerKeys.enable' : 'fleet.providerKeys.disable'))]) : null,
      props.canDelete ? h('button', { type: 'button', disabled: busy(row.id), 'data-testid': `provider-key-delete-${row.id}`, onClick: () => emit('remove', row) }, t('fleet.providerKeys.delete')) : null,
    ])))
  },
})
async function loadRepositories(): Promise<void> {
  const all: Repo[] = []
  let page = 1
  let hasNext = true
  while (hasNext) {
    const result = await $api.get<{ records?: Repo[]; hasNext?: boolean }>(apiPath`/projects/${props.slug}/fleet/repos`, {
      query: { size: '100', ...(page > 1 ? { current: String(page) } : {}) },
    })
    all.push(...(result.records ?? []))
    hasNext = result.hasNext === true
    page += 1
  }
  repos.value = all
}
/**
 * The loading text shows until the first load settles, not while `vault.pending` is true: on the server no
 * load has started, so `pending` alone renders a different branch there than on the hydrating client (R2-15).
 */
const firstLoadSettled = ref(false)
async function load(targetPage?: number): Promise<void> {
  if (!canRead.value) return
  try {
    // `modelProviders.load()` resolves even when its read fails, so the convenience read can never fail the card.
    await Promise.all([vault.load(targetPage), loadRepositories(), modelProviders.load(), toolTokenProviders.load()])
  } catch (err) { toast.error(extractApiError(err)) } finally { firstLoadSettled.value = true }
}
watch(canRead, (allowed) => { if (allowed) void load() }, { immediate: true })
function report(err: unknown) { toast.error(extractApiError(err)) }
/**
 * US-008: the add form is a provider-list form with a visible label per field. `provider` is the chosen
 * provider id or `OTHER_PROVIDER`; the id is then typed into `providerOtherId`, which the schema refuses when
 * it is not a provider id at all or when it names a tool provider (a token that belongs under Tool tokens).
 */
const { handleSubmit, values, setFieldValue } = useForm({
  validationSchema: toTypedSchema(modelKeyFormSchema(t)),
  initialValues: { scope: 'PROJECT', repoId: '', provider: '', providerOtherId: '', name: '', key: '' },
  // The repository and typed-id fields unmount when their choice stops holding; keep what they held (B1).
  keepValuesOnUnmount: true,
})
const scope = computed(() => values.scope)
const provider = computed(() => values.provider)
/** A scope change is a field change: the REPO repository chooser appears only for it. */
function chooseScope(next: 'PROJECT' | 'REPO'): void {
  setFieldValue('scope', next)
}
const onAdd = handleSubmit(async (form) => {
  if (adding.value) return
  pendingNotice.value = false
  adding.value = true
  try {
    const result = await vault.create({ providerId: form.provider === '__other__' ? form.providerOtherId : form.provider, name: form.name, key: form.key, ...(form.scope === 'REPO' ? { repoId: form.repoId } : {}) })
    if (result.kind === 'pending') pendingNotice.value = true
    else {
      pendingNotice.value = false
      if (values.key === form.key) setFieldValue('key', '')
      await load()
    }
  } catch (err) { report(err) } finally { adding.value = false }
})
// Separate child form keeps its vee-validate state independent from the Model keys form.
const addToolToken = ref(false)
async function onAddToolToken(input: { providerId: string; name: string; key: string; repoId?: string }): Promise<void> {
  if (addToolToken.value) return
  pendingNotice.value = false
  addToolToken.value = true
  try {
    const result = await vault.create(input)
    if (result.kind === 'pending') pendingNotice.value = true
    else { pendingNotice.value = false; await load() }
  } catch (err) { report(err) } finally { addToolToken.value = false }
}
async function rotate(row: ProviderCredentialRow) {
  if (isSaving(row.id)) return
  const key = rotateKeys.value[row.id] ?? ''
  const parsed = providerKeySchema(t).safeParse(key)
  if (!parsed.success) { toast.error(parsed.error.issues[0]?.message ?? t('fleet.providerKeys.validation.invalid')); return }
  setSaving(row.id, true)
  try {
    const result = await vault.rotate(row.id, { key })
    if (result.kind === 'pending') pendingNotice.value = true
    else { clearSubmittedDraft(row.id, key); await load() }
  } catch (err) { report(err) } finally { setSaving(row.id, false) }
}
async function setDisabled(row: ProviderCredentialRow, disabled: boolean) {
  if (isSaving(row.id)) return
  setSaving(row.id, true)
  try { const result = await vault.setDisabled(row.id, disabled); if (result.kind === 'pending') pendingNotice.value = true } catch (err) { report(err) } finally { setSaving(row.id, false) }
}
async function remove(row: ProviderCredentialRow) {
  if (isSaving(row.id)) return
  // B2/M2: `deleteConfirm` interpolates `{provider}` — the credential's provider id, as the GLOBAL page passes it.
  if (!(await confirm({
    title: t('fleet.providerKeys.deleteConfirm', { provider: row.providerId }),
    body: t('fleet.providerKeys.deleteConfirmBody'),
    confirmLabel: t('fleet.providerKeys.delete'),
    destructive: true,
  }))) return
  setSaving(row.id, true)
  try { const result = await vault.remove(row.id); if (result.kind === 'pending') pendingNotice.value = true } catch (err) { report(err) } finally { setSaving(row.id, false) }
}
</script>

<template>
  <section class="rounded-md border border-border p-6 space-y-5" data-testid="provider-keys-card">
    <header><h2 class="text-lg font-semibold">{{ t('fleet.providerKeys.projectTitle') }}</h2><p class="text-sm text-muted-foreground">{{ t('fleet.providerKeys.projectDescription') }}</p></header>
    <div v-if="pendingNotice" role="status" class="rounded-md border border-amber-500/50 p-3 text-sm">{{ t('fleet.providerKeys.pending') }}</div>
    <div v-if="canRead && !firstLoadSettled" class="text-sm text-muted-foreground">{{ t('common.loading') }}</div>
    <div v-else-if="!canRead" class="text-sm text-muted-foreground">{{ t('fleet.providerKeys.noReadPermission') }}</div>
    <template v-else>
      <!-- US-008: the model keys — every credential whose provider is not a tool provider. -->
      <div class="space-y-3 border-t border-border pt-4" data-testid="model-keys-section">
        <div>
          <h3 class="font-medium">{{ t('fleet.providerKeys.modelKeys.title') }}</h3>
          <p class="text-sm text-muted-foreground">{{ t('fleet.providerKeys.modelKeys.description') }}</p>
        </div>
        <p v-if="vaultOff" role="status" class="rounded-md border border-amber-500/50 p-3 text-sm" data-testid="model-keys-vault-off">{{ t('fleet.providerKeys.modelKeys.vaultOff') }}</p>
        <div v-if="modelProjectRows.length" class="space-y-2"><h4 class="font-medium">{{ t('fleet.providerKeys.projectScope') }}</h4><CredentialRows :rows="modelProjectRows" :saving="saving" :can-update="can('project.credential.update')" :can-delete="can('project.credential.delete')" @rotate="rotate" @disable="setDisabled($event, true)" @enable="setDisabled($event, false)" @remove="remove" /></div>
        <div v-for="group in modelRepoGroups" :key="group.repoId" class="space-y-2"><h4 class="font-medium">{{ repoName(group.repoId || null) }}</h4><CredentialRows :rows="group.rows" :saving="saving" :can-update="can('project.credential.update')" :can-delete="can('project.credential.delete')" @rotate="rotate" @disable="setDisabled($event, true)" @enable="setDisabled($event, false)" @remove="remove" /></div>
        <form v-if="can('project.credential.create')" class="space-y-3 border-t border-border pt-4" data-testid="model-key-add-form" @submit="onAdd">
          <h4 class="font-medium">{{ t('fleet.providerKeys.addTitle') }}</h4>
          <FormField v-slot name="scope">
            <FormItem>
              <FormLabel>{{ t('fleet.providerKeys.modelKeys.scope') }}</FormLabel>
              <FormControl>
                <div class="flex flex-wrap gap-2">
                  <Button type="button" data-testid="provider-key-scope-project" :variant="scope === 'PROJECT' ? 'default' : 'outline'" @click="chooseScope('PROJECT')">{{ t('fleet.providerKeys.projectScope') }}</Button>
                  <Button type="button" data-testid="provider-key-scope-repo" :variant="scope === 'REPO' ? 'default' : 'outline'" @click="chooseScope('REPO')">{{ t('fleet.providerKeys.repoScope') }}</Button>
                </div>
              </FormControl>
              <FormMessage />
            </FormItem>
          </FormField>
          <FormField v-if="scope === 'REPO'" v-slot="{ componentField: repoField }" name="repoId">
            <FormItem>
              <FormLabel>{{ t('fleet.providerKeys.modelKeys.repository') }}</FormLabel>
              <FormControl>
                <Select v-bind="repoField" data-testid="model-key-repo"><SelectTrigger><SelectValue :placeholder="t('fleet.providerKeys.repoPlaceholder')" /></SelectTrigger><SelectContent><SelectItem v-for="repo in repoScopeOptions" :key="repo.value" :value="repo.value">{{ repo.label }}</SelectItem></SelectContent></Select>
              </FormControl>
              <FormMessage />
            </FormItem>
          </FormField>
          <FormField v-slot="{ componentField: providerField }" name="provider">
            <FormItem>
              <FormLabel id="model-key-provider-label">{{ t('fleet.providerKeys.modelKeys.provider') }}</FormLabel>
              <FormControl>
                <Select v-bind="providerField" data-testid="model-key-provider"><SelectTrigger aria-labelledby="model-key-provider-label"><SelectValue /></SelectTrigger><SelectContent><SelectItem v-for="choice in providerChoices" :key="choice" :value="choice">{{ choice }}</SelectItem><SelectItem :value="OTHER_PROVIDER">{{ t('fleet.providerKeys.modelKeys.other') }}</SelectItem></SelectContent></Select>
              </FormControl>
              <FormMessage />
            </FormItem>
          </FormField>
          <FormField v-if="provider === OTHER_PROVIDER" v-slot="{ componentField: otherField }" name="providerOtherId">
            <FormItem>
              <FormLabel>{{ t('fleet.providerKeys.modelKeys.otherId') }}</FormLabel>
              <FormControl>
                <Input v-bind="otherField" data-testid="model-key-provider-other" autocomplete="off" :placeholder="t('fleet.providerKeys.form.providerIdPlaceholder')" />
              </FormControl>
              <FormMessage />
            </FormItem>
          </FormField>
          <FormField v-slot="{ componentField: nameField }" name="name">
            <FormItem>
              <FormLabel>{{ t('fleet.providerKeys.name') }}</FormLabel>
              <FormControl>
                <Input v-bind="nameField" data-testid="provider-key-name" autocomplete="off" :placeholder="t('fleet.providerKeys.form.namePlaceholder')" />
              </FormControl>
              <FormMessage />
            </FormItem>
          </FormField>
          <FormField v-slot="{ componentField: keyField }" name="key">
            <FormItem>
              <FormLabel>{{ t('fleet.providerKeys.key') }}</FormLabel>
              <FormControl>
                <Input v-bind="keyField" data-testid="provider-key-secret" type="password" autocomplete="new-password" :placeholder="t('fleet.providerKeys.form.keyPlaceholder')" />
              </FormControl>
              <FormMessage />
            </FormItem>
          </FormField>
          <div class="flex flex-wrap items-center gap-3">
            <Button type="submit" data-testid="provider-key-add" :disabled="adding">{{ t('fleet.providerKeys.add') }}</Button>
            <span class="text-xs text-muted-foreground">{{ t('fleet.providerKeys.form.writeOnly') }}</span>
          </div>
        </form>
      </div>
      <div class="space-y-3 border-t border-border pt-4" data-testid="tool-tokens-section">
        <div><h3 class="font-medium">{{ t('fleet.providerKeys.toolTokens.title') }}</h3><p class="text-sm text-muted-foreground">{{ t('fleet.providerKeys.toolTokens.description') }}</p></div>
        <div v-if="toolProjectRows.length" class="space-y-2"><h4 class="font-medium">{{ t('fleet.providerKeys.projectScope') }}</h4><CredentialRows :rows="toolProjectRows" :saving="saving" :can-update="can('project.credential.update')" :can-delete="can('project.credential.delete')" @rotate="rotate" @disable="setDisabled($event, true)" @enable="setDisabled($event, false)" @remove="remove" /></div>
        <div v-for="group in toolRepoGroups" :key="group.repoId" class="space-y-2"><h4 class="font-medium">{{ repoName(group.repoId || null) }}</h4><CredentialRows :rows="group.rows" :saving="saving" :can-update="can('project.credential.update')" :can-delete="can('project.credential.delete')" @rotate="rotate" @disable="setDisabled($event, true)" @enable="setDisabled($event, false)" @remove="remove" /></div>
        <SettingsToolTokenForm v-if="can('project.credential.create')" :providers="toolTokenProviders.providers.value" :repositories="repoScopeOptions" :busy="addToolToken" @submit="onAddToolToken" />
      </div>
      <div v-if="vault.hasPrev.value || vault.hasNext.value" class="flex items-center gap-2">
        <Button type="button" variant="outline" :disabled="vault.pending.value || !vault.hasPrev.value" data-testid="provider-keys-prev" @click="load(vault.current.value - 1)">{{ t('fleet.providerKeys.pager.prev') }}</Button>
        <span class="text-sm text-muted-foreground">{{ t('fleet.providerKeys.pager.info', { current: vault.current.value, total: vault.total.value }) }}</span>
        <Button type="button" variant="outline" :disabled="vault.pending.value || !vault.hasNext.value" data-testid="provider-keys-next" @click="load(vault.current.value + 1)">{{ t('fleet.providerKeys.pager.next') }}</Button>
      </div>
    </template>
  </section>
</template>
