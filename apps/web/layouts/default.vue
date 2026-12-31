<script setup lang="ts">
import { LayoutDashboard, Kanban, Bot, Tag, BookOpen, Clock, Brain, Code2, Activity, Users, Server, FolderGit2, Rocket, Wallet, Inbox, BarChart3, Gauge, Settings, Search, Menu, Sparkles, MessagesSquare, ShieldCheck, ScrollText, Send, CalendarClock, KeyRound, KeySquare, Lock, ChevronDown, X, LayoutTemplate, Target, HeartPulse } from 'lucide-vue-next'
import { mockCrumb } from '~/lib/mock-crumb'
import { defaultNavGroupOpen, projectNavGroup, projectNavParent } from '~/lib/nav-groups'

const { t } = useI18n()
const auth = useAuth()
const route = useRoute()
const viewedApproval = computed(() => /\/approvals\/?$/.test(route.path) && typeof route.query?.id === 'string' ? route.query.id : null)
/**
 * US-003: a page that owns its own scroll area asks for the whole viewport height with
 * `definePageMeta({ fillHeight: true })`. The shell owns the height — a sticky header, an optional
 * breadcrumb bar and the padding above it are the layout's to measure, so the page cannot compute a
 * `calc()` of its own. Without the flag every class stays exactly as it was.
 */
const fillHeight = computed(() => route.meta?.fillHeight === true)
const sidebarOpen = ref(true)
const paletteOpen = ref(false)
const mobile = ref(false)
const drawerActive = computed(() => mobile.value && sidebarOpen.value)
const dispatchProject = ref<string | null>(null)

// Below the lg breakpoint the sidebar is a drawer: start closed, close again after navigating.
let drawerQuery: MediaQueryList | undefined
let desktopOpen = true
const isDrawer = () => drawerQuery?.matches === true

function onDrawerChange(event: MediaQueryListEvent) {
  mobile.value = event.matches
  if (event.matches) desktopOpen = sidebarOpen.value
  // Resizing while typing must not send focus to the menu toggle.
  const focusInSidebar = document.activeElement?.closest('aside')
  sidebarOpen.value = event.matches ? false : desktopOpen
  if (!sidebarOpen.value && focusInSidebar) nextTick(() => document.getElementById('sidebar-toggle')?.focus())
}

function onGlobalKeydown(e: KeyboardEvent) {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    paletteOpen.value = !paletteOpen.value
    return
  }
  if (e.key === 'Escape' && !e.defaultPrevented && !paletteOpen.value && sidebarOpen.value && isDrawer()) {
    setSidebar(false)
  }
}

onMounted(() => {
  drawerQuery = window.matchMedia('(max-width: 1023px)')
  drawerQuery.addEventListener('change', onDrawerChange)
  mobile.value = isDrawer()
  if (isDrawer()) sidebarOpen.value = false
  window.addEventListener('keydown', onGlobalKeydown)
})
onBeforeUnmount(() => {
  drawerQuery?.removeEventListener('change', onDrawerChange)
  window.removeEventListener('keydown', onGlobalKeydown)
})
watch(() => route.fullPath, () => {
  if (isDrawer()) setSidebar(false)
})

// Navigating to the current page does not trigger the route watcher.
function onNavClick(event: MouseEvent) {
  if (!drawerActive.value || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  const link = event.target instanceof Element ? event.target.closest('a') : null
  if (link?.getAttribute('aria-current') === 'page') setSidebar(false)
}

// Queue focus after the drawer and inert background have both updated. Initial
// layout and breakpoint changes set the state directly so they never steal focus.
function setSidebar(open: boolean) {
  if (sidebarOpen.value === open) return
  sidebarOpen.value = open
  if (!isDrawer()) return
  nextTick(() => {
    if (!isDrawer() || open !== sidebarOpen.value) return
    const selector = open ? '[data-testid="project-switcher-toggle"]' : '#sidebar-toggle'
    document.querySelector<HTMLElement>(selector)?.focus()
  })
}

// Permissions P1 US-006: the admin navigation is gated on the caller's global permission keys, not
// on a role name — roles are data, and a custom role has to work. One plain boolean per link, so a
// test context without the binding renders that link hidden; the section label follows the links.
const { permissions: globalPermissions } = useGlobalPermissions()
const canReadSlos = computed(() => globalPermissions.value.has('admin.slo.read'))
const canReadUsers = computed(() => globalPermissions.value.has('user.read'))
// account-2fa US-015: the instance security page follows the key `GET /admin/security` needs.
const canReadSecurity = computed(() => globalPermissions.value.has('instance.security.read'))
const canReadRoles = computed(() => globalPermissions.value.has('role.read'))
// US-007: the audit log is a global-admin destination, so its link follows the key `GET /audit` needs.
const canReadAudit = computed(() => globalPermissions.value.has('audit.read'))
const canReadOutbox = computed(() => globalPermissions.value.has('outbox.read'))
const canReadFleetDashboard = computed(() => globalPermissions.value.has('fleet.dashboard.read'))
// US-006: the Operator page follows the key its reads need.
const canReadOperator = computed(() => globalPermissions.value.has('fleet.operator.read'))
const canReadFleetRunners = computed(() => globalPermissions.value.has('fleet.runner.read'))
const canReadFleetRepos = computed(() => globalPermissions.value.has('fleet.repo.read'))
const canReadFleetBudgets = computed(() => globalPermissions.value.has('fleet.budget.read'))
const canReadFleetAnalytics = computed(() => globalPermissions.value.has('fleet.analytics.read'))
const canReadSkills = computed(() => globalPermissions.value.has('skill.source.read'))
// P3b US-006: the approval engine's inbox is a top-level destination for the caller who holds any
// decide key — `mayDecide()`, because a narrowed `approval.decide@<pattern>` counts and `has()` cannot
// see it. The global policy page follows the key its routes need.
const canDecideApprovals = computed(() => globalPermissions.value.mayDecide())
const canManageApprovalPolicies = computed(() => globalPermissions.value.has('approval.policy.manage'))
// R3-11: the credential board and provider keys share the global credential read key.
const canReadFleetCredentials = computed(() => globalPermissions.value.has('fleet.credential.read'))
// The global secrets list follows the key its routes read.
const canReadFleetSecrets = computed(() => globalPermissions.value.has('fleet.secret.read'))
const showAdminNav = computed(() =>
  canReadSlos.value
  || canReadUsers.value
  || canReadSecurity.value
  || canReadRoles.value
  || canManageApprovalPolicies.value
  || canReadAudit.value
  || canReadOutbox.value
  || canReadFleetDashboard.value
  || canReadOperator.value
  || canReadFleetRunners.value
  || canReadFleetRepos.value
  || canReadFleetBudgets.value
  || canReadFleetAnalytics.value
  || canReadSkills.value
  || canReadFleetCredentials.value
  || canReadFleetSecrets.value,
)

const projectSlug = computed(() => route.params.project as string | undefined)
const currentProjectName = ref<{ slug: string; name: string } | null>(null)
function onCurrentProjectName(payload: { slug: string; name: string }): void {
  currentProjectName.value = payload
}
const projectLabel = (slug: string) => currentProjectName.value?.slug === slug ? currentProjectName.value.name : slug

const activeParent = computed(() => projectSlug.value ? projectNavParent(route.path) : undefined)
const currentGroup = computed(() => projectSlug.value ? projectNavGroup(route.path) : null)
const groupsFor = () => ({
  workspace: activeParent.value === 'threads' || defaultNavGroupOpen(projectSlug.value),
  admin: defaultNavGroupOpen(projectSlug.value),
  tools: currentGroup.value === 'tools',
  knowledge: currentGroup.value === 'knowledge',
  fleet: currentGroup.value === 'fleet',
})
const navGroupOpen = ref(groupsFor())
watch(projectSlug, () => {
  dispatchProject.value = null
  navGroupOpen.value = groupsFor()
})
watch(() => route.path, () => {
  if (currentGroup.value) navGroupOpen.value[currentGroup.value] = true
  if (activeParent.value === 'threads' || (!projectSlug.value && !route.path.startsWith('/admin/'))) navGroupOpen.value.workspace = true
  if (route.path.startsWith('/admin/')) navGroupOpen.value.admin = true
})
function onNavGroupToggle(group: keyof ReturnType<typeof groupsFor>, event: Event): void {
  navGroupOpen.value[group] = (event.target as HTMLDetailsElement).open
}
const groupSummaryClass = 'flex cursor-pointer list-none items-center justify-between px-3 py-3 text-xs font-medium text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden'

const navLinkClass =
  'flex items-center min-h-8 gap-2 rounded-md px-3 py-1.5 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition-colors cursor-pointer'
const activeClass = 'bg-muted text-foreground ring-1 ring-inset ring-border [&>svg]:text-link'
// Sentence-case group labels keep navigation quiet; use the full contrast-tested text token.
const sectionLabelClass = 'px-3 py-3 text-xs font-medium text-muted-foreground'

/** The last crumb under `/:project/fleet/*`: overview, dispatch, budgets, analytics, or (anything else) a job. */
function fleetLeaf(project: string, path: string): string {
  if (path === `/${project}/fleet/overview`) return t('fleet.dashboard.title')
  if (path === `/${project}/fleet/dispatch`) return t('fleet.jobs.dispatch')
  if (path === `/${project}/fleet/budgets`) return t('fleet.budgets.title')
  if (path === `/${project}/fleet/analytics`) return t('fleet.analytics.title')
  return t('fleet.jobs.detail.title')
}

/** Admin pages (`/admin/*`) keyed by the path after `/admin/`. */
const adminCrumbLeaves: Record<string, string> = {
  users: 'nav.users',
  security: 'nav.security',
  roles: 'nav.roles',
  audit: 'nav.audit',
  slos: 'nav.slos',
  outbox: 'nav.outbox',
  skills: 'nav.skills',
  'approval-policies': 'nav.approvalPolicies',
  fleet: 'nav.fleetOverview',
  operator: 'nav.operator',
  'fleet/analytics': 'nav.fleetAnalytics',
  'fleet/budgets': 'nav.fleetBudgets',
  'fleet/runners': 'nav.fleetRunners',
  'fleet/repos': 'nav.fleetRepos',
  'fleet/model-access': 'nav.fleetModelAccess',
  'fleet/secrets': 'nav.fleetSecrets',
}
/** Workspace pages outside any project, keyed by the path without its leading slash. */
const workspaceCrumbLeaves: Record<string, string> = {
  '': 'nav.dashboard',
  agents: 'nav.agents',
  approvals: 'nav.approvals',
  notifications: 'notifications.title',
  projects: 'nav.projects',
  // operator-heartbeats-reminders US-011: a user's own reminders.
  reminders: 'nav.reminders',
  threads: 'nav.myThreads',
  'settings/account': 'nav.account',
  'settings/notifications': 'nav.settings',
}

/** A workspace thread's mock reads through the threads section, down to its thread. */
function threadMockBreadcrumb(threadId: string): { label: string; to?: string }[] {
  const title = mockCrumb.value && mockCrumb.value.id === route.params.mockId ? mockCrumb.value.title : null
  return [
    { label: 'Koda', to: '/' },
    { label: t('nav.sectionWorkspace') },
    { label: t('nav.myThreads'), to: '/threads' },
    { label: t('fleet.threads.detail.title'), to: `/threads/${threadId}` },
    { label: title ?? t('fleet.mocks.list.detailTitle') },
  ]
}

/** Crumbs for a page outside any project: `Koda › Workspace|Admin › <page>`, so the header does not shift. */
function globalBreadcrumb(path: string): { label: string; to?: string }[] {
  const crumbs = (section: string, leaf: string) => [{ label: 'Koda', to: '/' }, { label: t(section) }, { label: t(leaf) }]
  if (path.startsWith('/admin/')) {
    const page = path.slice('/admin/'.length)
    return Object.hasOwn(adminCrumbLeaves, page) ? crumbs('nav.sectionAdmin', adminCrumbLeaves[page]) : []
  }
  const page = path.replace(/^\//, '')
  const threadMock = /^threads\/([^/]+)\/mocks\/[^/]+$/.exec(page)
  if (threadMock) return threadMockBreadcrumb(threadMock[1])
  if (page.startsWith('threads/')) {
    return crumbs('nav.sectionWorkspace', page === 'threads/new' ? 'fleet.threads.new.title' : 'fleet.threads.detail.title')
  }
  return Object.hasOwn(workspaceCrumbLeaves, page) ? crumbs('nav.sectionWorkspace', workspaceCrumbLeaves[page]) : []
}

const breadcrumbItems = computed(() => {
  const project = projectSlug.value
  if (!project) return globalBreadcrumb(route.path)

  const path = route.path

  const projectBase = { label: projectLabel(project), to: `/${project}` }

  const projectPageLeaves: Record<string, string> = {
    approvals: 'nav.approvals',
    'approval-policies': 'nav.approvalPolicies',
    search: 'nav.projectSearch',
    timeline: 'nav.timeline',
    memory: 'nav.memory',
    'code-intel': 'nav.codeIntel',
    settings: 'nav.settings',
  }
  const projectPage = path.slice(`/${project}/`.length)
  const projectPageLeaf = Object.hasOwn(projectPageLeaves, projectPage) ? projectPageLeaves[projectPage] : undefined
  if (projectPageLeaf) {
    return [{ label: 'Koda', to: '/' }, projectBase, { label: t(projectPageLeaf) }]
  }

  if (path === `/${project}`) {
    return [{ label: 'Koda', to: '/' }, { label: projectLabel(project) }]
  }
  if (path === `/${project}/agents`) {
    return [{ label: 'Koda', to: '/' }, projectBase, { label: t('nav.agents') }]
  }
  if (path === `/${project}/threads`) {
    return [{ label: 'Koda', to: '/' }, projectBase, { label: t('nav.threads') }]
  }
  if (path === `/${project}/threads/new`) {
    return [
      { label: 'Koda', to: '/' },
      projectBase,
      { label: t('nav.threads'), to: `/${project}/threads` },
      { label: t('fleet.threads.new.title') },
    ]
  }
  if (path.startsWith(`/${project}/threads/`)) {
    return [
      { label: 'Koda', to: '/' },
      projectBase,
      { label: t('nav.threads'), to: `/${project}/threads` },
      { label: t('fleet.threads.detail.title') },
    ]
  }
  if (path === `/${project}/flows`) {
    return [{ label: 'Koda', to: '/' }, projectBase, { label: t('nav.flows') }]
  }
  if (path.startsWith(`/${project}/flows/`)) {
    return [
      { label: 'Koda', to: '/' },
      projectBase,
      { label: t('nav.flows'), to: `/${project}/flows` },
      { label: t('fleet.flows.detail.title') },
    ]
  }
  if (path === `/${project}/missions`) {
    return [{ label: 'Koda', to: '/' }, projectBase, { label: t('nav.missions') }]
  }
  // The start form is a page of its own, so its case sits before the one that matches every mission id.
  if (path === `/${project}/missions/new`) {
    return [
      { label: 'Koda', to: '/' },
      projectBase,
      { label: t('nav.missions'), to: `/${project}/missions` },
      { label: t('fleet.missions.start.title') },
    ]
  }
  if (path.startsWith(`/${project}/missions/`)) {
    return [
      { label: 'Koda', to: '/' },
      projectBase,
      { label: t('nav.missions'), to: `/${project}/missions` },
      { label: t('fleet.missions.detail.title') },
    ]
  }
  if (path === `/${project}/mocks`) {
    return [{ label: 'Koda', to: '/' }, projectBase, { label: t('nav.mocks') }]
  }
  if (path.startsWith(`/${project}/mocks/`)) {
    const title = mockCrumb.value && mockCrumb.value.id === route.params.id ? mockCrumb.value.title : null
    return [
      { label: 'Koda', to: '/' },
      projectBase,
      { label: t('nav.mocks'), to: `/${project}/mocks` },
      { label: title ?? t('fleet.mocks.list.detailTitle') },
    ]
  }
  if (path === `/${project}/labels`) {
    return [{ label: 'Koda', to: '/' }, projectBase, { label: t('nav.labels') }]
  }
  if (path === `/${project}/kb`) {
    return [{ label: 'Koda', to: '/' }, projectBase, { label: t('nav.kb') }]
  }
  if (path === `/${project}/repos`) {
    return [{ label: 'Koda', to: '/' }, projectBase, { label: t('nav.repositories') }]
  }

  if (path === `/${project}/fleet`) {
    return [{ label: 'Koda', to: '/' }, projectBase, { label: t('nav.fleetJobs') }]
  }
  const fleetJobs = { label: t('nav.fleetJobs'), to: `/${project}/fleet` }
  if (path === `/${project}/fleet/schedules`) {
    return [{ label: 'Koda', to: '/' }, projectBase, fleetJobs, { label: t('fleet.schedules.title') }]
  }
  if (path.startsWith(`/${project}/fleet/schedules/`)) {
    const schedules = { label: t('fleet.schedules.title'), to: `/${project}/fleet/schedules` }
    return [{ label: 'Koda', to: '/' }, projectBase, fleetJobs, schedules, { label: t('fleet.schedules.detailTitle') }]
  }
  const jobId = route.params.id as string | undefined
  if (path.startsWith(`/${project}/fleet/jobs/`) && jobId) {
    // R3-31: a job's crumb names the job by its short id; its logs page adds a Logs leaf under it.
    const base = [{ label: 'Koda', to: '/' }, projectBase, { label: t('nav.fleetJobs'), to: `/${project}/fleet` }]
    const jobCrumb = { label: t('fleet.jobs.crumb', { id: jobId.slice(0, 8) }), to: `/${project}/fleet/jobs/${jobId}` }
    return path.endsWith('/logs') ? [...base, jobCrumb, { label: t('fleet.logs.title') }] : [...base, { label: jobCrumb.label }]
  }
  if (path.startsWith(`/${project}/fleet/repos/`) && path.endsWith('/config')) {
    return [{ label: 'Koda', to: '/' }, projectBase, { label: t('nav.repositories'), to: `/${project}/repos` }, { label: t('fleet.config.title') }]
  }
  if (path.startsWith(`/${project}/fleet/`)) {
    const leaf = fleetLeaf(project, path)
    return [{ label: 'Koda', to: '/' }, projectBase, { label: t('nav.fleetJobs'), to: `/${project}/fleet` }, { label: leaf }]
  }

  const ticketRef = (route.params.ref as string | undefined)
  if (ticketRef) {
    return [
      { label: 'Koda', to: '/' },
      projectBase,
      { label: t('nav.tickets'), to: `/${project}` },
      { label: ticketRef },
    ]
  }

  return [{ label: 'Koda', to: '/' }, { label: projectLabel(project) }]
})

const backTo = computed(() => {
  const project = projectSlug.value
  if (!project) return '/'
  if (route.path === `/${project}`) return '/'
  return `/${project}`
})
</script>

<template>
  <div class="flex min-h-screen bg-background">
    <a
      href="#main"
      :inert="drawerActive"
      class="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[60] focus:rounded-md focus:bg-primary focus:px-3 focus:py-2 focus:text-primary-foreground"
    >{{ t('nav.skipToContent') }}</a>

    <!-- Drawer backdrop (below lg only) -->
    <div
      v-if="sidebarOpen"
      class="fixed inset-0 z-40 bg-black/50 lg:hidden"
      aria-hidden="true"
      @click="setSidebar(false)"
    />

    <!-- Sidebar -->
    <aside
      v-show="sidebarOpen"
      :aria-label="t('nav.primary')"
      class="fixed inset-y-0 left-0 z-50 flex w-56 max-w-full flex-col border-r border-border bg-card"
    >
      <!-- Logo -->
      <div class="flex h-14 items-center gap-2 border-b border-border px-4">
        <span class="flex h-6 w-6 items-center justify-center rounded-md bg-primary text-xs font-bold text-primary-foreground" aria-hidden="true">K</span>
        <span class="text-base font-semibold tracking-tight">Koda</span>
        <button type="button" class="ml-auto grid size-10 place-items-center rounded-md hover:bg-muted lg:hidden"
          :aria-label="t('nav.closeSidebar')" @click="setSidebar(false)">
          <X class="size-4" aria-hidden="true" />
        </button>
      </div>

      <!-- R3-10: the current project and a way to switch, above every link. -->
      <ProjectSwitcher :current="projectSlug" @current-name="onCurrentProjectName" />

      <!-- Nav links -->
      <nav id="primary-nav" @click="onNavClick" class="flex flex-1 flex-col overflow-y-auto overscroll-contain [reading-flow:flex-visual] px-3 pb-4 pt-2">
        <!-- R3-9: Workspace and Admin collapse inside a project; the project's own links lead. -->
        <details class="group flex flex-col" data-testid="nav-group-workspace" :open="navGroupOpen.workspace" @toggle="onNavGroupToggle('workspace', $event)">
        <summary :class="groupSummaryClass">{{ t('nav.sectionWorkspace') }}<ChevronDown class="h-3.5 w-3.5 transition-transform group-open:rotate-180" aria-hidden="true" /></summary>
        <NuxtLink
          to="/"
          :class="navLinkClass"
          :active-class="activeClass"
          exact-active-class=""
        >
          <LayoutDashboard class="h-4 w-4 shrink-0" />
          {{ t('nav.dashboard') }}
        </NuxtLink>

        <NuxtLink to="/agents" :class="navLinkClass" :active-class="activeClass"><Bot class="h-4 w-4 shrink-0" />{{ t('nav.allAgents') }}</NuxtLink>

        <div class="flex items-center">
          <NuxtLink to="/threads" class="min-w-0 flex-1" :class="navLinkClass" :active-class="activeClass"><MessagesSquare class="h-4 w-4 shrink-0" />{{ t('nav.myThreads') }}</NuxtLink>
          <FleetThreadsThreadNavCreate />
        </div>

        </details>

        <!-- Inbox stays reachable even with the Workspace group closed. -->
        <div data-testid="nav-inbox" class="order-first mb-1 border-b border-border pb-2">
          <NuxtLink v-if="canDecideApprovals" to="/approvals" :class="[navLinkClass, route.path === '/notifications' && activeClass]" :active-class="activeClass" :title="t('nav.allApprovals')"><Inbox class="h-4 w-4 shrink-0" />{{ t('inbox.title') }}</NuxtLink>
          <NuxtLink v-else to="/notifications" :class="navLinkClass" :active-class="activeClass"><Inbox class="h-4 w-4 shrink-0" />{{ t('inbox.title') }}</NuxtLink>
        </div>

        <!-- operator-heartbeats-reminders US-011: a user's own reminders, right below the inbox. -->
        <div data-testid="nav-reminders" class="order-first">
          <NuxtLink to="/reminders" :class="navLinkClass" :active-class="activeClass"><CalendarClock class="h-4 w-4 shrink-0" />{{ t('nav.reminders') }}</NuxtLink>
        </div>

        <FleetThreadsThreadPinnedNav />

        <details v-if="showAdminNav" class="group flex flex-col" data-testid="nav-group-admin" :open="navGroupOpen.admin" @toggle="onNavGroupToggle('admin', $event)">
        <summary :class="groupSummaryClass">{{ t('nav.sectionAdmin') }}<ChevronDown class="h-3.5 w-3.5 transition-transform group-open:rotate-180" aria-hidden="true" /></summary>
        <NuxtLink v-if="canReadSlos" to="/admin/slos" :class="navLinkClass" :active-class="activeClass"><Activity class="h-4 w-4 shrink-0" />{{ t('nav.slos') }}</NuxtLink>

        <NuxtLink v-if="canReadUsers" to="/admin/users" :class="navLinkClass" :active-class="activeClass"><Users class="h-4 w-4 shrink-0" />{{ t('nav.users') }}</NuxtLink>

        <NuxtLink v-if="canReadSecurity" to="/admin/security" :class="navLinkClass" :active-class="activeClass"><Lock class="h-4 w-4 shrink-0" />{{ t('nav.security') }}</NuxtLink>

        <NuxtLink v-if="canReadRoles" to="/admin/roles" :class="navLinkClass" :active-class="activeClass"><ShieldCheck class="h-4 w-4 shrink-0" />{{ t('nav.roles') }}</NuxtLink>

        <NuxtLink v-if="canManageApprovalPolicies" to="/admin/approval-policies" :class="navLinkClass" :active-class="activeClass"><ScrollText class="h-4 w-4 shrink-0" />{{ t('nav.globalApprovalPolicies') }}</NuxtLink>

        <NuxtLink v-if="canReadAudit" to="/admin/audit" :class="navLinkClass" :active-class="activeClass"><ScrollText class="h-4 w-4 shrink-0" />{{ t('nav.audit') }}</NuxtLink>

        <NuxtLink v-if="canReadOutbox" to="/admin/outbox" :class="navLinkClass" :active-class="activeClass"><Send class="h-4 w-4 shrink-0" />{{ t('nav.outbox') }}</NuxtLink>

        <NuxtLink v-if="canReadFleetDashboard" to="/admin/fleet" :class="navLinkClass" :active-class="activeClass"><Gauge class="h-4 w-4 shrink-0" />{{ t('nav.allFleetOverview') }}</NuxtLink>

        <NuxtLink v-if="canReadOperator" to="/admin/operator" :class="navLinkClass" :active-class="activeClass"><HeartPulse class="h-4 w-4 shrink-0" />{{ t('nav.operator') }}</NuxtLink>

        <NuxtLink v-if="canReadFleetRunners" to="/admin/fleet/runners" :class="navLinkClass" :active-class="activeClass"><Server class="h-4 w-4 shrink-0" />{{ t('nav.fleetRunners') }}</NuxtLink>

        <NuxtLink v-if="canReadFleetRepos" to="/admin/fleet/repos" :class="navLinkClass" :active-class="activeClass"><FolderGit2 class="h-4 w-4 shrink-0" />{{ t('nav.fleetRepos') }}</NuxtLink>

        <NuxtLink v-if="canReadFleetBudgets" to="/admin/fleet/budgets" :class="navLinkClass" :active-class="activeClass"><Wallet class="h-4 w-4 shrink-0" />{{ t('nav.fleetBudgets') }}</NuxtLink>

        <NuxtLink v-if="canReadFleetCredentials" to="/admin/fleet/model-access" :class="navLinkClass" :active-class="activeClass"><KeyRound class="h-4 w-4 shrink-0" />{{ t('nav.fleetModelAccess') }}</NuxtLink>

        <NuxtLink v-if="canReadFleetSecrets" to="/admin/fleet/secrets" :class="navLinkClass" :active-class="activeClass"><KeySquare class="h-4 w-4 shrink-0" />{{ t('nav.fleetSecrets') }}</NuxtLink>


        <NuxtLink v-if="canReadFleetAnalytics" to="/admin/fleet/analytics" :class="navLinkClass" :active-class="activeClass"><BarChart3 class="h-4 w-4 shrink-0" />{{ t('nav.allFleetAnalytics') }}</NuxtLink>

        <NuxtLink v-if="canReadSkills" to="/admin/skills" :class="navLinkClass" :active-class="activeClass"><Sparkles class="h-4 w-4 shrink-0" />{{ t('nav.skills') }}</NuxtLink>
        </details>

        <!-- Project-scoped links: rendered after the global block in source, shown first via flex order -->
        <template v-if="projectSlug">
          <div data-testid="nav-project" class="order-first mb-1 flex flex-col border-b border-border pb-3">
            <p :class="sectionLabelClass">{{ t('nav.sectionWork') }}</p>
            <NuxtLink
              :to="`/${projectSlug}`"
              :class="[navLinkClass, activeParent === 'board' && activeClass]"
              exact-active-class=""
              :active-class="activeClass"
            >
              <Kanban class="h-4 w-4 shrink-0" />
              {{ t('nav.board') }}
            </NuxtLink>
            <div class="flex items-center">
              <NuxtLink
                :to="`/${projectSlug}/threads`"
                class="min-w-0 flex-1"
                :class="[navLinkClass, activeParent === 'threads' && activeClass]"
                :active-class="activeClass"
              >
                <MessagesSquare class="h-4 w-4 shrink-0" />
                {{ t('nav.threads') }}
              </NuxtLink>
              <FleetThreadsThreadNavCreate :key="projectSlug" :slug="projectSlug" />
            </div>
            <NuxtLink
              :to="`/${projectSlug}/search`"
              :class="navLinkClass"
              :active-class="activeClass"
            >
              <Search class="h-4 w-4 shrink-0" />
              {{ t('nav.projectSearch') }}
            </NuxtLink>
            <ProjectDispatchNavLink :key="projectSlug" :slug="projectSlug" :link-class="navLinkClass" :active-class="activeClass" @access="dispatchProject = $event" />
            <NuxtLink
              :to="`/${projectSlug}/fleet`"
              :class="[navLinkClass, activeParent === 'runs' && activeClass]"
              :active-class="activeClass"
            >
              <Rocket class="h-4 w-4 shrink-0" />
              {{ t('nav.fleetJobs') }}
            </NuxtLink>
            <NuxtLink
              :to="`/${projectSlug}/repos`"
              :class="[navLinkClass, activeParent === 'repos' && activeClass]"
              :active-class="activeClass"
            >
              <FolderGit2 class="h-4 w-4 shrink-0" />
              {{ t('nav.repositories') }}
            </NuxtLink>
            <details class="group border-t border-border" data-testid="nav-group-tools" :open="navGroupOpen.tools" @toggle="onNavGroupToggle('tools', $event)">
              <summary :class="groupSummaryClass">{{ t('nav.projectTools') }}<ChevronDown class="h-3.5 w-3.5 transition-transform group-open:rotate-180" aria-hidden="true" /></summary>
              <NuxtLink
                :to="`/${projectSlug}/labels`"
                :class="navLinkClass"
                :active-class="activeClass"
              >
                <Tag class="h-4 w-4 shrink-0" />
                {{ t('nav.labels') }}
              </NuxtLink>
              <NuxtLink
                :to="`/${projectSlug}/agents`"
                :class="navLinkClass"
                :active-class="activeClass"
              >
                <Bot class="h-4 w-4 shrink-0" />
                {{ t('nav.projectAgents') }}
              </NuxtLink>
              <NuxtLink
                :to="`/${projectSlug}/mocks`"
                :class="[navLinkClass, activeParent === 'mocks' && activeClass]"
                :active-class="activeClass"
              >
                <LayoutTemplate class="h-4 w-4 shrink-0" />
                {{ t('nav.mocks') }}
              </NuxtLink>
              <ApprovalsProjectApprovalNavLinks :key="projectSlug" :slug="projectSlug" />
            </details>
            <details class="group border-t border-border" data-testid="nav-group-knowledge" :open="navGroupOpen.knowledge" @toggle="onNavGroupToggle('knowledge', $event)">
              <summary :class="groupSummaryClass">{{ t('nav.sectionKnowledge') }}<ChevronDown class="h-3.5 w-3.5 transition-transform group-open:rotate-180" aria-hidden="true" /></summary>
              <NuxtLink
                :to="`/${projectSlug}/kb`"
                :class="navLinkClass"
                :active-class="activeClass"
              >
                <BookOpen class="h-4 w-4 shrink-0" />
                {{ t('nav.kb') }}
              </NuxtLink>
              <NuxtLink
                :to="`/${projectSlug}/timeline`"
                :class="navLinkClass"
                :active-class="activeClass"
              >
                <Clock class="h-4 w-4 shrink-0" />
                {{ t('nav.timeline') }}
              </NuxtLink>
              <NuxtLink
                :to="`/${projectSlug}/memory`"
                :class="navLinkClass"
                :active-class="activeClass"
              >
                <Brain class="h-4 w-4 shrink-0" />
                {{ t('nav.memory') }}
              </NuxtLink>
              <NuxtLink
                :to="`/${projectSlug}/code-intel`"
                :class="navLinkClass"
                :active-class="activeClass"
              >
                <Code2 class="h-4 w-4 shrink-0" />
                {{ t('nav.codeIntel') }}
              </NuxtLink>
            </details>
            <details class="group border-t border-border" data-testid="nav-group-fleet" :open="navGroupOpen.fleet" @toggle="onNavGroupToggle('fleet', $event)">
              <summary :class="groupSummaryClass">{{ t('nav.sectionFleet') }}<ChevronDown class="h-3.5 w-3.5 transition-transform group-open:rotate-180" aria-hidden="true" /></summary>
              <NuxtLink
                :to="`/${projectSlug}/flows`"
                :class="[navLinkClass, activeParent === 'flows' && activeClass]"
                :active-class="activeClass"
              >
                <Rocket class="h-4 w-4 shrink-0" />
                {{ t('nav.flows') }}
              </NuxtLink>
              <NuxtLink
                :to="`/${projectSlug}/missions`"
                :class="[navLinkClass, activeParent === 'missions' && activeClass]"
                :active-class="activeClass"
              >
                <Target class="h-4 w-4 shrink-0" />
                {{ t('nav.missions') }}
              </NuxtLink>
              <NuxtLink
                :to="`/${projectSlug}/fleet/overview`"
                :class="navLinkClass"
                :active-class="activeClass"
              >
                <Gauge class="h-4 w-4 shrink-0" />
                {{ t('nav.projectFleetOverview') }}
              </NuxtLink>
              <NuxtLink
                :to="`/${projectSlug}/fleet/analytics`"
                :class="navLinkClass"
                :active-class="activeClass"
              >
                <BarChart3 class="h-4 w-4 shrink-0" />
                {{ t('nav.projectFleetAnalytics') }}
              </NuxtLink>
              <NuxtLink
                :to="`/${projectSlug}/fleet/schedules`"
                :class="[navLinkClass, activeParent === 'schedules' && activeClass]"
                :active-class="activeClass"
              >
                <CalendarClock class="h-4 w-4 shrink-0" />
                {{ t('nav.fleetSchedules') }}
              </NuxtLink>
              <NuxtLink
                :to="`/${projectSlug}/fleet/budgets`"
                :class="navLinkClass"
                :active-class="activeClass"
              >
                <Wallet class="h-4 w-4 shrink-0" />
                {{ t('nav.projectFleetBudgets') }}
              </NuxtLink>
            </details>
            <NuxtLink
              :to="`/${projectSlug}/settings`"
              :class="[navLinkClass, 'mt-1']"
              :active-class="activeClass"
            >
              <Settings class="h-4 w-4 shrink-0" />
              {{ t('nav.settings') }}
            </NuxtLink>
          </div>
        </template>
      </nav>

      <!-- Sidebar footer: Language + Theme switchers -->
      <div class="flex items-center gap-2 border-t border-border px-3 py-3">
        <LanguageSwitcher />
        <ThemeSwitcher />
      </div>
    </aside>

    <!-- Main area -->
    <div :inert="drawerActive" class="flex min-w-0 flex-1 flex-col" :class="[sidebarOpen ? 'lg:ml-56' : '', fillHeight ? 'h-dvh' : '']">
      <!-- Header -->
      <header class="sticky top-0 z-30 flex h-14 min-w-0 items-center justify-between gap-3 border-b border-border bg-background/90 px-4 backdrop-blur sm:px-6">
        <div class="flex min-w-0 items-center gap-2">
          <Button
            id="sidebar-toggle"
            variant="ghost"
            size="sm"
            class="h-9 w-9 p-0"
            aria-controls="primary-nav"
            :aria-expanded="sidebarOpen ? 'true' : 'false'"
            @click="setSidebar(!sidebarOpen)"
          >
            <span class="sr-only">{{ t('nav.toggleSidebar') }}</span>
            <Menu class="h-4 w-4" />
          </Button>

          <button
            type="button"
            class="flex h-9 min-w-0 cursor-pointer items-center gap-2 rounded-md border border-input bg-card px-3 text-sm text-muted-foreground transition-colors hover:border-ring hover:text-foreground sm:w-64"
            @click="paletteOpen = true"
          >
            <Search class="h-4 w-4 shrink-0" />
            <span class="hidden flex-1 truncate text-left sm:inline">{{ t('palette.trigger') }}</span>
            <span class="sr-only sm:hidden">{{ t('palette.trigger') }}</span>
            <kbd class="hidden rounded border border-border bg-muted px-1.5 font-mono text-[11px] sm:inline">⌘K</kbd>
          </button>
        </div>

        <div class="flex min-w-0 shrink items-center gap-3">
          <NotificationBell v-if="auth.user.value" />
          <FleetApprovalBadge v-if="auth.user.value" :key="projectSlug ?? ''" :slug="projectSlug ?? null" :viewing="viewedApproval" />
          <span class="hidden min-w-0 max-w-[16rem] flex-1 truncate text-sm text-muted-foreground md:inline">
            {{ auth.user.value?.email }}
          </span>
          <NuxtLink to="/settings/account" data-testid="header-account-link" class="text-sm text-muted-foreground hover:text-foreground">{{ t('nav.account') }}</NuxtLink>
          <Button
            variant="ghost"
            size="sm"
            @click="auth.logout()"
          >
            {{ t('common.logout') }}
          </Button>
        </div>
      </header>

      <!-- Breadcrumb bar -->
      <div
        v-if="breadcrumbItems.length > 1"
        class="flex items-center gap-2 border-b border-border px-4 py-2 sm:px-6"
      >
        <BackButton :to="backTo" />
        <AppBreadcrumb :items="breadcrumbItems" />
      </div>

      <!-- Page content -->
      <main id="main" tabindex="-1" class="px-4 py-4 sm:px-6" :class="fillHeight ? 'flex min-h-0 flex-1 flex-col' : ''">
        <slot />
      </main>
    </div>

    <CommandPalette v-if="auth.user.value" v-model:open="paletteOpen" :project-slug="projectSlug" :can-dispatch="!!projectSlug && dispatchProject === projectSlug" />
  </div>
</template>
