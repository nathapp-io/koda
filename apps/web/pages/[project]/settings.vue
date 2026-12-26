<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { ApiError, extractApiError } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'
import { useProjectRepoChoices } from '~/composables/useProjectRepoChoices'
import { pendingApproval } from '~/lib/approval-requests'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'
import SettingsDangerZoneCard from '~/components/SettingsDangerZoneCard.vue'
import SettingsWebCard from '~/components/SettingsWebCard.vue'
import SettingsDispatchCard from '~/components/SettingsDispatchCard.vue'
import SettingsMcpCard from '~/components/SettingsMcpCard.vue'
import SettingsSecretsCard from '~/components/SettingsSecretsCard.vue'
import { settingsTab } from '~/lib/settings-tabs'
import { mcpOAuthErrorKey, mcpOAuthOutcome, queryWithoutMcpOAuth } from '~/lib/mcp-oauth-callback'

definePageMeta({ layout: 'default' })

interface VcsConnection {
  provider: string
  repoOwner: string
  repoName: string
  syncMode: 'off' | 'polling' | 'webhook'
  pollingIntervalMs: number
  allowedAuthors: string[]
}

const route = useRoute()
const router = useRouter()
const slug = route.params.project as string

/**
 * pr-commands US-017 (PUBLISH-ENH-1), branch fix B4: the project PATCH that saves the switch requires
 * `project.update`, so the control is gated on that key — read from `useProjectPermissions(slug)`, never from a role
 * name, so a custom role that grants it works and a read-only member sees the stored value without being able to
 * change it. The gate only disables the control; an API refusal is still surfaced through `extractApiError`.
 */
const { permissions } = useProjectPermissions(slug)
const canUpdateProject = computed(() => permissions.value.has('project.update'))
// US-006: the Danger zone's delete follows the key the project DELETE route requires.
const canDeleteProject = computed(() => permissions.value.has('project.delete'))

// R3-46: the open tab lives in the URL (`?tab=members`), so a tab can be linked and survives a reload.
const activeTab = computed(() => settingsTab(route.query?.tab))
function onTabChange(value: string | number): void {
  const tab = settingsTab(value)
  void router.replace({ query: { ...(route.query ?? {}), tab: tab === 'project' ? undefined : tab } })
}
const { $api } = useApi()
const { t } = useI18n()
const toast = useAppToast()

/**
 * thread-mcp-oauth US-022: the MCP OAuth callback redirects back here with its outcome in the query
 * (`mcpOAuth`, plus `mcpOAuthError` / `mcpServer`), so the page acknowledges it once — one toast, then
 * the URL without those three params.
 *
 * It runs in `onMounted`, not in setup: a toast is a browser effect, so the server renders the page
 * from the query announcing nothing and the first client render does the acknowledging exactly once.
 * `route.query` is read here and never watched, which is what keeps the `replace` below from
 * re-entering this read and toasting again.
 *
 * Legacy callbacks target General. Open Tools for those and preserve other explicit tabs.
 */
onMounted(() => {
  const outcome = mcpOAuthOutcome(route.query)
  if (!outcome) return
  if (outcome.status === 'connected') {
    toast.success(t('projects.settings.mcp.oauth.connectedToast', { server: outcome.server ?? '' }))
  } else {
    toast.error(t(mcpOAuthErrorKey(outcome)))
  }
  const query = queryWithoutMcpOAuth(route.query)
  if (settingsTab(query.tab) === 'project') query.tab = 'tools'
  void router.replace({ query })
})

// The Secrets tab labels and offers this project's repos; they are read when that tab opens.
const { choices: secretRepos, pending: secretReposPending, failed: secretReposFailed, load: loadSecretRepos } = useProjectRepoChoices(slug)
// The repo list needs `fleet.repo.read`; without it a repo secret shows its repo id.
const canReadRepos = computed(() => permissions.value.has('fleet.repo.read'))
function loadSecretReposWhenOpen(): void {
  if (activeTab.value === 'secrets' && canReadRepos.value) void loadSecretRepos().catch((err: unknown) => toast.error(extractApiError(err)))
}
onMounted(loadSecretReposWhenOpen)
watch([activeTab, canReadRepos], loadSecretReposWhenOpen)

interface ProjectDetails {
  id: string
  name: string
  slug: string
  key: string
  description?: string | null
  webEnabled: boolean
  webSearchBackend: string | null
  webSearchBaseUrl: string | null
  /**
   * pr-commands US-011/US-017 (PUBLISH-ENH-1): whether a thread-opened PR links back to koda. The API always sends it;
   * optional here for a payload from an older API, which reads as the column's own default (`true`).
   */
  threadPrKodaLink?: boolean
  recommendedProfiles?: string[]
}

// Fetch existing VCS connection
const { data: connectionData, pending: loadingConnection, error: connectionError, refresh: refreshConnection } = useAsyncData(
  `vcs-connection-${slug}`,
  async () => {
    try {
      return await $api.get(apiPath`/projects/${slug}/vcs`) as VcsConnection
    } catch (error) {
      const fetchStatus = (error as { response?: { status?: number } }).response?.status
      const appCode = error instanceof ApiError ? error.code : undefined
      if (fetchStatus === 404 || appCode === 404) {
        return null
      }
      throw error
    }
  },
  { immediate: true }
)

const existingConnection = computed(() => connectionData.value ?? null)

const { data: projectData, pending: loadingProject, error: projectError, refresh: refreshProject } = useAsyncData(
  `project-${slug}`,
  () => $api.get(apiPath`/projects/${slug}`) as Promise<ProjectDetails>,
)

/**
 * pr-commands US-017 (PUBLISH-ENH-1): the project's "Link to koda in thread PRs" switch.
 *
 * The value is the loaded project's `threadPrKodaLink`, which is the column's own default (`true`) when an older API
 * did not send it. Changing the switch saves it straight away through the same project update call the details card
 * uses, then re-reads the project so the switch shows what was stored: a refused save toasts `extractApiError` and
 * leaves the switch on the server's answer instead of a value the browser invented.
 *
 * branch fix B5: that route is approval-gated, so a 202 answers with an `ApprovalRequestSummary` rather than a saved
 * project. Nothing has changed in that case — the switch stays on the stored value and the page says the change waits
 * for approval, naming the request, instead of toasting an update that did not happen.
 */
const threadPrKodaLink = computed(() => projectData.value?.threadPrKodaLink ?? true)
const savingThreadPrLink = ref(false)
const threadPrNotice = ref('')
async function onThreadPrKodaLinkChange(value: boolean): Promise<void> {
  if (savingThreadPrLink.value || !canUpdateProject.value || projectData.value === null || threadPrKodaLink.value === value) return
  savingThreadPrLink.value = true
  threadPrNotice.value = ''
  try {
    const result = await $api.patch<ProjectDetails | ApprovalRequestSummary>(apiPath`/projects/${slug}`, { threadPrKodaLink: value })
    if (pendingApproval(result, 'project.update')) {
      threadPrNotice.value = t('projects.settings.threadPrPending', { id: result.id })
      return
    }
    toast.success(t('projects.settings.updated'))
    await refreshProject()
  } catch (err) {
    toast.error(extractApiError(err))
  } finally {
    savingThreadPrLink.value = false
  }
}
</script>

<template>
  <div class="space-y-6">
    <PageHeader :title="t('projects.settings.title')" />

    <!-- Tabs Container -->
    <Tabs :model-value="activeTab" class="w-full" @update:model-value="onTabChange">
      <TabsList :aria-label="t('projects.settings.title')" class="flex h-auto w-full flex-wrap justify-start">
        <TabsTrigger value="project">
          {{ t('projects.settings.tab') }}
        </TabsTrigger>
        <TabsTrigger value="members">
          {{ t('projects.settings.tabs.members') }}
        </TabsTrigger>
        <TabsTrigger value="tools">
          {{ t('pageTabs.tools') }}
        </TabsTrigger>
        <TabsTrigger value="automation">
          {{ t('pageTabs.automation') }}
        </TabsTrigger>
        <TabsTrigger value="provider-keys">
          {{ t('projects.settings.tabs.providerKeys') }}
        </TabsTrigger>
        <TabsTrigger value="secrets">
          {{ t('secrets.tab') }}
        </TabsTrigger>
        <TabsTrigger value="memory">
          {{ t('projects.settings.tabs.memory') }}
        </TabsTrigger>
        <TabsTrigger value="vcs">
          {{ t('vcs.tab') }}
        </TabsTrigger>
        <TabsTrigger value="skills">
          {{ t('skills.project.tab') }}
        </TabsTrigger>
        <TabsTrigger value="knowledge">
          {{ t('knowledge.tab') }}
        </TabsTrigger>
      </TabsList>

      <TabsContent value="project" class="space-y-4">
        <div class="rounded-md border border-border p-6 space-y-6">
          <div>
            <h2 class="text-lg font-semibold">{{ t('projects.settings.detailsTitle') }}</h2>
            <p class="text-sm text-muted-foreground">{{ t('projects.settings.description') }}</p>
          </div>

          <LoadingState v-if="loadingProject" />
          <ErrorState v-else-if="projectError" @retry="refreshProject()" />

          <SettingsProjectCard
            v-else-if="projectData"
            :project="projectData"
            :can-update="canUpdateProject"
            @saved="refreshProject()"
          />
        </div>

        <SettingsDangerZoneCard v-if="projectData" :project="projectData" :can-delete="canDeleteProject" />
      </TabsContent>

      <!-- R3-46: members and invites -->
      <TabsContent value="members" class="space-y-4">
        <!-- The members panel needs the loaded project; its load state shows here as well as on General. -->
        <LoadingState v-if="loadingProject" />
        <ErrorState v-else-if="projectError" @retry="refreshProject()" />
        <!-- Permissions P1 US-013: the panel binds project roles, so it needs the project's id.
             Rendered only after the project loaded, so the id is never empty. -->
        <ProjectMembersPanel v-if="projectData" :slug="slug" :project-id="projectData.id" />

        <ProjectInvitesPanel :slug="slug" @member-added="refreshProject()" />
      </TabsContent>

      <TabsContent value="tools" class="space-y-4">
        <LoadingState v-if="loadingProject" />
        <ErrorState v-else-if="projectError" @retry="refreshProject()" />
        <SettingsWebCard
          v-if="projectData"
          :project="projectData"
          @saved="refreshProject()"
        />
        <SettingsMcpCard v-if="projectData" :slug="slug" />
      </TabsContent>

      <TabsContent value="automation" class="space-y-4">
        <LoadingState v-if="loadingProject" />
        <ErrorState v-else-if="projectError" @retry="refreshProject()" />
        <SettingsDispatchCard
          v-if="projectData"
          :project="projectData"
          @saved="refreshProject()"
        />
        <!-- pr-commands US-017 (PUBLISH-ENH-1): whether a thread's PR body links back to koda. -->
        <div v-if="projectData" class="rounded-md border border-border p-6 space-y-4">
          <div>
            <h2 class="text-lg font-semibold">{{ t('projects.settings.threadPrTitle') }}</h2>
            <p class="text-sm text-muted-foreground">{{ t('projects.settings.threadPrHint') }}</p>
          </div>
          <div class="flex items-center gap-2">
            <Switch
              id="project-thread-pr-koda-link"
              data-testid="project-thread-pr-koda-link"
              :checked="threadPrKodaLink"
              :disabled="savingThreadPrLink || !canUpdateProject"
              @update:checked="onThreadPrKodaLinkChange"
            />
            <Label for="project-thread-pr-koda-link">{{ t('projects.settings.threadPrLabel') }}</Label>
          </div>
          <!-- branch fix B4: the switch needs project.update; a viewer without it still reads the stored value. -->
          <p v-if="!canUpdateProject" class="text-xs text-muted-foreground" data-testid="project-thread-pr-read-only">
            {{ t('projects.settings.threadPrReadOnly') }}
          </p>
          <!-- branch fix B5: an approval-gated save stored nothing, so the page says so and names the request. -->
          <p
            v-if="threadPrNotice"
            class="text-xs text-muted-foreground"
            role="status"
            data-testid="project-thread-pr-pending"
          >
            {{ threadPrNotice }}
          </p>
        </div>
      </TabsContent>

      <TabsContent value="provider-keys" class="space-y-4">
        <SettingsProviderKeysCard :slug="slug" />
      </TabsContent>

      <TabsContent value="secrets" class="space-y-4">
        <SettingsSecretsCard :scope="{ kind: 'project', slug }" :repos="secretRepos" :repos-pending="secretReposPending" :repos-failed="secretReposFailed" />
      </TabsContent>

      <TabsContent value="memory" class="space-y-4">
        <div class="rounded-md border border-border p-6 space-y-6">
          <SettingsMemoryCard :slug="slug" />
        </div>
      </TabsContent>

      <!-- VCS Integration Tab -->
      <TabsContent value="vcs" class="space-y-4">
        <div class="rounded-md border border-border p-6 space-y-6">
          <div>
            <h2 class="text-lg font-semibold">{{ t('vcs.title') }}</h2>
            <p class="text-sm text-muted-foreground">{{ t('vcs.description') }}</p>
          </div>

          <LoadingState v-if="loadingConnection" />
          <ErrorState v-else-if="connectionError" @retry="refreshConnection()" />

          <div v-else class="space-y-6">
            <SettingsVcsCard
              :connection="existingConnection"
              @changed="refreshConnection()"
            />
          </div>
        </div>
      </TabsContent>

      <!-- Skills Tab: project admins enable catalog skills for this project -->
      <TabsContent value="skills" class="space-y-4">
        <ProjectSkillsPanel :slug="slug" />
      </TabsContent>

      <!-- Knowledge Tab: repository index state, re-index and corpus patterns -->
      <TabsContent value="knowledge" class="space-y-4">
        <div class="rounded-md border border-border p-6 space-y-6">
          <div>
            <h2 class="text-lg font-semibold">{{ t('knowledge.title') }}</h2>
            <p class="text-sm text-muted-foreground">{{ t('knowledge.description') }}</p>
          </div>
          <SettingsKnowledgeCard :slug="slug" />
        </div>
      </TabsContent>
    </Tabs>
  </div>
</template>
