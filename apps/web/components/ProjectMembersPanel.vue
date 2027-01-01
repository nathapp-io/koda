<script setup lang="ts">
import { FILTER_CONTROL_CLASS } from '~/lib/form-control'
/**
 * Permissions P1 US-013: the project's members, users and agents in one list with role chips.
 *
 * One row per principal from `GET /projects/:slug/members?principals=all`, one chip per role that
 * principal holds in this project (`roleName`, straight from the API) and the binding writes beside
 * it. Every chip is a role binding with a string `id` (Permissions P1 US-011), so every chip and
 * every row can be removed.
 *
 * Writes go through the API's own routes — the member add for a user by email, `POST`/`DELETE
 * /role-bindings` for everything else — and the panel never restates a server rule: a refusal is
 * toasted with `extractApiError` and the last loaded rows stay on screen.
 *
 * Gates read the project key set, never a role name: the add-user form needs `member.add`, and the
 * agent picker, the chip add/remove and the row removal need `role.binding.manage`. The caller's own
 * row and a disabled account's row are read-only, because the API refuses both.
 */
import { X } from 'lucide-vue-next'
import { extractApiError } from '~/composables/useApi'
import { useMemberSuggestions } from '~/composables/useMemberSuggestions'
import type { MemberBinding, ProjectPrincipalRow } from '~/composables/useProjectMembers'

interface AgentChoice {
  id: string
  slug: string
  name: string
}

const props = defineProps<{ slug: string; projectId: string }>()

const { t } = useI18n()
const { confirm } = useConfirm()
const toast = useAppToast()
const { $api } = useApi()
const { user } = useAuth()
const { permissions } = useProjectPermissions(props.slug)
const { members, total, hasNext, load, reload, loadMore, add } = useProjectMembers(props.slug)
const { roles, load: loadRoles } = useProjectRoles(props.slug)
const { create: createBinding, remove: removeBinding } = useRoleBindings()

const loading = ref(true)
/**
 * US-005 / finding 13-03: `useProjectMembers` exposes no error state, so the panel records whether a
 * membership read ever answered. Only a successful answer may claim a count or "No members yet" — a
 * refused or failed read is its own state, with a Retry.
 */
const membersRead = ref(false)
const newEmail = ref('')
/**
 * UX round 4 US-004: accounts whose address contains what is typed, minus the people already
 * listed here. The composable is imported explicitly (the test harness resolves a closed list of
 * auto-imports), and the field keeps taking any typed address without it.
 */
const {
  suggestions: memberSuggestions,
  search: searchMembers,
} = useMemberSuggestions(() =>
  members.value.map((row) => row.email).filter((email): email is string => email !== null))
watch(newEmail, (value) => { searchMembers(value) })
const newRoleKey = ref('')
const addingMember = ref(false)
const agentChoices = ref<AgentChoice[]>([])
/** True once the agent picker has answered, so "every agent is listed" is not claimed too early. */
const agentsLoaded = ref(false)
const agentId = ref('')
const agentRoleKey = ref('')
const addingAgent = ref(false)
/** The role picked in a row's "add role" select, per row; one map keeps the select controlled. */
const rowRoleKey = ref<Record<string, string>>({})
/** The row whose write is in flight, so a second click cannot send a second request. */
const busyRow = ref<string | null>(null)

const canAddMember = computed(() => permissions.value.has('member.add'))
const canManageBindings = computed(() => permissions.value.has('role.binding.manage'))

const rowKey = (row: ProjectPrincipalRow): string => `${row.principalType}:${row.principalId}`
const displayName = (row: ProjectPrincipalRow): string =>
  row.name || row.email || row.agentSlug || ''

/** The caller's own account: the API refuses self-binding, so the row offers no write. */
function isSelf(row: ProjectPrincipalRow): boolean {
  const me = user.value?.id ?? null
  return row.principalType === 'USER' && me !== null && row.userId === me
}

function canEditRow(row: ProjectPrincipalRow): boolean {
  return canManageBindings.value && !row.disabled && !isSelf(row)
}

/** The roles this row does not hold yet: what its "add role" select may offer. */
function rowRoles(row: ProjectPrincipalRow) {
  const held = new Set(row.bindings.map((binding) => binding.roleKey))
  return roles.value.filter((role) => !held.has(role.key))
}

/** The agents this project does not list yet, by id; a listed slug excludes the agent too. */
const offerableAgents = computed(() => {
  const listedIds = new Set(members.value.filter((row) => row.principalType === 'AGENT').map((row) => row.principalId))
  const listedSlugs = new Set(members.value.map((row) => row.agentSlug).filter((slug): slug is string => slug !== null))
  return agentChoices.value.filter((agent) => !listedIds.has(agent.id) && !listedSlugs.has(agent.slug))
})

/**
 * US-005 / finding 13-01: "no agent exists" and "every agent is already a member" are different
 * facts. Only a successful catalog read may claim either, and an empty catalog is never read as
 * everything already being assigned.
 */
const noAgentsExist = computed(() => agentsLoaded.value && agentChoices.value.length === 0)
const allAgentsAssigned = computed(() =>
  agentsLoaded.value && agentChoices.value.length > 0 && offerableAgents.value.length === 0)

async function run(action: () => Promise<unknown>, successKey?: string): Promise<boolean> {
  try {
    await action()
    if (successKey) toast.success(t(successKey))
    return true
  }
  catch (err: unknown) {
    toast.error(extractApiError(err))
    return false
  }
}

/**
 * `GET /agents` minus the agents already listed here. A failed read empties the picker, loudly, and
 * answers false so the caller may offer to retry it.
 */
async function loadAgentChoices(): Promise<boolean> {
  try {
    const res = await $api.get<AgentChoice[]>('/agents')
    agentChoices.value = Array.isArray(res)
      ? res.filter((agent) => typeof agent?.id === 'string' && typeof agent.name === 'string')
      : []
    // Only a successful read may claim "every agent is already a member".
    agentsLoaded.value = true
    return true
  }
  catch (err: unknown) {
    agentChoices.value = []
    toast.error(extractApiError(err))
    return false
  }
}

/**
 * The agent candidates, fetched at most once. The gate below can open more than once (a re-resolved
 * key set), and a page reload is not a reason to ask again.
 */
let agentChoicesRequested = false
async function ensureAgentChoices(): Promise<void> {
  if (agentChoicesRequested) return
  agentChoicesRequested = true
  if (!(await loadAgentChoices())) agentChoicesRequested = false
}

/**
 * The project key set arrives asynchronously: `useProjectPermissions` reads `/me/permissions` in an
 * async data fetch, which on a client navigation resolves after the members and roles pages. The
 * picker is therefore fetched when the gate opens, not once at mount — otherwise the form would
 * appear with an empty, permanently unusable select.
 */
watch(canManageBindings, (allowed) => {
  if (allowed) void ensureAgentChoices()
}, { immediate: true })

async function onAddMember(): Promise<void> {
  const email = newEmail.value.trim()
  const roleKey = newRoleKey.value
  if (!email || !roleKey || addingMember.value) return
  addingMember.value = true
  try {
    await add(email, roleKey)
    newEmail.value = ''
    toast.success(t('projects.members.toast.added'))
  }
  catch (err: unknown) {
    // The form keeps what was typed so the caller can correct it and retry.
    toast.error(extractApiError(err))
  }
  finally {
    addingMember.value = false
  }
}

async function onAddAgent(): Promise<void> {
  const principalId = agentId.value
  const roleKey = agentRoleKey.value
  if (!principalId || !roleKey || addingAgent.value) return
  addingAgent.value = true
  try {
    await createBinding({ principalType: 'AGENT', principalId, roleKey, projectId: props.projectId })
    agentId.value = ''
    toast.success(t('projects.members.toast.agentAdded'))
    // The new agent's chips are the server's answer, so the list is re-read rather than guessed.
    await run(reload)
  }
  catch (err: unknown) {
    toast.error(extractApiError(err))
  }
  finally {
    addingAgent.value = false
  }
}

async function onAddChip(row: ProjectPrincipalRow): Promise<void> {
  const key = rowKey(row)
  const roleKey = rowRoleKey.value[key]
  if (!roleKey || busyRow.value !== null) return
  busyRow.value = key
  try {
    await createBinding({ principalType: row.principalType, principalId: row.principalId, roleKey, projectId: props.projectId })
    rowRoleKey.value = { ...rowRoleKey.value, [key]: '' }
    toast.success(t('projects.members.toast.roleAdded'))
    await run(reload)
  }
  catch (err: unknown) {
    toast.error(extractApiError(err))
  }
  finally {
    busyRow.value = null
  }
}

async function onRemoveChip(row: ProjectPrincipalRow, binding: MemberBinding): Promise<void> {
  if (busyRow.value !== null) return
  if (!(await confirm({
    title: t('projects.members.removeRoleConfirm', { role: binding.roleName, name: displayName(row) }),
    body: t('projects.members.removeRoleConfirmBody'),
    confirmLabel: t('projects.members.remove'),
    destructive: true,
  }))) return
  if (busyRow.value !== null) return
  busyRow.value = rowKey(row)
  try {
    await removeBinding(binding.id)
    toast.success(t('projects.members.toast.roleRemoved'))
    // The chip that goes is not always the only change: a binding-only principal loses its row with
    // its last binding. Only the server's answer says which, so the list is re-read rather than
    // patched, exactly as a row removal does.
    await run(reload)
  }
  catch (err: unknown) {
    toast.error(extractApiError(err))
  }
  finally {
    busyRow.value = null
  }
}

/**
 * Remove a principal by deleting each binding it holds in this project, then re-reading the list.
 * Every binding is a real row with a string id (Permissions P1 US-011), so nothing is skipped. A
 * refused delete stops the loop and still reloads, so what is on screen is what the server now holds.
 */
async function onRemoveRow(row: ProjectPrincipalRow): Promise<void> {
  const ids = row.bindings.map((binding) => binding.id)
  if (ids.length === 0 || busyRow.value !== null) return
  const key = rowKey(row)
  if (!(await confirm({
    title: t('projects.members.removeConfirm', { name: displayName(row) }),
    body: t('projects.members.removeConfirmBody'),
    confirmLabel: t('projects.members.remove'),
    destructive: true,
  }))) return
  busyRow.value = key
  let failure: unknown = null
  try {
    for (const id of ids) {
      try {
        await removeBinding(id)
      }
      catch (err: unknown) {
        failure = err
        break
      }
    }
  }
  finally {
    busyRow.value = null
  }
  if (failure) toast.error(extractApiError(failure))
  else toast.success(t('projects.members.toast.removed'))
  await run(reload)
}

/**
 * US-005 / finding 13-03: reads the membership list and records whether it answered. A refused or
 * failed read leaves the panel saying so, with this same call behind its Retry.
 */
async function readMembers(): Promise<void> {
  loading.value = true
  membersRead.value = await run(load)
  loading.value = false
}

onMounted(async () => {
  await readMembers()
  await run(loadRoles)
})
</script>

<template>
  <div class="rounded-md border border-border p-6 space-y-4">
    <div>
      <h2 class="text-lg font-semibold">
        {{ t('projects.members.title') }} <span v-if="membersRead" class="text-sm text-muted-foreground" data-testid="members-count">({{ total }})</span>
      </h2>
      <p class="text-sm text-muted-foreground">{{ t('projects.members.subtitle') }}</p>
    </div>

    <form v-if="canAddMember" data-testid="member-add-form" class="flex flex-wrap gap-2" @submit.prevent="onAddMember">
      <div class="flex flex-col gap-1">
        <label for="member-add-email" class="text-sm font-medium">{{ t('projects.members.addEmailLabel') }}</label>
        <Input
          id="member-add-email"
          v-model="newEmail"
          list="member-add-suggestions"
          data-testid="member-add-email"
          type="email"
          class="max-w-xs"
          :placeholder="t('projects.members.addEmail')"
        />
        <datalist id="member-add-suggestions" data-testid="member-add-suggestions">
          <option v-for="suggestion in memberSuggestions" :key="suggestion.email" :value="suggestion.email">{{ suggestion.name }}</option>
        </datalist>
      </div>
      <select
        data-testid="member-add-role"
        :aria-label="t('projects.members.roleLabel')"
        :value="newRoleKey"
        :class="FILTER_CONTROL_CLASS"
        @change="newRoleKey = ($event.target as HTMLSelectElement).value"
        @update:model-value="newRoleKey = $event as string"
      >
        <option value="">{{ t('projects.members.selectRole') }}</option>
        <option v-for="role in roles" :key="role.id" :value="role.key">{{ role.name }}</option>
      </select>
      <Button type="submit" data-testid="member-add-submit" :disabled="addingMember || !newRoleKey">
        {{ addingMember ? t('common.loading') : t('projects.members.add') }}
      </Button>
    </form>

    <form v-if="canManageBindings && offerableAgents.length > 0" data-testid="agent-add-form" class="flex flex-wrap gap-2" @submit.prevent="onAddAgent">
      <select
        data-testid="agent-add-select"
        :aria-label="t('projects.members.agentLabel')"
        :value="agentId"
        :class="[FILTER_CONTROL_CLASS, 'max-w-xs']"
        @change="agentId = ($event.target as HTMLSelectElement).value"
        @update:model-value="agentId = $event as string"
      >
        <option value="">{{ t('projects.members.agentPlaceholder') }}</option>
        <option v-for="agent in offerableAgents" :key="agent.id" :value="agent.id">{{ agent.name }}</option>
      </select>
      <select
        data-testid="agent-add-role"
        :aria-label="t('projects.members.roleLabel')"
        :value="agentRoleKey"
        :class="FILTER_CONTROL_CLASS"
        @change="agentRoleKey = ($event.target as HTMLSelectElement).value"
        @update:model-value="agentRoleKey = $event as string"
      >
        <option value="">{{ t('projects.members.selectRole') }}</option>
        <option v-for="role in roles" :key="role.id" :value="role.key">{{ role.name }}</option>
      </select>
      <Button type="submit" data-testid="agent-add-submit" :disabled="addingAgent || agentId === '' || !agentRoleKey">
        {{ addingAgent ? t('common.loading') : t('projects.members.addAgent') }}
      </Button>
    </form>
    <p v-if="canManageBindings && noAgentsExist" class="text-sm text-muted-foreground" data-testid="members-no-agents-exist">
      {{ t('projects.members.noAgentsExist') }}
    </p>
    <p v-else-if="canManageBindings && allAgentsAssigned" class="text-sm text-muted-foreground" data-testid="members-no-agents">
      {{ t('projects.members.noAgents') }}
    </p>

    <LoadingState v-if="loading" />
    <div
      v-else-if="!membersRead"
      class="flex flex-wrap items-center gap-3"
      data-testid="members-unavailable"
    >
      <p class="text-sm text-muted-foreground">{{ t('projects.members.unavailable') }}</p>
      <Button variant="outline" size="sm" data-testid="members-retry" @click="readMembers()">
        {{ t('common.retry') }}
      </Button>
    </div>
    <p v-else-if="members.length === 0" class="text-sm text-muted-foreground" data-testid="members-empty">{{ t('projects.members.empty') }}</p>
    <ul v-else class="divide-y divide-border">
      <li
        v-for="row in members"
        :key="rowKey(row)"
        data-testid="member-row"
        class="flex items-start justify-between gap-4 py-2"
      >
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-2">
            <span data-testid="member-name" class="text-sm font-medium">{{ displayName(row) }}</span>
            <span
              v-if="row.principalType === 'AGENT'"
              data-testid="member-agent-badge"
              class="inline-flex h-[22px] items-center rounded-full border border-border bg-muted px-2.5 text-xs font-medium text-muted-foreground"
            >
              {{ t('projects.members.agentBadge') }}
            </span>
            <span v-if="row.principalType === 'AGENT' && row.agentSlug" data-testid="member-agent-slug" class="text-xs text-muted-foreground">
              {{ row.agentSlug }}
            </span>
            <span
              v-if="row.disabled"
              data-testid="member-disabled-badge"
              class="inline-flex h-[22px] items-center rounded-full border border-status-rejected/40 bg-status-rejected/10 px-2.5 text-xs font-medium text-status-rejected"
            >
              {{ t('projects.members.disabledBadge') }}
            </span>
          </div>
          <div v-if="row.principalType === 'USER' && row.email" class="text-xs text-muted-foreground">{{ row.email }}</div>
          <div class="mt-1 flex flex-wrap gap-1">
            <Badge
              v-for="binding in row.bindings"
              :key="binding.id"
              data-testid="member-chip"
              :data-role="binding.roleKey"
              variant="secondary"
              class="gap-1"
            >
              <span>{{ binding.roleName }}</span>
              <button
                v-if="canEditRow(row)"
                type="button"
                data-testid="member-chip-remove"
                class="text-muted-foreground hover:text-foreground"
                :disabled="busyRow !== null"
                :aria-label="t('projects.members.removeRole', { name: binding.roleName })"
                @click="onRemoveChip(row, binding)"
              >
                <X class="h-3 w-3" />
              </button>
            </Badge>
          </div>
        </div>
        <div v-if="canEditRow(row)" class="flex flex-wrap items-center gap-2">
          <template v-if="rowRoles(row).length > 0">
            <select
              data-testid="member-chip-add-role"
              :aria-label="t('projects.members.roleLabel')"
              :value="rowRoleKey[rowKey(row)] ?? ''"
              :class="FILTER_CONTROL_CLASS"
              @change="rowRoleKey = { ...rowRoleKey, [rowKey(row)]: ($event.target as HTMLSelectElement).value }"
              @update:model-value="rowRoleKey = { ...rowRoleKey, [rowKey(row)]: $event as string }"
            >
              <option value="">{{ t('projects.members.selectRole') }}</option>
              <option v-for="role in rowRoles(row)" :key="role.id" :value="role.key">{{ role.name }}</option>
            </select>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="member-chip-add"
              :disabled="!rowRoleKey[rowKey(row)] || busyRow !== null"
              @click="onAddChip(row)"
            >
              {{ t('projects.members.addRole') }}
            </Button>
          </template>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="member-row-remove"
            :disabled="busyRow !== null"
            @click="onRemoveRow(row)"
          >
            {{ t('projects.members.remove') }}
          </Button>
        </div>
      </li>
    </ul>

    <Button v-if="hasNext" data-testid="member-load-more" variant="outline" size="sm" @click="run(loadMore)">
      {{ t('projects.members.loadMore') }}
    </Button>
  </div>
</template>
