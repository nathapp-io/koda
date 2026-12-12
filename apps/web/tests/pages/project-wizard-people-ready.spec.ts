import { describe, expect, test, jest } from '@jest/globals'
import { h, nextTick, reactive, ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'

const page = webFile('pages', 'projects', 'new.vue')
async function flush() { await Promise.resolve(); await nextTick(); await Promise.resolve(); await nextTick(); await Promise.resolve(); await nextTick() }

function mountWizard(options: { step?: string; globalAgent?: boolean; permissionPending?: boolean; keys?: string[]; items?: { key: string; done: boolean }[]; delayedProject?: boolean } = {}) {
  const route = reactive({ query: { project: 'pulse', step: options.step ?? 'people' } })
  const permissionSet = ref(new Set(options.keys ?? []))
  const permissionPending = ref(Boolean(options.permissionPending))
  const statusLoad = jest.fn(async () => undefined)
  const statusCan = ref<((key: string) => boolean) | null>(null)
  const items = ref(options.items ?? [])
  const projectPromise = options.delayedProject
    ? new Promise<{ id: string; name: string }>((resolve) => { setTimeout(() => resolve({ id: 'p1', name: 'Pulse' }), 20) })
    : Promise.resolve({ id: 'p1', name: 'Pulse' })
  const get = jest.fn(() => projectPromise)
  // Mount counters: the panels capture their slug in a composable at setup, so a project switch has
  // to remount them rather than only re-render their props.
  const invitesMounts = ref(0)
  const cardMounts = ref(0)
  const components = {
    PageHeader: { props: ['title'], template: '<header>{{ title }}</header>' },
    ProjectMembersPanel: { props: ['slug', 'projectId'], template: '<div data-testid="members-panel" :data-slug="slug" :data-project-id="projectId" />' },
    ProjectInvitesPanel: {
      props: ['slug'],
      setup(props: { slug: string }) { invitesMounts.value += 1; return () => h('div', { 'data-testid': 'invites-panel', 'data-slug': props.slug }) },
    },
    SettingsKnowledgeCard: {
      props: ['slug'],
      setup(props: { slug: string }) { cardMounts.value += 1; return () => h('div', { 'data-testid': 'knowledge-card', 'data-slug': props.slug }) },
    },
    ErrorState: { template: '<div />' },
    NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
    Button: { setup(_props: unknown, { attrs, slots }: { attrs: Record<string, unknown>; slots: { default?: () => unknown } }) { return () => h('button', attrs, slots.default?.() as never) } },
    Input: { template: '<input />' }, Textarea: { template: '<textarea />' },
  }
  const mounted = mountSfc(page, {
    globals: {
      useRoute: () => route,
      useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
      useI18n: () => ({ t: (key: string) => key }),
      useGlobalPermissions: () => ({ permissions: ref({ has: (key: string) => key === 'agent.create' && Boolean(options.globalAgent) }) }),
      useProjectPermissionsFor: () => ({ permissions: permissionSet, pending: permissionPending }),
      definePageMeta: () => undefined,
    },
    alias: {
      '~/composables/useCreateProject': { useCreateProject: () => ({ create: jest.fn() }) },
      '~/composables/useProjectRef': { useProjectRef: () => { const name = ref<string | null>(null); const id = ref<string | null>(null); return { name, id, load: jest.fn(async () => { const project = await get(); name.value = project.name; id.value = project.id; return id.value }) } } },
      '~/composables/useProjectRepos': { useProjectRepos: () => ({ repos: ref([]), hasMore: ref(false), loadingMore: ref(false), loadFailed: ref(false), pending: ref(false), load: jest.fn(), loadMore: jest.fn(), append: jest.fn() }) },
      '~/composables/useProjectSetupStatus': { useProjectSetupStatus: (_slug: () => string, can: (key: string) => boolean) => { statusCan.value = can; return { items, pending: ref(false), load: statusLoad } } },
    },
    components,
  })
  return { mounted, route, statusLoad, statusCan, permissionSet, permissionPending, get, invitesMounts, cardMounts }
}

describe('Project wizard people and ready steps', () => {
  test('AC-1 renders member panel with slug and resolved project id', async () => {
    const w = mountWizard(); await flush()
    expect(w.mounted.one('[data-testid="members-panel"]')?.props['data-slug']).toBe('pulse'); expect(w.mounted.one('[data-testid="members-panel"]')?.props['data-project-id']).toBe('p1')
  })
  test('AC-2 does not render members before project lookup resolves', async () => {
    const w = mountWizard({ delayedProject: true }); expect(w.mounted.one('[data-testid="members-panel"]')).toBeUndefined()
  })
  test('AC-3 renders invites with slug', async () => { const w = mountWizard(); await flush(); expect(w.mounted.one('[data-testid="invites-panel"]')?.props['data-slug']).toBe('pulse') })
  test('AC-4 links to create agent when permission is held', async () => { const w = mountWizard({ globalAgent: true }); expect(w.mounted.find('a').some(a => a.props.href === '/agents' && w.mounted.textOf(a).includes('projects.wizard.createAgent'))).toBe(true) })
  test('AC-5 hides create agent link without permission', async () => { const w = mountWizard(); expect(w.mounted.find('a').some(a => a.props.href === '/agents')).toBe(false) })
  test('AC-6 renders people hint', async () => { const w = mountWizard(); expect(w.mounted.text()).toContain('projects.wizard.peopleHint') })
  test('AC-7 does not load status while permissions are pending', async () => { const w = mountWizard({ step: 'ready', permissionPending: true }); await flush(); expect(w.statusLoad).not.toHaveBeenCalled() })
  test('AC-8 loads status once permissions resolve', async () => { const w = mountWizard({ step: 'ready', permissionPending: true }); await flush(); w.permissionPending.value = false; await nextTick(); expect(w.statusLoad).toHaveBeenCalledTimes(1) })
  test('AC-9 status can callback reads the resolved permission set', async () => { const w = mountWizard({ step: 'ready', permissionPending: true }); await flush(); w.permissionSet.value = new Set(['fleet.repo.read']); w.permissionPending.value = false; await nextTick(); expect(w.statusCan.value?.('fleet.repo.read')).toBe(true) })
  test('AC-10 renders one labelled row per setup item', async () => { const w = mountWizard({ step: 'ready', items: [{ key: 'repos', done: true }, { key: 'agents', done: false }] }); const reposRow = w.mounted.one('[data-testid="project-ready-repos"]'); const agentsRow = w.mounted.one('[data-testid="project-ready-agents"]'); expect(reposRow).toBeDefined(); expect(agentsRow).toBeDefined(); if (!reposRow || !agentsRow) return; expect(w.mounted.textOf(reposRow)).toContain('projects.setup.items.repos'); expect(w.mounted.textOf(agentsRow)).toContain('projects.setup.items.agents') })
  test('AC-10 model item renders its Ready label and todo state', async () => {
    const w = mountWizard({ step: 'ready', items: [{ key: 'model', done: false }] })
    const row = w.mounted.one('[data-testid="project-ready-model"]')
    expect(row).toBeDefined()
    if (!row) return
    expect(w.mounted.textOf(row)).toContain('projects.setup.items.model')
    expect(w.mounted.textOf(row)).toContain('projects.setup.todo')
  })
  test('AC-11 shows done state for completed item', async () => { const w = mountWizard({ step: 'ready', items: [{ key: 'repos', done: true }] }); expect(w.mounted.text()).toContain('projects.setup.done') })
  test('AC-12 shows todo state for incomplete item', async () => { const w = mountWizard({ step: 'ready', items: [{ key: 'repos', done: false }] }); expect(w.mounted.text()).toContain('projects.setup.todo') })
  test('AC-13 renders knowledge card with project slug', async () => { const w = mountWizard({ step: 'ready' }); expect(w.mounted.one('[data-testid="knowledge-card"]')?.props['data-slug']).toBe('pulse') })

  test('changing only the project query remounts the slug-bound invites panel', async () => {
    const w = mountWizard({ step: 'people' })
    await flush()
    expect(w.invitesMounts.value).toBe(1)
    w.route.query = { project: 'ops', step: 'people' }
    await flush()
    expect(w.invitesMounts.value).toBe(2)
    expect(w.mounted.one('[data-testid="invites-panel"]')?.props['data-slug']).toBe('ops')
  })

  test('changing only the project query remounts the knowledge card on the ready step', async () => {
    const w = mountWizard({ step: 'ready' })
    await flush()
    expect(w.cardMounts.value).toBe(1)
    w.route.query = { project: 'ops', step: 'ready' }
    await flush()
    expect(w.cardMounts.value).toBe(2)
    expect(w.mounted.one('[data-testid="knowledge-card"]')?.props['data-slug']).toBe('ops')
  })
})
