import { describe, expect, test, jest } from '@jest/globals'
import { nextTick } from 'vue'
import { extractApiError } from '../../composables/useApi'
import { mountSfc, webFile } from '../helpers/mount-sfc'

const page = webFile('pages', 'projects', 'new.vue')
const pendingRequest = { id: 'approval-1', permissionKey: 'project.create', status: 'pending' }

function mountWizard(create: jest.Mock) {
  const replace = jest.fn()
  const toastSuccess = jest.fn()
  const values = { query: {} }
  const mounted = mountSfc(page, {
    globals: {
      useRoute: () => values,
      useRouter: () => ({ replace, push: jest.fn() }),
      useI18n: () => ({ t: (key: string) => key }),
      useAppToast: () => ({ success: toastSuccess, error: jest.fn() }),
      useGlobalPermissions: () => ({ permissions: { value: { has: (key: string) => key === 'project.create' } } }),
      definePageMeta: () => undefined,
    },
    components: {
      Input: {
        inheritAttrs: false,
        props: ['modelValue', 'id', 'placeholder', 'type'],
        template: '<input v-bind="$attrs" :id="id" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
      },
      Textarea: {
        inheritAttrs: false,
        props: ['modelValue', 'id'],
        template: '<textarea v-bind="$attrs" :id="id" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
      },
      Button: { template: '<button><slot /></button>' },
      PageHeader: { props: ['title'], template: '<header>{{ title }}</header>' },
      ErrorState: { template: '<div />' },
    },
    alias: {
      '~/composables/useCreateProject': { useCreateProject: () => ({ create }) },
      '~/composables/useProjectRef': { useProjectRef: () => ({ id: null, name: null, load: async () => null }) },
      '~/composables/useProjectRepos': { useProjectRepos: () => ({ repos: [], loadFailed: false, pending: false, load: async () => undefined, append: () => undefined }) },
    },
  })
  return { mounted, replace, toastSuccess }
}

async function update(mounted: ReturnType<typeof mountWizard>['mounted'], id: string, value: string) {
  const handler = mounted.one(`[id="${id}"]`)?.props['onUpdate:modelValue'] as ((value: string) => void) | undefined
  if (!handler) throw new Error(`No update handler for ${id}: ${JSON.stringify(mounted.one(`[id="${id}"]`)?.props)}`)
  handler(value)
  await nextTick()
}

async function fillValidBasics(mounted: ReturnType<typeof mountWizard>['mounted']) {
  await update(mounted, 'project-wizard-name', 'Pulse')
}

async function submit(mounted: ReturnType<typeof mountWizard>['mounted']) {
  const handler = mounted.one('form')?.props.onSubmit as ((event: { preventDefault: () => void }) => Promise<void>)
  await handler({ preventDefault: () => undefined })
  await nextTick()
}

describe('project wizard submit', () => {
  test('AC-1 submits the current basics through the aliased create composable once', async () => {
    const create = jest.fn(async () => ({ kind: 'pending' as const, request: pendingRequest }))
    const { mounted } = mountWizard(create)
    await update(mounted, 'project-wizard-name', 'Pulse')
    await update(mounted, 'project-wizard-description', 'Alerts')
    expect(mounted.one('[id="project-wizard-name"]')?.props.value).toBe('Pulse')
    expect(mounted.one('[id="project-wizard-description"]')?.props.value).toBe('Alerts')
    await submit(mounted)
    expect(create).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledWith({ name: 'Pulse', slug: 'pulse', key: 'PULS', description: 'Alerts' })
  })

  test('AC-2 created project replaces the URL with the repos step', async () => {
    const create = jest.fn(async () => ({ kind: 'created' as const, project: { id: 'p1', slug: 'pulse', name: 'Pulse' } }))
    const { mounted, replace } = mountWizard(create)
    update(mounted, 'project-wizard-name', 'Pulse')
    await submit(mounted)
    expect(replace).toHaveBeenCalledWith({ path: '/projects/new', query: { project: 'pulse', step: 'repos' } })
  })

  test('AC-3 pending creation displays the pending approval message', async () => {
    const { mounted } = mountWizard(jest.fn(async () => ({ kind: 'pending' as const, request: pendingRequest })))
    await fillValidBasics(mounted)
    await submit(mounted)
    expect(mounted.text()).toContain('projects.wizard.pendingApproval')
  })

  test('AC-4 pending creation links to approvals', async () => {
    const { mounted } = mountWizard(jest.fn(async () => ({ kind: 'pending' as const, request: pendingRequest })))
    await fillValidBasics(mounted)
    await submit(mounted)
    const link = mounted.find('a').find((candidate) => candidate.props.href === '/approvals')
    expect(link && mounted.textOf(link)).toContain('projects.wizard.viewApprovals')
  })

  test('AC-5 pending creation does not navigate', async () => {
    const { mounted, replace } = mountWizard(jest.fn(async () => ({ kind: 'pending' as const, request: pendingRequest })))
    await fillValidBasics(mounted)
    await submit(mounted)
    expect(replace).not.toHaveBeenCalled()
  })

  test('AC-6 pending creation preserves the typed Name value', async () => {
    const { mounted } = mountWizard(jest.fn(async () => ({ kind: 'pending' as const, request: pendingRequest })))
    update(mounted, 'project-wizard-name', 'Pulse')
    await submit(mounted)
    expect(mounted.one('[id="project-wizard-name"]')?.props.value).toBe('Pulse')
  })

  test.each([
    ['slug conflict', Object.assign(new Error('slug conflict'), { status: 409 })],
    ['key conflict', Object.assign(new Error('key conflict'), { status: 409 })],
    ['bad request', Object.assign(new Error('bad request'), { status: 400 })],
    ['forbidden', Object.assign(new Error('forbidden'), { status: 403 })],
    ['network error', new Error('network unavailable')],
  ])('AC-7 rejected create (%s) renders extractApiError', async (_label, error) => {
    const { mounted } = mountWizard(jest.fn(async () => Promise.reject(error)))
    await fillValidBasics(mounted)
    await submit(mounted)
    const errorNode = mounted.one('[data-testid="project-wizard-error"]')
    expect(errorNode).toBeDefined()
    if (!errorNode) throw new Error('Expected project wizard error')
    expect(mounted.textOf(errorNode)).toBe(extractApiError(error))
  })

  test('AC-8 rejected creation preserves the typed Name value', async () => {
    const { mounted } = mountWizard(jest.fn(async () => Promise.reject(new Error('network unavailable'))))
    update(mounted, 'project-wizard-name', 'Pulse')
    await submit(mounted)
    expect(mounted.one('[id="project-wizard-name"]')?.props.value).toBe('Pulse')
  })

  test('AC-13 malformed success answer is shown through extractApiError', async () => {
    const error = new Error('Unexpected answer to POST /projects')
    const { mounted } = mountWizard(jest.fn(async () => Promise.reject(error)))
    await fillValidBasics(mounted)
    await submit(mounted)
    const errorNode = mounted.one('[data-testid="project-wizard-error"]')
    expect(errorNode).toBeDefined()
    if (!errorNode) throw new Error('Expected project wizard error')
    expect(mounted.textOf(errorNode)).toBe(extractApiError(error))
  })

  test('AC-14 pending creation does not emit a success toast', async () => {
    const { mounted, toastSuccess } = mountWizard(jest.fn(async () => ({ kind: 'pending' as const, request: pendingRequest })))
    await fillValidBasics(mounted)
    await submit(mounted)
    expect(toastSuccess).not.toHaveBeenCalled()
  })
})
