<script setup lang="ts">
import { computed, ref } from 'vue'
import type { FleetAvailableInstallation, FleetAvailableRepo, FleetAvailableRepos } from '~/lib/fleet-types'

/**
 * US-003: the add-repo dialog's repository picker, for GitHub.
 *
 * It renders what US-002 answered — every installation as a group, every repo as a choice — and adds
 * only what a person needs on top: a list filter (a local `ref`, deliberately not a form field, so it
 * is outside the zod schema), the private tag, the "already registered" mark and the two ways out
 * (Refresh, and typing the owner and name instead). Nothing here decides a repo is reachable or not:
 * a registered row comes disabled from the API's own answer.
 */
const props = defineProps<{
  listing: FleetAvailableRepos
  /** The `owner/name` the form holds, so the chosen row reads as selected. */
  selected: string | null
}>()

const emit = defineEmits<{
  select: [owner: string, name: string]
  refresh: []
  manual: []
}>()

const { t } = useI18n()
const query = ref('')

const label = (repo: FleetAvailableRepo): string => `${repo.owner}/${repo.name}`

/** One group per account, filtered by the search text; an account with no match drops out. */
const groups = computed<{ account: string; repos: FleetAvailableRepo[] }[]>(() => {
  const needle = query.value.trim().toLowerCase()
  return props.listing.accounts.map((account: FleetAvailableInstallation) => ({
    account: account.account,
    repos: needle === ''
      ? account.repos
      : account.repos.filter((repo) => label(repo).toLowerCase().includes(needle)),
  })).filter((group) => group.repos.length > 0)
})

/** Across every account: an empty listing is a fact about the App, not about one installation. */
const repoCount = computed(() => props.listing.accounts.reduce((total, account) => total + account.repos.length, 0))
const unavailableInstallations = computed(() => props.listing.accounts.filter(account => typeof account.error === 'string' && account.error.length > 0))

function choose(repo: FleetAvailableRepo): void {
  if (repo.registered !== null) return
  emit('select', repo.owner, repo.name)
}
</script>

<template>
  <div class="space-y-3" data-testid="fleet-repo-picker">
    <div class="flex items-center gap-2">
      <Input
        v-model="query"
        type="search"
        autocomplete="off"
        :placeholder="t('fleet.repos.picker.search')"
        :aria-label="t('fleet.repos.picker.search')"
        data-testid="fleet-repo-picker-search"
      />
      <Button type="button" variant="outline" data-testid="fleet-repo-picker-refresh" @click="emit('refresh')">
        {{ t('fleet.repos.picker.refresh') }}
      </Button>
    </div>

    <p v-if="listing.truncated" class="text-xs text-muted-foreground" data-testid="fleet-repo-picker-truncated">
      {{ t('fleet.repos.picker.truncated') }}
    </p>

    <p
      v-for="account in unavailableInstallations"
      :key="account.installationId"
      class="text-sm text-muted-foreground"
      data-testid="fleet-repo-picker-installation-error"
    >{{ t('fleet.repos.picker.installationUnavailable', { account: account.account }) }}</p>

    <template v-if="repoCount === 0">
      <p class="text-sm text-muted-foreground" data-testid="fleet-repo-picker-empty">{{ t('fleet.repos.picker.empty') }}</p>
      <a
        v-if="listing.installUrl !== null"
        :href="listing.installUrl"
        target="_blank"
        rel="noopener noreferrer"
        class="text-sm underline underline-offset-2"
        data-testid="fleet-repo-picker-install"
      >{{ t('fleet.repos.picker.install') }}</a>
    </template>

    <!-- The list is the only part that grows with the installation; bounding it keeps the search box,
         the truncation note and the manual-entry link in place while an org-sized listing scrolls. -->
    <div v-if="groups.length > 0" class="max-h-[45vh] space-y-3 overflow-y-auto pr-1" data-testid="fleet-repo-picker-list">
      <div v-for="group in groups" :key="group.account" class="space-y-1">
        <p class="text-xs font-medium text-muted-foreground" data-testid="fleet-repo-picker-group">
          {{ group.account }}
        </p>
        <Button
          v-for="repo in group.repos"
          :key="label(repo)"
          type="button"
          variant="ghost"
          class="w-full justify-start gap-2"
          :disabled="repo.registered !== null"
          data-testid="fleet-repo-picker-option"
          :data-repo="label(repo)"
          :data-selected="selected === label(repo) ? 'true' : null"
          :aria-pressed="selected === label(repo)"
          @click="choose(repo)"
        >
          <span class="font-mono">{{ label(repo) }}</span>
          <span v-if="repo.private" class="rounded border border-border px-1 text-xs text-muted-foreground">
            {{ t('fleet.repos.picker.private') }}
          </span>
          <span v-if="repo.registered" class="text-xs text-muted-foreground">
            {{ t('fleet.repos.picker.registeredIn', { project: repo.registered.projectName }) }}
          </span>
        </Button>
      </div>
    </div>

    <Button type="button" variant="link" class="px-0" data-testid="fleet-repo-picker-manual" @click="emit('manual')">
      {{ t('fleet.repos.picker.manual') }}
    </Button>
  </div>
</template>
