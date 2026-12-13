import { describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { defineComponent, h, ref } from 'vue'
import { useField } from 'vee-validate'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import { projectPermissionsStub } from '../helpers/permission-nav'
import * as apiModule from '../../composables/useApi'

const pageFile = webFile('components', 'fleet', 'threads', 'ProjectThreadForm.vue')
const ticket = { ref: 'WEB-3', title: 'Add CSV export', description: 'Export rows', status: 'CREATED' }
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
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}
function mountPage(query: Record<string, unknown> = { ticket: 'WEB-3' }, permissionKeys = ['thread.create'], pending = false, getAnswer: Promise<unknown> = Promise.resolve(ticket)) {
  const g = globalThis as Record<string, unknown>
  const get = jest.fn(async (path: string) => path.startsWith('/projects/web/tickets/') ? await getAnswer : {})
  const post = jest.fn(async (path: string) => path.endsWith('/messages') ? {} : { id: 'th9' })
  const api = () => ({ $api: { get, post, postRaw: jest.fn(async () => ({})) } })
  g.useApi = api
  g.window = { location: { origin: 'https://koda.test' } }
  const projectPermissions = projectPermissionsStub(permissionKeys, { pending })
  const mounted = mountSfc(pageFile, {
    components: { ...uiStubs, FormField, Input, Textarea },
    fleetComponents: ['FleetNativeSelect'],
    alias: { '~/composables/useApi': apiModule },
    globals: {
      definePageMeta: () => undefined, useI18n: () => enI18n(), useAppToast: () => toastRecorder(), useApi: api,
      useRoute: () => ({ params: { project: 'web' }, query }), useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
      navigateTo: jest.fn(), useProjectPermissions: () => projectPermissions,
      useGlobalPermissions: () => ({ permissions: ref({ has: () => false }), pending: ref(false) }),
      useFleetDispatchOptions: () => ({ repos: ref([{ id: 'r1', projectId: 'p1', provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main' }]), runners: ref([{ id:'rn1', name:'runner', os:'linux', arch:'x64', labels:[], enabled:true, online:true, profiles:[], threadBackends:{ native:['m1'] }, projectThreads:false }]), moreRepos:ref(false), moreRunners:ref(false), settled:ref(true), load:jest.fn(async()=>undefined), profileOptions:ref([]), labelOptions:ref([]), repoName:(id:string)=>id, runnerName:(id:string|null)=>id }),
      useProjectSkills: () => ({ list: jest.fn(async () => []) }),
    },
  })
  const settle = async () => { for (let i=0;i<6;i++) { await new Promise(r=>setImmediate(r)); await Vue.nextTick() } }
  return { ...mounted, get, post, settle, projectPermissions }
}
const mustNode = (node: FakeNode | undefined, label: string): FakeNode => {
  if (!node) throw new Error(`Missing ${label}`)
  return node
}
const fieldValue = (app: ReturnType<typeof mountPage>, name: string) => app.one(`[data-testid="thread-new-${name === 'firstMessage' ? 'first-message' : name}"]`)?.props.value

describe('project new-thread ticket prefill', () => {
  test('AC-1, AC-2, AC-3, AC-4: normalizes the ref and prefills title, first message and feature', async () => {
    const m = mountPage({ ticket: 'web-3' })
    await m.settle()
    expect(m.get.mock.calls.filter(([path]) => path.startsWith('/projects/web/tickets/')).map(([path]) => path)).toEqual(['/projects/web/tickets/WEB-3'])
    expect(fieldValue(m, 'title')).toBe('WEB-3: Add CSV export')
    expect(fieldValue(m, 'firstMessage')).toBe('WEB-3: Add CSV export\n\nExport rows\n\nTicket: https://koda.test/web/tickets/WEB-3')
    expect(fieldValue(m, 'feature')).toBe('web-3-add-csv-export')
    m.unmount()
  })
  test('US-008 AC-4: submits the prefilled values and sends the same first message', async () => {
    const m = mountPage()
    await m.settle()
    const repo = mustNode(m.one('[data-testid="thread-new-repo"]'), 'repository select')
    ;(repo.props.onChange as (e: unknown) => void)({ target: { value: 'r1' } })
    await Vue.nextTick()
    const form = mustNode(m.one('form'), 'create form')
    await (form.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: jest.fn() })
    expect(m.post.mock.calls[0]).toMatchObject(['/projects/web/threads', { title: 'WEB-3: Add CSV export', feature: 'web-3-add-csv-export', ticketRef: 'WEB-3' }])
    expect(m.post.mock.calls[1]).toMatchObject(['/projects/web/threads/th9/messages', { text: 'WEB-3: Add CSV export\n\nExport rows\n\nTicket: https://koda.test/web/tickets/WEB-3' }])
    m.unmount()
  })
  test('US-008 AC-5: a CLOSED ticket is submitted without ticketRef', async () => {
    const m = mountPage({ ticket: 'WEB-3' }, ['thread.create'], false, Promise.resolve({ ...ticket, status: 'CLOSED' }))
    await m.settle()
    const repo = mustNode(m.one('[data-testid="thread-new-repo"]'), 'repository select')
    ;(repo.props.onChange as (e: unknown) => void)({ target: { value: 'r1' } })
    await Vue.nextTick()
    const form = mustNode(m.one('form'), 'create form')
    await (form.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: jest.fn() })
    expect(m.post.mock.calls[0][1]).not.toHaveProperty('ticketRef')
    m.unmount()
  })
  test('US-008 AC-6: a failed ticket read leaves create unlinked', async () => {
    const m = mountPage({ ticket: 'WEB-3' }, ['thread.create'], false, Promise.reject(new Error('unavailable')))
    await m.settle()
    const repo = mustNode(m.one('[data-testid="thread-new-repo"]'), 'repository select')
    ;(repo.props.onChange as (e: unknown) => void)({ target: { value: 'r1' } })
    const title = mustNode(m.one('[data-testid="thread-new-title"]'), 'title input')
    ;(title.props.onInput as (e: unknown) => void)({ target: { value: 'Manual title' } })
    const feature = mustNode(m.one('[data-testid="thread-new-feature"]'), 'feature input')
    ;(feature.props.onInput as (e: unknown) => void)({ target: { value: 'manual-feature' } })
    await Vue.nextTick()
    const form = mustNode(m.one('form'), 'create form')
    await (form.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: jest.fn() })
    expect(m.post.mock.calls[0][1]).not.toHaveProperty('ticketRef')
    m.unmount()
  })
  test('AC-7, AC-8: preserves title and feature entered while the GET is pending', async () => {
    const answer = deferred<unknown>()
    const m = mountPage({ ticket: 'WEB-3' }, ['thread.create'], false, answer.promise)
    await m.settle()
    const title = mustNode(m.one('[data-testid="thread-new-title"]'), 'title input')
    ;(title.props.onInput as (e: unknown) => void)({ target: { value: 'Mine' } })
    const feature = mustNode(m.one('[data-testid="thread-new-feature"]'), 'feature input')
    ;(feature.props.onInput as (e: unknown) => void)({ target: { value: 'mine' } })
    answer.resolve(ticket)
    await m.settle()
    expect(fieldValue(m, 'title')).toBe('Mine')
    expect(fieldValue(m, 'feature')).toBe('mine')
    m.unmount()
  })
  test('AC-9, AC-10: waits for permission keys before issuing the one ticket request', async () => {
    const m = mountPage({ ticket: 'WEB-3' }, ['thread.create'], true)
    await m.settle()
    expect(m.get.mock.calls.filter(([path]) => path.startsWith('/projects/web/tickets/'))).toHaveLength(0)
    m.projectPermissions.pending.value = false
    await m.settle()
    expect(m.get.mock.calls.filter(([path]) => path.startsWith('/projects/web/tickets/')).map(([path]) => path)).toEqual(['/projects/web/tickets/WEB-3'])
    m.unmount()
  })
  test('AC-11: does not request a ticket without thread.create permission', async () => {
    const m = mountPage({ ticket: 'WEB-3' }, [])
    await m.settle()
    expect(m.get.mock.calls.filter(([path]) => path.startsWith('/projects/web/tickets/'))).toHaveLength(0)
    m.unmount()
  })
})
