<script setup lang="ts">
import * as z from 'zod'
import { extractApiError } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'
import { useLocalDates } from '~/lib/local-dates'

interface KnowledgeRepoState {
  repoId: string
  owner: string
  name: string
  status: string
  indexedSha: string | null
  fileCount: number
  chunkCount: number
  unembeddedCount: number
  skippedCount: number
  lastError: string | null
  finishedAt: string | null
}

interface KnowledgeState {
  enabled: boolean
  repos: KnowledgeRepoState[]
  patterns: string[]
  customPatterns: boolean
  defaultPatterns: string[]
}

const props = defineProps<{ slug: string }>()

const { $api } = useApi()
const i18n = useI18n()
const { t } = i18n
const dates = useLocalDates(i18n)
const toast = useAppToast()

// Permissions P1 US-007: editing the document patterns needs `fleet.knowledge.patterns.update` and
// re-indexing a repository needs `fleet.knowledge.repo.reindex`, both in this project. A pending or
// failed fetch leaves the keys absent, so the editor is read-only and no button renders.
const { permissions } = useProjectPermissions(props.slug)
const canEditPatterns = computed(() => permissions.value.has('fleet.knowledge.patterns.update'))
const canReindex = computed(() => permissions.value.has('fleet.knowledge.repo.reindex'))
// Reading the index itself needs `fleet.knowledge.read` on the project the card is showing. A viewer
// without it gets a notice instead of a request the API would refuse and a retry that cannot succeed.
const readPermissions = useProjectPermissionsFor(() => props.slug)
const canRead = computed(() => readPermissions.permissions.value.has('fleet.knowledge.read'))
// Top-level aliases: the template unwraps a ref bound at the top of setup, but a ref reached through
// an object (`readPermissions.pending`) would render as the Ref itself and always be truthy.
const readPending = readPermissions.pending
const readError = readPermissions.error
/**
 * A failed permission lookup is not a denial: the keys are unknown, so the viewer may hold
 * `fleet.knowledge.read`. Saying "you do not have permission" there is a claim the card cannot make,
 * and it would leave no way to try again — so the failure gets its own retryable notice.
 */
const readFailed = computed(() => !readPending.value && readError.value !== null)

/** Re-read the keys; a granted answer opens the gate and the watch below runs the knowledge read. */
async function retryPermissions(): Promise<void> {
  await readPermissions.refresh()
}

/** The API's pattern limits (US-002); the messages are i18n keys, resolved where they are shown. */
const MAX_PATTERNS = 50
const patternsSchema = z.object({
  patterns: z
    .array(z.string().endsWith('.md', { message: 'knowledge.patterns.errorMarkdown' }))
    .min(1, { message: 'knowledge.patterns.errorCount' })
    .max(MAX_PATTERNS, { message: 'knowledge.patterns.errorCount' }),
})

const state = ref<KnowledgeState | null>(null)
const loading = ref(true)
const failed = ref(false)
const patternsText = ref('')
const patternsError = ref<string | null>(null)
const saving = ref(false)
const reindexing = ref<string | null>(null)

async function load(): Promise<void> {
  // The notice replaces the card for a viewer without the key; a stray call must not send the read.
  if (!canRead.value) return
  try {
    const next = await $api.get(apiPath`/projects/${props.slug}/knowledge/repos`) as KnowledgeState
    state.value = next
    patternsText.value = next.patterns.join('\n')
    failed.value = false
  } catch {
    failed.value = true
  } finally {
    loading.value = false
  }
}

async function retry(): Promise<void> {
  loading.value = true
  await load()
}

// The read waits for the permission answer (the keys fail closed while they are being read) and runs
// again for a new slug, which a reused page can show without remounting the card.
watch([() => props.slug, canRead, readPending], ([, allowed, pending], previous) => {
  if (pending || !allowed) return
  if (previous && previous[0] !== props.slug) loading.value = true
  void load()
}, { immediate: true })

async function reindex(repoId: string): Promise<void> {
  // The button only renders with the key; a stray call must not send a request the API will refuse.
  if (!canReindex.value) return
  reindexing.value = repoId
  try {
    await $api.post(apiPath`/projects/${props.slug}/knowledge/repos/${repoId}/reindex`)
    toast.success(t('knowledge.reindex.queued'))
    await load()
  } catch (err) {
    toast.error(extractApiError(err))
  } finally {
    reindexing.value = null
  }
}

async function putPatterns(patterns: string[] | null, successKey: string): Promise<void> {
  saving.value = true
  try {
    await $api.put(apiPath`/projects/${props.slug}/knowledge/patterns`, { patterns })
    toast.success(t(successKey))
    await load()
  } catch (err) {
    toast.error(extractApiError(err))
  } finally {
    saving.value = false
  }
}

async function savePatterns(): Promise<void> {
  // The save button only renders with the key; a stray form submit must not send the PUT.
  if (!canEditPatterns.value) return
  const lines = patternsText.value.split('\n').map((line) => line.trim()).filter((line) => line !== '')
  const parsed = patternsSchema.safeParse({ patterns: lines })
  if (!parsed.success) {
    patternsError.value = parsed.error.issues[0].message
    return
  }
  patternsError.value = null
  await putPatterns(parsed.data.patterns, 'knowledge.patterns.saved')
}

async function resetPatterns(): Promise<void> {
  if (!canEditPatterns.value) return
  patternsError.value = null
  await putPatterns(null, 'knowledge.patterns.reset')
}

const shortSha = (sha: string | null): string => (sha ? sha.slice(0, 7) : '')
</script>

<template>
  <div class="space-y-6">
    <LoadingState v-if="readPending" />
    <div
      v-else-if="readFailed"
      data-testid="knowledge-permission-failed"
      class="rounded-md border border-border bg-muted p-3 text-sm text-muted-foreground"
    >
      <p>{{ t('knowledge.permissionFailed') }}</p>
      <Button type="button" variant="outline" size="sm" data-testid="knowledge-permission-retry" class="mt-2" @click="retryPermissions">
        {{ t('common.retry') }}
      </Button>
    </div>
    <p
      v-else-if="!canRead"
      data-testid="knowledge-no-permission"
      class="rounded-md border border-border bg-muted p-3 text-sm text-muted-foreground"
    >
      {{ t('knowledge.noPermission') }}
    </p>
    <LoadingState v-else-if="loading" />
    <ErrorState v-else-if="failed || !state" @retry="retry" />

    <template v-else>
      <p
        v-if="!state.enabled"
        data-testid="knowledge-disabled"
        class="rounded-md border border-border bg-muted p-3 text-sm text-muted-foreground"
      >
        {{ t('knowledge.disabled') }}
      </p>

      <div class="space-y-3">
        <h3 class="text-sm font-medium">{{ t('knowledge.repos.title') }}</h3>
        <p v-if="state.repos.length === 0" class="text-sm text-muted-foreground">{{ t('knowledge.repos.empty') }}</p>
        <div
          v-for="repo in state.repos"
          :key="repo.repoId"
          :data-testid="`knowledge-repo-${repo.repoId}`"
          class="rounded-md border border-border p-4 space-y-2"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <span class="font-medium">{{ repo.owner }}/{{ repo.name }}</span>
              <Badge variant="outline">{{ repo.status }}</Badge>
              <code v-if="repo.indexedSha" class="text-xs text-muted-foreground">{{ shortSha(repo.indexedSha) }}</code>
            </div>
            <Button
              v-if="canReindex && state.enabled"
              type="button"
              variant="outline"
              size="sm"
              :data-testid="`knowledge-reindex-${repo.repoId}`"
              :disabled="reindexing === repo.repoId"
              @click="reindex(repo.repoId)"
            >
              {{ t('knowledge.reindex.action') }}
            </Button>
          </div>
          <p class="text-xs text-muted-foreground">
            {{ t('knowledge.repos.files') }}: {{ repo.fileCount }} ·
            {{ t('knowledge.repos.chunks') }}: {{ repo.chunkCount }} ·
            {{ t('knowledge.repos.unembedded') }}: {{ repo.unembeddedCount }} ·
            {{ t('knowledge.repos.skipped') }}: {{ repo.skippedCount }}
          </p>
          <p v-if="repo.finishedAt" class="text-xs text-muted-foreground">
            {{ t('knowledge.repos.finishedAt') }}: <time :datetime="repo.finishedAt">{{ dates.dateTime(repo.finishedAt) }}</time>
          </p>
          <p v-if="repo.lastError" class="text-xs text-status-rejected">
            {{ t('knowledge.repos.lastError') }}: {{ repo.lastError }}
          </p>
        </div>
      </div>

      <form class="space-y-2" @submit.prevent="savePatterns">
        <FormLabel for="knowledge-patterns-input">{{ t('knowledge.patterns.title') }}</FormLabel>
        <p id="knowledge-patterns-guidance" class="text-xs text-muted-foreground">
          {{ t(state.customPatterns ? 'knowledge.patterns.custom' : 'knowledge.patterns.default') }}
          {{ t('knowledge.patterns.hint') }}
        </p>
        <Textarea
          v-model="patternsText"
          id="knowledge-patterns-input"
          aria-describedby="knowledge-patterns-guidance"
          data-testid="knowledge-patterns"
          :readonly="!canEditPatterns"
          rows="6"
        />
        <p v-if="patternsError" data-testid="knowledge-patterns-error" class="text-xs text-status-rejected">
          {{ t(patternsError) }}
        </p>
        <div v-if="canEditPatterns" class="flex flex-wrap gap-3">
          <Button type="submit" data-testid="knowledge-patterns-save" :disabled="saving">
            {{ saving ? t('common.loading') : t('knowledge.patterns.save') }}
          </Button>
          <Button
            type="button"
            variant="outline"
            data-testid="knowledge-patterns-reset"
            :disabled="saving"
            @click="resetPatterns"
          >
            {{ t('knowledge.patterns.resetAction') }}
          </Button>
        </div>
      </form>
    </template>
  </div>
</template>
