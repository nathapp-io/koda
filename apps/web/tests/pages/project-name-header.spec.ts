import { describe, expect, it, jest } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { ref } from 'vue'

const inert = { render: () => null }
const globals = {
  useI18n: () => ({ t: (key: string) => key }),
  useRoute: () => ({ params: { project: 'audit-probe' }, path: '/audit-probe' }),
  useRouter: () => ({ push: jest.fn() }),
  useApi: () => ({ $api: { get: jest.fn(async () => ({ records: [], hasNext: false })) } }),
  useAppToast: () => ({ error: jest.fn() }),
  useAsyncData: () => ({ data: ref({ records: [], hasNext: false }), pending: ref(false), error: ref(null), refresh: async () => undefined }),
  useProjectEvents: () => undefined,
}

describe('US-009 project identity labels', () => {
  it('AC-1: board title updates from the project name', async () => {
    const projectName = ref<string | null>(null)
    const mounted = mountSfc(webFile('pages', '[project]', 'index.vue'), {
      globals,
      alias: { '~/composables/useVisiblePolling': { useVisiblePolling: () => ({ start: () => undefined, stop: () => undefined }) }, '~/composables/useProjectRef': { useProjectRef: () => ({ load: async () => { projectName.value = 'Audit Probe' }, name: projectName }) } },
      components: { PageHeader: { props: ['title'], template: '<h1>{{ title }}</h1>' }, LoadingState: inert, ErrorState: inert, Button: inert, TicketBoard: inert, CreateTicketDialog: inert, ImportIssueDialog: inert },
    })
    await Promise.resolve()
    expect(mounted.text()).toContain('Audit Probe')
    mounted.unmount()
  })

  it('AC-2 and AC-3: failed project read keeps slug title without toast', async () => {
    const toastError = jest.fn()
    const mounted = mountSfc(webFile('pages', '[project]', 'index.vue'), {
      globals: { ...globals, useAppToast: () => ({ error: toastError }) },
      alias: { '~/composables/useVisiblePolling': { useVisiblePolling: () => ({ start: () => undefined, stop: () => undefined }) }, '~/composables/useProjectRef': { useProjectRef: () => ({ load: async () => { throw Error('no') }, name: ref(null) }) } },
      components: { PageHeader: { props: ['title'], template: '<h1>{{ title }}</h1>' }, LoadingState: inert, ErrorState: inert, Button: inert, TicketBoard: inert, CreateTicketDialog: inert, ImportIssueDialog: inert },
    })
    expect(mounted.text()).toContain('audit-probe')
    await Promise.resolve()
    expect(toastError).not.toHaveBeenCalled()
    mounted.unmount()
  })

  it('AC-4 to AC-7: emits only names present in loaded lists and refetches a missing slug', async () => {
    const responses = [[{ id: 'p1', slug: 'pulse', name: 'Pulse' }, { id: 'p2', slug: 'ops', name: 'Ops' }], [{ id: 'p3', slug: 'new-one', name: 'New One' }], []]
    const get = jest.fn(async () => responses.shift() ?? [])
    const mounted = mountSfc(webFile('components', 'ProjectSwitcher.vue'), {
      props: { current: 'pulse' }, globals: { useI18n: () => ({ t: (x: string) => x }), useApi: () => ({ $api: { get } }), useRoute: () => ({ path: '/pulse' }) },
    })
    const take = () => mounted.emitted('current-name').map((args) => args[0])
    await Promise.resolve(); await Promise.resolve()
    expect(take()).toContainEqual({ slug: 'pulse', name: 'Pulse' })
    mounted.setProps({ current: 'ops' }); await Promise.resolve()
    expect(take()).toContainEqual({ slug: 'ops', name: 'Ops' })
    expect(get).toHaveBeenCalledTimes(1)
    mounted.setProps({ current: 'new-one' }); await Promise.resolve(); await Promise.resolve()
    expect(take()).toContainEqual({ slug: 'new-one', name: 'New One' })
    mounted.setProps({ current: 'gone' }); await Promise.resolve(); await Promise.resolve()
    expect(take().filter((item) => (item as { slug: string }).slug === 'gone')).toHaveLength(0)
    mounted.unmount()
  })
})
