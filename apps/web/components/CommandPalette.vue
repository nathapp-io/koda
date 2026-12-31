<script setup lang="ts">
import { Search, Send, Ticket, LayoutDashboard, Bot, Activity, Kanban, Tag, BookOpen, Clock, Brain, Code2, Rocket, Gauge, BarChart3, Settings, FolderKanban, SunMoon, Sparkles, ShieldCheck, MessagesSquare, ScrollText, Inbox, KeyRound, KeySquare, Lock, CalendarClock, Wallet, FolderGit2, LayoutTemplate, Target, HeartPulse } from 'lucide-vue-next'
import type { Component } from 'vue'
import { createDebouncer } from '~/lib/debounce'
import { apiPath } from '~/lib/api-path'
import { paletteMatches } from '~/lib/palette-search'
import { PALETTE_TICKET_SEARCH_DEBOUNCE_MS, PALETTE_TICKET_SEARCH_MIN, PALETTE_TICKET_SEARCH_SIZE, parseTicketRefQuery } from '~/lib/palette-tickets'

interface Project { id: string | number; name: string; slug: string; key: string }
interface Command { id: string; label: string; hint?: string; icon: Component; run: () => void }

const props = defineProps<{ open: boolean; projectSlug?: string; canDispatch?: boolean }>()
const emit = defineEmits<{ (e: 'update:open', value: boolean): void }>()

const { t } = useI18n()
const { $api } = useApi()
const colorMode = useColorMode()
// Permissions P1 US-006: the Skills destination is gated on the key `/admin/skills` needs, not on a
// role name (roles are data; a custom role must work).
const { permissions: globalPermissions } = useGlobalPermissions()
const canReadSkills = computed(() => globalPermissions.value.has('skill.source.read'))
// US-010: Roles is a top-level destination too, so it is offered here on the key its page needs.
const canReadRoles = computed(() => globalPermissions.value.has('role.read'))
// account-2fa US-015: Admin -> Security follows the key `GET /admin/security` needs.
const canReadSecurity = computed(() => globalPermissions.value.has('instance.security.read'))
// US-007: Admin -> Audit log is a top-level destination, gated on the key `GET /audit` needs.
const canReadAudit = computed(() => globalPermissions.value.has('audit.read'))
// R3-11: the credential board and provider keys, under the global credential read key.
const canReadFleetCredentials = computed(() => globalPermissions.value.has('fleet.credential.read'))
// US-006: the Operator page, a global-admin destination gated on the key its reads need.
const canReadOperator = computed(() => globalPermissions.value.has('fleet.operator.read'))
const canReadFleetSecrets = computed(() => globalPermissions.value.has('fleet.secret.read'))
// P3b US-006: `/approvals` is a top-level destination (the badge and the sidebar both lead there), so
// the palette offers it. Any decide key counts, narrowed patterns included — hence `mayDecide()`.
const mayDecideApprovals = computed(() => globalPermissions.value.mayDecide())

const query = ref('')
const active = ref(0)
const projects = ref<Project[]>([])
const ticketResults = ref<Command[]>([])
const searching = ref(false)
// R3-4: true while /projects is in flight, so an early query shows "Searching" instead of "No matches".
const projectsLoading = ref(false)
// Only the latest /projects read may set the list or end the loading state (close + reopen race).
let projectsSeq = 0
let requestSeq = 0
let ticketSearchQuery = ''
const inputRef = ref<{ $el?: HTMLInputElement } | HTMLInputElement | null>(null)

const close = () => emit('update:open', false)
const go = (to: string) => () => { close(); void navigateTo(to) }

interface TicketRecord { id: string | number; ref: string; title: string }

async function runTicketSearch() {
  const seq = ++requestSeq
  const q = ticketSearchQuery
  const slug = props.projectSlug
  if (!slug) return

  let found: Command[] = []
  try {
    const response = await $api.get<{ records: TicketRecord[] }>(apiPath`/projects/${slug}/tickets`, {
      query: { search: q, size: PALETTE_TICKET_SEARCH_SIZE },
    })
    found = response.records.map((ticket) => ({
      id: `ticket-${ticket.id}`,
      label: `${ticket.ref} ${ticket.title}`,
      hint: t('palette.ticket'),
      icon: Ticket,
      run: go(`/${slug}/tickets/${ticket.ref}`),
    }))
  } catch {
    // A failed optional palette search should not interrupt the other commands.
  }
  if (seq === requestSeq) {
    ticketResults.value = found
    searching.value = false
  }
}

const ticketSearchDebouncer = createDebouncer(() => { void runTicketSearch() }, PALETTE_TICKET_SEARCH_DEBOUNCE_MS)

const commands = computed<Command[]>(() => {
  const list: Command[] = [
    { id: 'dashboard', label: t('nav.dashboard'), icon: LayoutDashboard, run: go('/') },
    { id: 'account', label: t('nav.account'), icon: Settings, run: go('/settings/account') },
    { id: 'agents', label: t('nav.agents'), icon: Bot, run: go('/agents') },
    // A personal thread list is a top-level destination, so it is offered with or without a project.
    { id: 'my-threads', label: t('nav.myThreads'), icon: MessagesSquare, run: go('/threads') },
  ]
  if (globalPermissions.value.has('admin.slo.read')) {
    list.push({ id: 'slos', label: t('nav.slos'), icon: Activity, run: go('/admin/slos') })
  }
  if (canReadRoles.value) {
    list.push({ id: 'roles', label: t('nav.roles'), icon: ShieldCheck, run: go('/admin/roles') })
  }
  if (canReadSecurity.value) {
    list.push({ id: 'security', label: t('nav.security'), icon: Lock, run: go('/admin/security') })
  }
  if (canReadAudit.value) {
    list.push({ id: 'audit', label: t('nav.audit'), icon: ScrollText, run: go('/admin/audit') })
  }
  if (canReadSkills.value) {
    list.push({ id: 'skills', label: t('nav.skills'), icon: Sparkles, run: go('/admin/skills') })
  }
  // P3b US-006: the engine inbox, right after the workspace destinations it belongs with.
  if (mayDecideApprovals.value) {
    list.push({ id: 'approvals', label: t('inbox.title'), hint: t('nav.approvals'), icon: Inbox, run: go('/approvals') })
  } else {
    list.push({ id: 'inbox', label: t('inbox.title'), hint: t('notifications.title'), icon: Inbox, run: go('/notifications') })
  }
  // operator-heartbeats-reminders US-011: a user's own reminders, a top-level destination like the inbox.
  list.push({ id: 'reminders', label: t('nav.reminders'), hint: t('reminders.subtitle'), icon: CalendarClock, run: go('/reminders') })
  // US-006: the Operator page, right before model access.
  if (canReadOperator.value) {
    list.push({ id: 'operator', label: t('nav.operator'), icon: HeartPulse, run: go('/admin/operator') })
  }
  if (canReadFleetCredentials.value) {
    list.push({ id: 'fleet-model-access', label: t('nav.fleetModelAccess'), icon: KeyRound, run: go('/admin/fleet/model-access') })
  }
  if (canReadFleetSecrets.value) {
    list.push({ id: 'fleet-secrets', label: t('nav.fleetSecrets'), icon: KeySquare, run: go('/admin/fleet/secrets') })
  }
  const slug = props.projectSlug
  if (slug) {
    const hint = slug
    list.push(
      { id: 'board', label: t('nav.board'), hint, icon: Kanban, run: go(`/${slug}`) },
      { id: 'threads', label: t('nav.threads'), hint, icon: MessagesSquare, run: go(`/${slug}/threads`) },
      { id: 'project-search', label: t('nav.projectSearch'), hint, icon: Search, run: go(`/${slug}/search`) },
      ...(props.canDispatch ? [{ id: 'dispatch', label: t('nav.dispatch'), hint, icon: Send, run: go(`/${slug}/fleet/dispatch`) }] : []),
      { id: 'fleet', label: t('nav.fleetJobs'), hint, icon: Rocket, run: go(`/${slug}/fleet`) },
      { id: 'repos', label: t('nav.repositories'), hint, icon: FolderGit2, run: go(`/${slug}/repos`) },
      { id: 'labels', label: t('nav.labels'), hint, icon: Tag, run: go(`/${slug}/labels`) },
      { id: 'project-agents', label: t('nav.agents'), hint, icon: Bot, run: go(`/${slug}/agents`) },
      { id: 'mocks', label: t('nav.mocks'), hint, icon: LayoutTemplate, run: go(`/${slug}/mocks`) },
      { id: 'kb', label: t('nav.kb'), hint, icon: BookOpen, run: go(`/${slug}/kb`) },
      { id: 'timeline', label: t('nav.timeline'), hint, icon: Clock, run: go(`/${slug}/timeline`) },
      { id: 'memory', label: t('nav.memory'), hint, icon: Brain, run: go(`/${slug}/memory`) },
      { id: 'code-intel', label: t('nav.codeIntel'), hint, icon: Code2, run: go(`/${slug}/code-intel`) },
      { id: 'flows', label: t('nav.flows'), hint, icon: Rocket, run: go(`/${slug}/flows`) },
      { id: 'missions', label: t('nav.missions'), hint, icon: Target, run: go(`/${slug}/missions`) },
      { id: 'fleet-overview', label: t('nav.fleetOverview'), hint, icon: Gauge, run: go(`/${slug}/fleet/overview`) },
      { id: 'analytics', label: t('nav.fleetAnalytics'), hint, icon: BarChart3, run: go(`/${slug}/fleet/analytics`) },
      { id: 'fleet-schedules', label: t('nav.fleetSchedules'), hint, icon: CalendarClock, run: go(`/${slug}/fleet/schedules`) },
      { id: 'fleet-budgets', label: t('nav.projectFleetBudgets'), hint, icon: Wallet, run: go(`/${slug}/fleet/budgets`) },
      { id: 'settings', label: t('nav.settings'), hint, icon: Settings, run: go(`/${slug}/settings`) },
    )
  }
  for (const p of projects.value) {
    list.push({ id: `project-${p.id}`, label: p.name, hint: t('palette.project'), icon: FolderKanban, run: go(`/${p.slug}`) })
  }
  list.push({
    id: 'theme',
    label: t('palette.toggleTheme'),
    icon: SunMoon,
    run: () => { colorMode.preference = colorMode.value === 'dark' ? 'light' : 'dark'; close() },
  })
  return list
})

const refCommand = computed<Command | null>(() => {
  const parsed = parseTicketRefQuery(query.value)
  if (!parsed) return null
  const project = projects.value.find((candidate) => candidate.key === parsed.key)
  if (!project) return null
  const ticketRef = `${parsed.key}-${parsed.number}`
  return {
    id: 'ticket-ref',
    label: t('palette.openTicket', { ref: ticketRef }),
    hint: project.name,
    icon: Ticket,
    run: go(`/${project.slug}/tickets/${ticketRef}`),
  }
})

const results = computed(() => {
  const q = query.value.trim()
  if (!q) return commands.value
  const matches = commands.value.filter((c) => paletteMatches(`${c.label} ${c.hint ?? ''}`, q))
  return [...(refCommand.value ? [refCommand.value] : []), ...matches, ...ticketResults.value]
})

watch(query, (value) => {
  active.value = 0
  ticketSearchDebouncer.cancel()
  requestSeq += 1
  ticketResults.value = []
  searching.value = false

  const trimmed = value.trim()
  if (!props.projectSlug || trimmed.length < PALETTE_TICKET_SEARCH_MIN || parseTicketRefQuery(value)) return
  ticketSearchQuery = trimmed
  searching.value = true
  ticketSearchDebouncer.trigger()
})

watch(() => props.open, async (isOpen) => {
  if (!isOpen) {
    ticketSearchDebouncer.cancel()
    requestSeq += 1
    ticketResults.value = []
    searching.value = false
    return
  }
  query.value = ''
  active.value = 0
  // Focus first: the project list can be slow, and the user types the query meanwhile.
  await nextTick()
  const el = inputRef.value
  ;(el instanceof HTMLInputElement ? el : el?.$el)?.focus()
  const seq = ++projectsSeq
  projectsLoading.value = true
  let loaded: Project[] = []
  try {
    loaded = await $api.get<Project[]>('/projects')
  } catch {
    loaded = [] // palette still works for static destinations
  }
  if (seq === projectsSeq) {
    projects.value = loaded
    projectsLoading.value = false
  }
})

function onQueryInput(e: Event) {
  query.value = (e.target as HTMLInputElement).value
}

const projectSearch = computed(() => {
  const q = query.value.trim()
  if (!props.projectSlug || !q || q.length > 100) return null
  return go(`/${props.projectSlug}/search?q=${encodeURIComponent(q)}`)
})

function onKeydown(e: KeyboardEvent) {
  if (e.isComposing) return
  if (e.key === 'Enter' && e.shiftKey && projectSearch.value) {
    e.preventDefault()
    projectSearch.value()
    return
  }
  const n = results.value.length
  if (e.key === 'ArrowDown') { e.preventDefault(); active.value = n ? (active.value + 1) % n : 0 }
  else if (e.key === 'ArrowUp') { e.preventDefault(); active.value = n ? (active.value - 1 + n) % n : 0 }
  else if (e.key === 'Enter') { e.preventDefault(); results.value[active.value]?.run() }
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent class="top-[20%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-xl" @keydown="onKeydown">
      <DialogTitle class="sr-only">{{ t('palette.title') }}</DialogTitle>
      <DialogDescription class="sr-only">{{ projectSlug ? t('palette.description') : t('palette.descriptionNoProject') }}</DialogDescription>
      <span id="palette-input-hint" class="sr-only">{{ projectSlug ? t('palette.description') : t('palette.descriptionNoProject') }}</span>
      <div class="flex items-center gap-2 border-b border-border px-4">
        <Search class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          ref="inputRef"
          :value="query"
          @input="onQueryInput"
          type="text"
          role="combobox"
          :aria-label="t('palette.inputLabel')"
          aria-describedby="palette-input-hint"
          aria-expanded="true"
          aria-controls="palette-list"
          :aria-activedescendant="results[active] ? `palette-${results[active].id}` : undefined"
          :placeholder="projectSlug ? t('palette.placeholder') : t('palette.placeholderNoProject')"
          class="h-12 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
        >
      </div>
      <ul id="palette-list" role="listbox" class="max-h-80 overflow-y-auto p-2">
        <li
          v-for="(cmd, i) in results"
          :id="`palette-${cmd.id}`"
          :key="cmd.id"
          role="option"
          :aria-selected="i === active"
          :class="[
            'flex cursor-pointer items-center gap-3 rounded-md px-3 py-2 text-sm',
            i === active ? 'bg-accent text-accent-foreground' : 'text-foreground hover:bg-muted',
          ]"
          @mousemove="active = i"
          @click="cmd.run()"
        >
          <component :is="cmd.icon" class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span class="flex-1 truncate">{{ cmd.label }}</span>
          <span v-if="cmd.hint" class="truncate text-xs text-muted-foreground">{{ cmd.hint }}</span>
        </li>
        <li v-if="searching || (projectsLoading && results.length === 0)" data-testid="palette-searching" class="px-3 py-6 text-center text-sm text-muted-foreground">
          {{ searching ? t('palette.searching') : t('palette.loadingProjects') }}
        </li>
        <li v-else-if="results.length === 0" class="px-3 py-6 text-center text-sm text-muted-foreground">
          {{ t('palette.empty') }}
        </li>
      </ul>
      <button v-if="projectSearch" type="button" data-testid="palette-project-search" aria-keyshortcuts="Shift+Enter"
        class="flex w-full items-center gap-2 border-t px-4 py-3 text-left text-sm text-link hover:bg-muted"
        @keydown.enter.stop @click="projectSearch()">
        <Search class="size-4 shrink-0" aria-hidden="true" />
        <span class="min-w-0 flex-1 truncate">{{ t('palette.searchProject', { query: query.trim() }) }}</span>
        <kbd class="shrink-0 text-xs text-muted-foreground">⇧ ↵</kbd>
      </button>
    </DialogContent>
  </Dialog>
</template>
