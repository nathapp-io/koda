import { describe, expect, test } from '@jest/globals'
import * as Vue from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import type { ThreadDetailDto } from '~/lib/thread-types'
import { buildFlowStartSchema } from '~/lib/fleet-flow-start-form'

/** thread-grow-in-place US-015: the last Publish belongs to the REPO thread's one worktree, so `over.lastWrite` goes there. */
const worktree = (lastWrite: unknown = null) => ({ id:'tw1', threadId:'t', repoId:'r', repo:'acme/app', feature:'f-min', baseRef:'main', specPath:'.nax/features/f-min/spec.md', writtenPaths:[], publishedSha:null, specPublished:true, lastWrite, stale:false, prUrl:null, prNumber:null, prError:null, prReviewJobId:null, prReviewError:null, handoff:{plan:null,run:null} })
const thread = (over: Record<string, unknown> = {}): ThreadDetailDto => { const { lastWrite, ...rest } = over; return { id:'t', repoId:'r', baseRef:'main', feature:'f-min', title:'title', createdById:'u', runnerId:'r', backend:{kind:'native',model:'m'}, status:'ACTIVE', archivedAt:null, skills:[], maxCostUsd:'5', costUsd:'0', tokens:null, specPath:'.nax/features/f-min/spec.md', pendingQuestion:null, session:null, lastActivityAt:'', createdAt:'', activeJob:null, sendRefusal:null, worktrees:[worktree(lastWrite)], handoff:{plan:null,run:null}, ...rest } }
const { t } = enI18n()
/** #849: stands for the real picker, which has its own spec; it reads the ticket list on mount. */
const pickerStub = { name:'FleetTicketPicker', props:['slug','modelValue','testId'], emits:['update:modelValue','update:pending'], template:'<div :data-testid="testId" :data-tickets="modelValue.join()" />' }
const mount = (th = thread(), viewerId = 'u') => mountSfc(webFile('components','fleet','threads','ThreadStartFlowDialog.vue'), {props:{open:true,slug:'web',thread:th,viewerId},components:{...uiStubs,FleetTicketPicker:pickerStub},globals:{useI18n:()=>enI18n()}})
const settle = async () => { for(let i=0;i<4;i++){await Vue.nextTick(); await new Promise(r=>setImmediate(r))} }
const inputs = (app: ReturnType<typeof mount>, id: string) => app.find(`[data-testid="${id}"]`)
const edit = async (app: ReturnType<typeof mount>, id: string, index: number, value: string) => { const n=inputs(app,id)[index]; const fn=n?.props.onInput; if(typeof fn==='function') (fn as (e:{target:{value:string}})=>void)({target:{value}}); await settle() }
const submit = async (app: ReturnType<typeof mount>) => { const fn=app.one('[data-testid="flow-start-form"]')?.props.onSubmit; if(typeof fn==='function') (fn as (e:Event)=>void)({preventDefault:()=>undefined} as unknown as Event); await settle() }
// The form's alert is the only validation surface: its own text must BE the first translated issue,
// not merely appear somewhere in the dialog (a stray echo of the message elsewhere must not satisfy it).
const alertText = (app: ReturnType<typeof mount>): string => { const alerts=app.find('[role="alert"]'); expect(alerts).toHaveLength(1); const alert=alerts[0]; return alert===undefined?'':app.textOf(alert) }
const duplicate = async (app: ReturnType<typeof mount>) => { const add=app.one('[data-testid="flow-start-add-row"]')?.props.onClick; if(typeof add==='function') (add as ()=>void)(); await settle(); await edit(app,'flow-start-feature',1,'f-min'); await edit(app,'flow-start-spec-path',1,'.nax/features/f-min/spec.md'); await submit(app) }
describe('US-007 ThreadStartFlowDialog submit',()=>{
 test('AC-1..4 defaults roles and cap',async()=>{const app=mount(thread({backend:{kind:'native',model:'opencode-go/deepseek-v4.1-flash'},preApproval:{userId:'u',at:'2026-11-09T06:36:35.837Z',costCapUsd:'3.0000'}}));expect(inputs(app,'flow-start-reviewer')[0]?.props.value).toBe('opencode-go/deepseek-v4.1-flash');expect(inputs(app,'flow-start-supervisor')[0]?.props.value).toBe('opencode-go/deepseek-v4.1-flash');expect(inputs(app,'flow-start-cost-cap')[0]?.props.value).toBe(3);app.unmount();const noTick=mount();expect(inputs(noTick,'flow-start-cost-cap')[0]?.props.value).toBe(5);noTick.unmount()})
 test('AC-5..7 duplicate shows alert, emits nothing and edit clears alert',async()=>{const app=mount();await duplicate(app);expect(alertText(app)).toBe(t('fleet.flows.start.validation.featureDuplicate'));expect(app.emitted('submit')).toHaveLength(0);await edit(app,'flow-start-reviewer',0,'new-role');expect(app.find('[role="alert"]')).toHaveLength(0);app.unmount()})
 test('AC-8 successful parsed submission emits body',async()=>{const app=mount(thread({lastWrite:{kind:'published',paths:['.nax/features/f-clamp/spec.md']}}));await edit(app,'flow-start-reviewer',0,'m');await edit(app,'flow-start-supervisor',0,'m');const fn=app.one('[data-testid="flow-start-form"]')?.props.onSubmit;if(typeof fn==='function') (fn as (e:Event)=>void)({preventDefault:()=>undefined} as unknown as Event);await settle();expect(app.emitted('submit')).toEqual([[{features:[{feature:'f-min',specPath:'.nax/features/f-min/spec.md',dependsOn:[],tickets:[]},{feature:'f-clamp',specPath:'.nax/features/f-clamp/spec.md',dependsOn:['f-min'],tickets:[]}],roles:{reviewer:'m',supervisor:'m'},costCapUsd:5}]]);app.unmount()})
 test('AC-9..13 tick hints',async()=>{const check=async(th:ThreadDetailDto,viewer='u',cap?:string)=>{const app=mount(th,viewer);if(cap!==undefined){const n=inputs(app,'flow-start-cost-cap')[0];const fn=n?.props.onInput;if(typeof fn==='function')(fn as (e:{target:{value:string}})=>void)({target:{value:cap}})}await settle();const text=app.text();app.unmount();return text};const tick={userId:'u1',at:'2026-11-09T06:36:35.837Z',costCapUsd:'3.0000'};expect(await check(thread())).toContain(t('fleet.flows.start.tick.none'));expect(await check(thread({preApproval:tick}), 'u1')).toContain(t('fleet.flows.start.tick.covers'));expect(await check(thread({preApproval:tick}), 'u1','4')).toContain(t('fleet.flows.start.tick.exceeded'));expect(await check(thread({preApproval:tick,createdById:'u3'}),'u2')).toContain(t('fleet.flows.start.tick.notYours'));expect(await check(thread({preApproval:tick,createdById:'u2'}),'u2')).toContain(t('fleet.flows.start.tick.covers'))})
 test('AC-14..15 each remaining invalid category shows its first issue and blocks submit',async()=>{const cases=[{field:'flow-start-spec-path',value:'0',key:'specPath'},{field:'flow-start-reviewer',value:'bad role',key:'role'},{field:'flow-start-cost-cap',value:'0',key:'costCap'}];for(const scenario of cases){const app=mount();await edit(app,scenario.field,0,scenario.value);await submit(app);expect(alertText(app)).toBe(t(`fleet.flows.start.validation.${scenario.key}`));expect(app.emitted('submit')).toHaveLength(0);app.unmount()}})
 test('AC-14 invalid dependency shows only its translated issue and blocks submit',async()=>{const app=mount(thread({lastWrite:{kind:'published',paths:['.nax/features/f-clamp/spec.md']}}));await edit(app,'flow-start-feature',0,' f-min ');await submit(app);expect(alertText(app)).toBe(t('fleet.flows.start.validation.dependsOn'));expect(app.emitted('submit')).toHaveLength(0);app.unmount()})
 test('AC-14 dependency schema returns its translated issue',()=>{const schema=buildFlowStartSchema(t);const invalid={features:[{feature:'f-min',specPath:'.nax/features/f-min/spec.md',dependsOn:[]},{feature:'f-max',specPath:'.nax/features/f-max/spec.md',dependsOn:['missing']}],roles:{reviewer:'m',supervisor:'m'},costCapUsd:5};const result=schema.safeParse(invalid);expect(result.success).toBe(false);if(!result.success)expect(result.error.issues[0]?.message).toBe(t('fleet.flows.start.validation.dependsOn'))})
 test('AC-14..15 invalid feature shows first issue and emits nothing',async()=>{const app=mount();await edit(app,'flow-start-feature',0,'bad name');await submit(app);expect(alertText(app)).toBe(t('fleet.flows.start.validation.feature'));expect(app.emitted('submit')).toHaveLength(0);app.unmount()})
 test('AC-14 reports the earliest row issue when an earlier row refinement and a later row field both fail',async()=>{const app=mount(thread({feature:'a',specPath:'.nax/features/a/spec.md',lastWrite:{kind:'published',paths:['.nax/features/b/spec.md','.nax/features/c/spec.md']}}));await edit(app,'flow-start-feature',0,' a ');await edit(app,'flow-start-spec-path',2,'docs/spec.txt');await submit(app);expect(alertText(app)).toBe(t('fleet.flows.start.validation.dependsOn'));expect(app.emitted('submit')).toHaveLength(0);app.unmount()})
})

describe('mock-flow-checks: the single-flow start of a spec with no mock', () => {
  const gapThread = (uiMockGap: string | null) => thread({ worktrees: [{ ...worktree(), uiMockGap }] })
  const submitted = async (app: ReturnType<typeof mount>) => { await submit(app); return (app.emitted('submit')[0] as unknown[])[0] }
  const gapText = (app: ReturnType<typeof mount>) => { const node = app.one('[data-testid="flow-start-mock-gap"]'); return node === undefined ? null : app.textOf(node) }
  const label = (app: ReturnType<typeof mount>) => app.textOf(app.one('[data-testid="flow-start-submit"]') as never)

  test.each([
    ['changes', 'This spec changes UI, and no approved mock is committed with it.'],
    ['undeclared', 'This spec does not say whether it changes UI, and no approved mock is committed with it.'],
  ])('a %s gap says so, offers Start anyway and emits the acknowledgement', async (uiMockGap, sentence) => {
    const app = mount(gapThread(uiMockGap))
    expect(gapText(app)).toBe(sentence)
    expect(app.text()).toContain('Publish an approved mock first, or start without one.')
    expect(label(app)).toBe('Start anyway')
    expect(app.one('[data-testid="flow-start-submit"]')?.props.disabled).toBeUndefined()
    expect(await submitted(app)).toHaveProperty('ackNoMock', true)
    app.unmount()
  })

  test.each([[null], ['a_newer_gap']])('gap %s leaves the dialog and the body as before', async (uiMockGap) => {
    const app = mount(gapThread(uiMockGap))
    expect(gapText(app)).toBeNull()
    expect(label(app)).toBe(t('fleet.flows.start.submit'))
    expect(await submitted(app)).not.toHaveProperty('ackNoMock')
    app.unmount()
  })
})

describe('#765: the single-flow start of a spec that does not name a committed mock', () => {
  const PATHS = ['.nax/features/f-min/mocks/inbox-empty.html', '.nax/features/f-min/mocks/inbox.html']
  const NOTICE = 'An approved mock is committed, and the published spec does not name its path.'
  /** A published worktree with nothing left to publish, so the notice is about the spec a start would use. */
  const published = (over: Record<string, unknown> = {}) => ({ ...worktree(), publishedSha: 'sha', mocksAhead: false, ...over })
  const unnamedThread = (over: Record<string, unknown> = {}) => thread({ worktrees: [published(over)] })
  const notice = (app: ReturnType<typeof mount>) => app.one('[data-testid="flow-start-mock-unnamed"]')
  const paths = (app: ReturnType<typeof mount>) => app.find('[data-testid="flow-start-mock-unnamed-path"]').map(node => app.textOf(node))
  const submitted = async (app: ReturnType<typeof mount>) => { await submit(app); return (app.emitted('submit')[0] as unknown[])[0] }

  test('says so, lists each path, and leaves the submit control and the body exactly as without it', async () => {
    const plain = mount(unnamedThread())
    const plainBody = await submitted(plain)
    plain.unmount()

    const app = mount(unnamedThread({ mockRefsUnnamed: PATHS }))
    expect(app.textOf(notice(app) as never)).toContain(NOTICE)
    expect(app.textOf(notice(app) as never)).toContain('Ask the agent to name it in each story it covers, then publish again.')
    expect(paths(app)).toEqual(PATHS)
    expect(app.textOf(app.one('[data-testid="flow-start-submit"]') as never)).toBe(t('fleet.flows.start.submit'))
    expect(app.one('[data-testid="flow-start-submit"]')?.props.disabled).toBeUndefined()
    expect(await submitted(app)).toEqual(plainBody)
    app.unmount()
  })

  test.each([
    ['an empty list', { mockRefsUnnamed: [] }],
    ['an older API without the field', {}],
    ['unpublished written paths: a newer draft may already name it', { mockRefsUnnamed: PATHS, writtenPaths: ['.nax/features/f-min/spec.md'] }],
    ['a worktree never published', { mockRefsUnnamed: PATHS, publishedSha: null }],
    ['approved mocks still to publish', { mockRefsUnnamed: PATHS, mocksAhead: true }],
  ])('no notice for %s', (_name, over) => {
    const app = mount(unnamedThread(over))
    expect(notice(app)).toBeUndefined()
    app.unmount()
  })
})

describe('#849: the tickets of a flow started by hand', () => {
  const own = (status: string) => thread({ ticket: { id: 't1', ref: 'KEY-5', title: 'Own', status } })
  const shown = (app: ReturnType<typeof mount>) => app.find('[data-testid="flow-start-tickets-0"]')[0]?.props['data-tickets']
  const sent = async (app: ReturnType<typeof mount>) => { await submit(app); return ((app.emitted('submit')[0] as unknown[])[0] as { features: Array<{ tickets: string[] }> }).features[0]?.tickets }

  test('starts with the open ticket of the thread and sends it', async () => {
    const app = mount(own('IN_PROGRESS'))
    expect(shown(app)).toBe('KEY-5')
    expect(await sent(app)).toEqual(['KEY-5'])
    app.unmount()
  })

  test('a closed ticket is not offered, and an empty list is sent as none', async () => {
    const app = mount(own('CLOSED'))
    expect(shown(app)).toBe('')
    expect(await sent(app)).toEqual([])
    app.unmount()
  })
})
