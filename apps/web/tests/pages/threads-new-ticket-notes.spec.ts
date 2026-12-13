import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { defineComponent, h, ref } from 'vue'
import { useField } from 'vee-validate'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'
import * as apiModule from '../../composables/useApi'
import { ApiError } from '../../composables/useApi'

const pageFile = webFile('components', 'fleet', 'threads', 'ProjectThreadForm.vue')
const FormField = defineComponent({
  props: { name: { type: String, required: true } },
  setup(props, { slots }) {
    const { value, handleChange, handleBlur, errorMessage } = useField<string>(() => props.name)
    return () => h('div', { 'data-field': props.name }, [...(slots.default?.({ componentField: { modelValue: value.value, 'onUpdate:modelValue': handleChange, onBlur: handleBlur } }) ?? []), errorMessage.value ? h('p', {}, errorMessage.value) : null])
  },
})
const Input = defineComponent({
  props: { modelValue: String }, emits: ['update:modelValue'],
  setup(props, { attrs, emit }) { return () => h('input', { ...attrs, value: props.modelValue, onInput: (e: Event) => emit('update:modelValue', (e.target as HTMLInputElement).value) }) },
})
const Textarea = defineComponent({
  props: { modelValue: String }, emits: ['update:modelValue'],
  setup(props, { attrs, emit }) { return () => h('textarea', { ...attrs, value: props.modelValue, onInput: (e: Event) => emit('update:modelValue', (e.target as HTMLTextAreaElement).value) }) },
})
function mountPage(query: Record<string, unknown> = {}, ticketError?: ApiError) {
  const g = globalThis as Record<string, unknown>
  const get = jest.fn(async (path: string) => {
    if (path.startsWith('/projects/web/tickets/') && ticketError) throw ticketError
    return path.startsWith('/projects/web/tickets/') ? { ref: 'WEB-3', title: 'Add CSV export', description: 'Export rows', status: 'CREATED' } : {}
  })
  const post = jest.fn(async (path: string) => path.endsWith('/messages') ? {} : { id: 'th9' })
  const api = () => ({ $api: { get, post, postRaw: jest.fn(async () => ({})) } })
  g.useApi = api
  g.window = { location: { origin: 'https://koda.test' } }
  const projectPermissions = projectPermissionsStub(['thread.create'])
  const mounted = mountSfc(pageFile, {
    components: { ...uiStubs, FormField, Input, Textarea }, fleetComponents: ['FleetNativeSelect'], alias: { '~/composables/useApi': apiModule },
    globals: {
      definePageMeta: () => undefined, useI18n: () => enI18n(), useAppToast: () => toastRecorder(), useApi: api,
      useRoute: () => ({ params: { project: 'web' }, query }), useRouter: () => ({ push: jest.fn(), replace: jest.fn() }), navigateTo: jest.fn(),
      useProjectPermissions: () => projectPermissions, useGlobalPermissions: () => ({ permissions: ref({ has: () => false }), pending: ref(false) }),
      useFleetDispatchOptions: () => ({ repos: ref([{ id: 'r1', projectId: 'p1', provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main' }]), runners: ref([{ id:'rn1', name:'runner', os:'linux', arch:'x64', labels:[], enabled:true, online:true, profiles:[], threadBackends:{ native:['m1'] }, projectThreads:false }]), moreRepos:ref(false), moreRunners:ref(false), settled:ref(true), load:jest.fn(async()=>undefined), profileOptions:ref([]), labelOptions:ref([]), repoName:(id:string)=>id, runnerName:(id:string|null)=>id }),
      useProjectSkills: () => ({ list: jest.fn(async () => []) }),
    },
  })
  const settle = async () => { for (let i=0;i<6;i++) { await new Promise(r=>setImmediate(r)); await Vue.nextTick() } }
  return { ...mounted, get, post, settle }
}
const mustNode = (node: FakeNode | undefined, label: string): FakeNode => { if (!node) throw new Error(`Missing ${label}`); return node }
const ticketCalls = (m: ReturnType<typeof mountPage>) => m.get.mock.calls.filter(([path]) => path.startsWith('/projects/web/tickets/'))
const nodeText = (node: FakeNode | undefined): string => node ? node.text + node.children.map(nodeText).join('') : ''
const submitWithInput = async (m: ReturnType<typeof mountPage>) => {
  for (const [name, value] of [['feature', 'f1'], ['title', 'T']] as const) {
    const node = mustNode(m.one(`[data-testid="thread-new-${name}"]`), name)
    ;(node.props.onInput as (e: unknown) => void)({ target: { value } })
  }
  const repo = mustNode(m.one('[data-testid="thread-new-repo"]'), 'repository select')
  ;(repo.props.onChange as (e: unknown) => void)({ target: { value: 'r1' } })
  await Vue.nextTick()
  await (mustNode(m.one('form'), 'form').props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: jest.fn() })
}

describe('project new-thread ticket fallback notes', () => {
  test('AC-1 and AC-2: no query makes no ticket request and shows no note', async () => {
    const m = mountPage(); await m.settle()
    expect(ticketCalls(m)).toHaveLength(0)
    expect(m.one('[data-testid="thread-new-ticket-note"]')).toBeUndefined()
    m.unmount()
  })
  test('AC-3 and AC-4: invalid ref makes no request and renders the invalid note', async () => {
    const m = mountPage({ ticket: 'not a ref' }); await m.settle()
    expect(ticketCalls(m)).toHaveLength(0)
    expect(nodeText(m.one('[data-testid="thread-new-ticket-note"]'))).toBe('That ticket link is not valid, so nothing was filled in.')
    m.unmount()
  })
  test('AC-5 and AC-6: 404 renders unavailable note and leaves title empty', async () => {
    const m = mountPage({ ticket: 'WEB-3' }, new ApiError(404, 'missing', undefined, 404)); await m.settle()
    expect(nodeText(m.one('[data-testid="thread-new-ticket-note"]'))).toBe('The ticket could not be loaded, so nothing was filled in.')
    expect(m.one('[data-testid="thread-new-title"]')?.props.value).toBe('')
    m.unmount()
  })
  test('AC-7: 500 renders unavailable note', async () => {
    const m = mountPage({ ticket: 'WEB-3' }, new ApiError(500, 'failure', undefined, 500)); await m.settle()
    expect(nodeText(m.one('[data-testid="thread-new-ticket-note"]'))).toBe('The ticket could not be loaded, so nothing was filled in.')
    m.unmount()
  })
  test('AC-8: invalid ref does not prevent ordinary thread creation', async () => {
    const m = mountPage({ ticket: 'not a ref' }); await m.settle(); await submitWithInput(m)
    const creates = m.post.mock.calls.filter(([path]) => path === '/projects/web/threads')
    expect(creates).toHaveLength(1)
    expect(creates[0]?.[1]).toMatchObject({ feature: 'f1', title: 'T' })
    m.unmount()
  })
  test('AC-9: failed ticket lookup does not prevent ordinary thread creation', async () => {
    const m = mountPage({ ticket: 'WEB-3' }, new ApiError(404, 'missing', undefined, 404)); await m.settle(); await submitWithInput(m)
    const creates = m.post.mock.calls.filter(([path]) => path === '/projects/web/threads')
    expect(creates).toHaveLength(1)
    expect(creates[0]?.[1]).toMatchObject({ feature: 'f1', title: 'T' })
    m.unmount()
  })
})
