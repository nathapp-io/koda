<template>
  <Dialog :open="open" @update:open="$emit('update:open', $event)">
    <!-- A listing can hold hundreds of repos: the dialog is bounded to the viewport and scrolls, so
         the project/provider controls above and the submit button below stay reachable. -->
    <DialogContent class="max-h-[90vh] overflow-y-auto sm:max-w-[500px]" data-testid="fleet-repo-dialog">
      <DialogHeader>
        <DialogTitle>{{ t('fleet.repos.form.title') }}</DialogTitle>
      </DialogHeader>
      <p class="text-sm text-muted-foreground">{{ t('fleet.repos.form.hint') }}</p>

      <form ref="formRef" class="space-y-4" @submit="onSubmit">
        <!-- A fixed project (the project Repositories page) leaves no choice to make. -->
        <FormField v-if="!projectSlug" v-slot="{ componentField }" name="projectSlug">
          <FormItem>
            <FormLabel>{{ t('fleet.repos.form.project') }}</FormLabel>
            <FormControl>
              <FleetNativeSelect v-bind="componentField" :options="projectOptions" :placeholder="t('fleet.repos.form.projectPlaceholder')" testid="fleet-repo-project" />
            </FormControl>
            <FormMessage />
          </FormItem>
        </FormField>

        <FormField v-slot="{ componentField }" name="provider">
          <FormItem>
            <FormLabel>{{ t('fleet.repos.form.provider') }}</FormLabel>
            <FormControl>
              <FleetNativeSelect v-bind="componentField" :options="providerOptions" testid="fleet-repo-provider" />
            </FormControl>
            <FormMessage />
          </FormItem>
        </FormField>

        <!-- GitHub: the picker replaces the typed owner and name, and the loading line replaces both. -->
        <p v-if="pickerLoading" class="text-sm text-muted-foreground" data-testid="fleet-repo-picker-loading">
          {{ t('fleet.repos.picker.loading') }}
        </p>

        <FormField v-else-if="pickerShown" name="owner">
          <div class="space-y-2">
            <RepoPicker
              :listing="availableRepos.listing.value as FleetAvailableRepos"
              :selected="selectedRepo"
              @select="pickRepo"
              @refresh="availableRepos.load({ refresh: true })"
              @manual="manualEntry()"
            />
            <FormMessage />
          </div>
        </FormField>

        <p v-if="listingUnavailable" class="text-sm text-muted-foreground" data-testid="fleet-repo-picker-unavailable">
          {{ t('fleet.repos.picker.unavailable') }}
        </p>

        <template v-if="typedEntry">
          <FormField v-slot="{ componentField }" name="owner">
            <FormItem>
              <FormLabel>{{ t('fleet.repos.form.owner') }}</FormLabel>
              <FormControl><Input v-bind="componentField" data-testid="fleet-repo-owner" /></FormControl>
              <FormMessage />
            </FormItem>
          </FormField>

          <FormField v-slot="{ componentField }" name="name">
            <FormItem>
              <FormLabel>{{ t('fleet.repos.form.name') }}</FormLabel>
              <FormControl><Input v-bind="componentField" data-testid="fleet-repo-name" /></FormControl>
              <FormMessage />
            </FormItem>
          </FormField>
        </template>

        <!-- GitLab registration only: the API refuses these fields on a GitHub body. -->
        <template v-if="formValues.provider === 'gitlab'">
          <FormField v-slot="{ componentField }" name="host">
            <FormItem>
              <FormLabel>{{ t('fleet.repos.gitlab.host') }}</FormLabel>
              <FormControl><Input v-bind="componentField" data-testid="fleet-repo-host" :placeholder="t('fleet.repos.gitlab.hostPlaceholder')" /></FormControl>
              <p class="text-xs text-muted-foreground">{{ t('fleet.repos.gitlab.hostHint') }}</p>
              <FormMessage />
            </FormItem>
          </FormField>

          <FormField v-slot="{ componentField }" name="readToken">
            <FormItem>
              <FormLabel>{{ t('fleet.repos.gitlab.readToken') }}</FormLabel>
              <FormControl><Input v-bind="componentField" type="password" autocomplete="off" /></FormControl>
              <p class="text-xs text-muted-foreground">{{ t('fleet.repos.gitlab.readTokenHint') }}</p>
              <FormMessage />
            </FormItem>
          </FormField>

          <FormField v-slot="{ componentField }" name="writeToken">
            <FormItem>
              <FormLabel>{{ t('fleet.repos.gitlab.writeToken') }}</FormLabel>
              <FormControl><Input v-bind="componentField" type="password" autocomplete="off" /></FormControl>
              <p class="text-xs text-muted-foreground">{{ t('fleet.repos.gitlab.writeTokenHint') }}</p>
              <FormMessage />
            </FormItem>
          </FormField>

          <FormField v-slot="{ componentField }" name="confirmBotAccount">
            <FormItem>
              <label class="flex items-center gap-2 text-sm" data-testid="fleet-repo-bot-label">
                <input
                  type="checkbox"
                  class="h-4 w-4"
                  data-testid="fleet-repo-bot"
                  :checked="Boolean(componentField.modelValue)"
                  @change="componentField['onUpdate:modelValue'](($event.target as HTMLInputElement).checked)"
                />
                <span>{{ t('fleet.repos.gitlab.confirmBot') }}</span>
              </label>
            </FormItem>
          </FormField>
        </template>

        <!-- A human-account write token: the repo was created, and the admin must read why it matters
             before the dialog goes away — closing here would discard the only copy of the warning. -->
        <div v-if="humanWarning" class="space-y-3 rounded-md border border-status-review bg-muted p-3" data-testid="fleet-repo-human-warning" role="alert">
          <p class="text-sm">{{ humanWarning }}</p>
          <div class="flex justify-end">
            <Button type="button" variant="outline" @click="close">{{ t('fleet.repos.gitlab.done') }}</Button>
          </div>
        </div>

        <div v-else class="flex justify-end gap-2">
          <Button type="button" variant="outline" @click="$emit('update:open', false)">{{ t('common.cancel') }}</Button>
          <Button type="submit" :disabled="isSubmitting">
            {{ isSubmitting ? t('fleet.repos.form.submitting') : t('fleet.repos.form.submit') }}
          </Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useForm } from 'vee-validate'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import * as z from 'zod'
import { extractApiError } from '~/composables/useApi'
import { useAvailableRepos } from '~/composables/useAvailableRepos'
import RepoPicker from '~/components/fleet/RepoPicker.vue'
import { focusFirstInvalid } from '~/lib/focus-target'
import { REPO_NAME_PATTERN, REPO_OWNER_PATTERN } from '~/lib/fleet-validation'
import type { ProjectOption } from '~/composables/useFleetRepos'
import type { FleetAvailableRepos, FleetRepo, NewFleetRepo } from '~/lib/fleet-types'

const props = defineProps<{ open: boolean; projects: ProjectOption[]; projectSlug?: string }>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
  (e: 'created', repo: FleetRepo): void
}>()

const { t } = useI18n()
const toast = useAppToast()
const { create } = useFleetRepos()
const formRef = ref<HTMLFormElement | null>(null)
/** US-003: the reachable-repo listing, read once per open (and again on Refresh). */
const availableRepos = useAvailableRepos()

const projectOptions = computed(() => props.projects.map((p) => ({ value: p.slug, label: `${p.name} (${p.slug})` })))
const providerOptions = computed(() => [
  { value: 'github', label: t('fleet.repos.provider.github') },
  { value: 'gitlab', label: t('fleet.repos.provider.gitlab') },
])

const formSchema = toTypedSchema(z.object({
  projectSlug: z.string().min(1, t('fleet.validation.required')),
  provider: z.enum(['github', 'gitlab']),
  /**
   * Where `owner` and `name` come from: the picker fills them for a GitHub repo, a person types them
   * otherwise. It is a form value (not a component flag) so the schema below stays the single
   * validator and `resetForm` restores it with the rest of the draft.
   */
  entry: z.enum(['picker', 'manual']),
  owner: z.string().trim(),
  name: z.string().trim(),
  host: z.string().trim(),
  readToken: z.string(),
  writeToken: z.string(),
  confirmBotAccount: z.boolean(),
}).superRefine((values, ctx) => {
  if (values.provider === 'github' && values.entry === 'picker') {
    // The picker only ever writes a listed pair, so a half-empty pair means nothing was chosen.
    if (values.owner === '' || values.name === '') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['owner'], message: t('fleet.repos.picker.required') })
    }
    return
  }
  // Typed entry (and every GitLab body) keeps the owner and name rules it always had.
  if (!REPO_OWNER_PATTERN.test(values.owner)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['owner'], message: t('fleet.validation.ownerInvalid') })
  if (!REPO_NAME_PATTERN.test(values.name)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['name'], message: t('fleet.validation.nameInvalid') })
  if (values.provider !== 'gitlab') return
  // The two GitLab tokens are required only when the form registers a GitLab repo; on GitHub the
  // fields do not exist at all, so their values are never read (AC-12 sends exactly four fields).
  if (!values.readToken.trim()) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['readToken'], message: t('fleet.repos.gitlab.tokensRequired') })
  if (!values.writeToken.trim()) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['writeToken'], message: t('fleet.repos.gitlab.tokensRequired') })
}))

const { handleSubmit, isSubmitting, resetForm, setFieldValue, values: formValues } = useForm({
  validationSchema: formSchema,
  initialValues: {
    // A fixed project has nothing to choose, and the schema's `min(1)` has to pass without a select.
    projectSlug: props.projectSlug ?? '',
    provider: 'github' as const,
    entry: 'picker' as const,
    owner: '',
    name: '',
    host: '',
    readToken: '',
    writeToken: '',
    confirmBotAccount: false,
  },
})

const humanWarning = ref('')
/** The admin chose to type the owner and name although a listing is available. */
const manualChoice = ref(false)

/** The `owner/name` the form holds, so the picker marks the row the submit will use. */
const selectedRepo = computed(() => formValues.owner !== '' && formValues.name !== ''
  ? `${formValues.owner}/${formValues.name}`
  : null)

/** The listing cannot be used: the request failed, or its body was not a listing. */
const listingUnavailable = computed(() => availableRepos.error.value !== null && formValues.provider === 'github')

/** GitLab always types its four fields; on GitHub only a deliberate or forced switch does. */
const typedEntry = computed(() => formValues.provider === 'gitlab' || formValues.entry === 'manual')

const pickerLoading = computed(() => formValues.provider === 'github' && formValues.entry === 'picker' && availableRepos.pending.value)

const pickerShown = computed(() => formValues.provider === 'github'
  && formValues.entry === 'picker'
  && !availableRepos.pending.value
  && availableRepos.listing.value !== null)

/**
 * Keeps the schema's `entry` in step with what is actually on screen: GitLab types its own fields, a
 * chosen manual entry types them, and an unusable listing falls back to typing so the manual owner
 * and name rules apply instead of "choose a repository".
 */
function syncEntry(): void {
  const entry = formValues.provider === 'gitlab' || manualChoice.value || availableRepos.error.value !== null
    ? 'manual'
    : 'picker'
  if (formValues.entry !== entry) setFieldValue('entry', entry, false)
}

watch([() => formValues.provider, manualChoice, availableRepos.error], syncEntry, { immediate: true })

function pickRepo(owner: string, name: string): void {
  // Written without validation: the pair came from the API and the schema re-checks it on submit.
  setFieldValue('owner', owner, false)
  setFieldValue('name', name, false)
}

function manualEntry(): void {
  manualChoice.value = true
  syncEntry()
}

function close(): void {
  emit('update:open', false)
}

// Closing discards the draft, like EnrollmentTokenDialog: an admin who cancels must not find their
// half-typed owner and the project they picked still filled in next time. The token values are part
// of that draft, so a reset also keeps raw tokens out of any state that outlives the dialog.
watch(() => props.open, (open) => {
  if (open) {
    // Opening again always reads the listing again, so a late answer to a closed dialog is never
    // shown: the loading line stands in front of the picker until the new answer lands.
    manualChoice.value = false
    void availableRepos.load()
    return
  }
  resetForm()
  humanWarning.value = ''
  manualChoice.value = false
  syncEntry()
}, { immediate: true })

/** The API runs the forge check before saving. A 409 (already registered) or a 422 arrives as the
 * API's translated message; a 422's message embeds the check reason as its raw code, which stays
 * raw here: parsing it out of the message is banned (.nax/rules/common.md, structured codes only). */
const onSubmit = handleSubmit(async (values) => {
  // The body is built per provider: GitHub sends exactly the four original fields (AC-12), GitLab
  // adds its own — with an empty host omitted (gitlab.com is the API default) and the checkbox
  // mapped to confirmBotAccount.
  const body: NewFleetRepo = values.provider === 'gitlab'
    ? {
        projectSlug: values.projectSlug,
        provider: values.provider,
        owner: values.owner,
        name: values.name,
        readToken: values.readToken.trim(),
        writeToken: values.writeToken.trim(),
        confirmBotAccount: values.confirmBotAccount === true,
        ...(values.host.trim() ? { host: values.host.trim() } : {}),
      }
    : { projectSlug: values.projectSlug, provider: values.provider, owner: values.owner, name: values.name }
  try {
    const repo = await create(body)
    toast.success(t('fleet.repos.toast.added'))
    emit('created', repo)
    if (repo.gitlab?.warnings.includes('write_token_human')) {
      humanWarning.value = t('fleet.repos.gitlab.humanWarning', { username: repo.gitlab.writeToken.username })
    } else {
      emit('update:open', false)
      resetForm()
    }
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  }
}, async () => {
  // The refusal is what renders aria-invalid and the messages, so wait for that update first.
  await nextTick()
  focusFirstInvalid(formRef.value)
})
</script>
