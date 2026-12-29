import { describe, expect, test, jest } from '@jest/globals'
import { nextTick, ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { formatDateTime } from '~/lib/format-date-time'
import type { MissionDetailDto, MissionChangeDto } from '~/lib/fleet-missions'

const mission = (overrides: Partial<MissionDetailDto> = {}): MissionDetailDto => ({ id:'m1', projectId:'p1', repoId:'r1', name:'Search', branch:'mission/search', planPath:'PLAN.md', model:'build/model', reviewModel:null, mergeAllowed:true, costCapUsd:'10', spentUsd:'2', maxPhases:8, minutesPerPhase:30, protectedPaths:[], state:'RUNNING', stopReason:null, stopDetail:null, createdBy:{type:'USER',id:'u1'}, approvalRequestId:null, createdAt:'2026-01-01', repository:'acme/repo', openItems:0, phases:[], items:[], checkpoints:[], ...overrides })
const change = (overrides: Partial<MissionChangeDto> = {}): MissionChangeDto => ({ id:'c1', before:{costCapUsd:'10',maxPhases:8,model:'build/model',reviewModel:null}, after:{costCapUsd:'20',maxPhases:8,model:'build/model',reviewModel:null}, askedBy:{type:'USER',id:'u1'}, approvalRequestId:'a1', approvedById:null, outcome:null, createdAt:'2026-01-01T00:00:00Z', settledAt:null, ...overrides })
function mount(value = mission(), canSteer = true, result: unknown = {kind:'done',value:{}}) {
  const changeLimits = jest.fn(async () => typeof result === 'function' ? (result as () => Promise<unknown>)() : result)
  const refresh = jest.fn(async () => undefined)
  const locale = ref('en')
  const mounted = mountSfc(webFile('components','fleet','missions','MissionLimits.vue'), { props:{ mission:value, slug:'web', canSteer, refresh }, globals:{ useI18n:()=>({t:(k:string,p?:Record<string,unknown>)=>`${locale.value==='zh'?'zh:':''}${k}${p?` ${Object.values(p).join(' ')}`:''}`,locale}), useAppToast:()=>({error:jest.fn()}), useFleetMissions:()=>({changeLimits}), useProjectMemberNames:()=>({nameOf:(id:string)=>id==='u1'?'Ada':null}) }, alias:{ '~/composables/useApi':{extractApiError:(e:unknown)=>e instanceof Error?e.message:'error'} }, components:{ NuxtLink:{props:['to'],template:'<a :href="to"><slot/></a>'} } })
  return { mounted, changeLimits, refresh, locale }
}
const click = async (node: ReturnType<ReturnType<typeof mountSfc>['one']>) => { const fn=node?.props.onClick as (()=>unknown)|undefined; await fn?.(); for(let i=0;i<8;i++) await Promise.resolve() }
const input = async (node: ReturnType<ReturnType<typeof mountSfc>['one']>, value: string) => { const fn=node?.props.onInput as ((event:unknown)=>unknown)|undefined; fn?.({target:{value}}); for(let i=0;i<6;i++) await Promise.resolve() }
const submit = async (x: ReturnType<typeof mount>) => { const fn=x.mounted.one('form')?.props.onSubmit as ((event:unknown)=>unknown)|undefined; await fn?.({preventDefault:()=>undefined}); for(let i=0;i<10;i++) await Promise.resolve() }

describe('MissionLimits', () => {
  test('AC-1/2 shows Change limits only for a permitted running or paused mission', () => {
    const yes=mount(); expect(yes.mounted.text()).toContain('fleet.missions.limits.change'); yes.mounted.unmount()
    const no=mount(mission(),false); expect(no.mounted.text()).not.toContain('fleet.missions.limits.change'); no.mounted.unmount()
    const stopped=mount(mission({state:'STOPPED'})); expect(stopped.mounted.text()).not.toContain('fleet.missions.limits.change'); stopped.mounted.unmount()
  })
  test('AC-4 selects approval wording for a raised budget and save for a lower budget', async () => {
    const x=mount(); await click(x.mounted.one('button')); expect(x.mounted.text()).toContain('fleet.missions.limits.save')
    await input(x.mounted.one('[data-testid="mission-budget"]'),'5'); expect(x.mounted.text()).toContain('fleet.missions.limits.save')
    await input(x.mounted.one('[data-testid="mission-budget"]'),'20'); expect(x.mounted.text()).toContain('fleet.missions.limits.ask'); x.mounted.unmount()
  })
  test('AC-5 submits only a changed budget', async () => {
    const x=mount(); await click(x.mounted.one('button')); await input(x.mounted.one('[data-testid="mission-budget"]'),'20'); await submit(x)
    expect(x.changeLimits).toHaveBeenCalledWith('m1',{costCapUsd:20}); x.mounted.unmount()
  })
  test('AC-6 uses the opening snapshot when the mission refreshes during editing', async () => {
    const x=mount(); await click(x.mounted.one('button')); x.mounted.setProps({mission:mission({costCapUsd:'20',spentUsd:'3'})}); await input(x.mounted.one('[data-testid="mission-build-model"]'),'other/model'); await submit(x)
    expect(x.changeLimits).toHaveBeenCalledWith('m1',{model:'other/model'}); x.mounted.unmount()
  })
  test('AC-7 ignores a second submit while the first request is pending', async () => {
    let resolve!: (value:unknown)=>void; const x=mount(mission(),true,()=>new Promise(r=>{resolve=r})); await click(x.mounted.one('button')); await input(x.mounted.one('[data-testid="mission-budget"]'),'20')
    const first=submit(x); const second=submit(x); for(let i=0;i<16;i++) await Promise.resolve(); expect(x.changeLimits).toHaveBeenCalledTimes(1); resolve({kind:'done',value:{}}); await Promise.all([first,second]); x.mounted.unmount()
  })
  test('AC-8 keeps typed values after a refusal', async () => {
    const x=mount(mission(),true,()=>Promise.reject(new Error('Refused by API'))); await click(x.mounted.one('button')); await input(x.mounted.one('[data-testid="mission-budget"]'),'12'); await submit(x)
    expect(x.mounted.text()).toContain('Refused by API'); expect(x.mounted.one('[data-testid="mission-budget"]')?.props.value).toBe(12); x.mounted.unmount()
  })
  test('AC-9 shows the pending request link', async () => {
    const x=mount(mission(),true,{kind:'pending',request:{id:'a2'}}); await click(x.mounted.one('button')); await input(x.mounted.one('[data-testid="mission-budget"]'),'20'); await submit(x)
    expect(x.mounted.find('a').some(a=>a.props.href==='/web/approvals?id=a2')).toBe(true); x.mounted.unmount()
  })
  test('AC-15 revalidates visible errors with the current locale', async () => {
    const x=mount(); await click(x.mounted.one('button')); await input(x.mounted.one('[data-testid="mission-budget"]'),'invalid'); await submit(x)
    expect(x.mounted.text()).toContain('fleet.missions.limits.errors.costCapUsd'); x.locale.value='zh'; for(let i=0;i<8;i++) await Promise.resolve()
    expect(x.mounted.text()).toContain('zh:fleet.missions.limits.errors.costCapUsd'); x.mounted.unmount()
  })
  test('an error shown while typing follows the language without a submit', async () => {
    const x=mount(); await click(x.mounted.one('button')); await input(x.mounted.one('[data-testid="mission-budget"]'),'0')
    for(let i=0;i<20;i++) await new Promise(resolve => setTimeout(resolve,1))
    expect(x.mounted.text()).toContain('fleet.missions.limits.errors.costCapUsd'); expect(x.mounted.text()).not.toContain('zh:')
    x.locale.value='zh'; for(let i=0;i<8;i++) await Promise.resolve()
    expect(x.mounted.text()).toContain('zh:fleet.missions.limits.errors.costCapUsd'); x.mounted.unmount()
  })
  test('the note counts a retried phase once', async () => {
    const phase = (number: number, attempt: number) => ({ id:`p${number}${attempt}`, number, attempt }) as MissionDetailDto['phases'][number]
    const x=mount(mission({phases:[phase(1,1),phase(2,1),phase(2,2)]})); await click(x.mounted.one('button'))
    expect(x.mounted.text()).toContain('fleet.missions.limits.note 2 2'); x.mounted.unmount()
  })
  test('AC-3 omits review model when the mission has none', async () => { const x=mount(); await click(x.mounted.one('button')); expect(x.mounted.find('[data-testid="mission-review-model"]')).toHaveLength(0); x.mounted.unmount() })
  test('AC-10 shows waiting changes and request link', () => { const x=mount(mission({changes:[change()]})); expect(x.mounted.text()).toContain('10'); expect(x.mounted.text()).toContain('20'); expect(x.mounted.find('a').some(a=>a.props.href==='/web/approvals?id=a1')).toBe(true); x.mounted.unmount() })
  test('AC-11 history names asked and approved users and falls back to ids', () => { const x=mount(mission({changes:[change({outcome:'applied',askedBy:{type:'USER',id:'u1'},approvedById:'u9',approvalRequestId:null})]})); expect(x.mounted.text()).toContain('Ada'); expect(x.mounted.text()).toContain('u9'); expect(x.mounted.text()).toContain('fleet.missions.limits.outcome.applied'); x.mounted.unmount() })
  test('AC-14 both locales define every change outcome', () => { const {readFileSync}=require('node:fs') as typeof import('node:fs'); const {join}=require('node:path') as typeof import('node:path'); for(const locale of ['en','zh']) { const data=JSON.parse(readFileSync(join(__dirname,'../../i18n/locales',`${locale}.json`),'utf8')); for(const outcome of ['applied','superseded','terms_changed','mission_ended','floor_passed','not_approved']) expect(data.fleet.missions.limits.outcome[outcome]).toBeTruthy() } })
  test('B4 shows the history to a viewer who may not steer, without the change button', () => {
    const x=mount(mission({changes:[change({outcome:'applied',approvalRequestId:null})]}),false)
    expect(x.mounted.text()).toContain('fleet.missions.limits.history')
    expect(x.mounted.text()).toContain('fleet.missions.limits.outcome.applied')
    expect(x.mounted.text()).not.toContain('fleet.missions.limits.change')
    x.mounted.unmount()
  })
  test('B4 keeps the history of a mission that has ended, without the change button', () => {
    const x=mount(mission({state:'STOPPED',changes:[change({outcome:'applied',approvalRequestId:null})]}))
    expect(x.mounted.text()).toContain('fleet.missions.limits.outcome.applied')
    expect(x.mounted.text()).not.toContain('fleet.missions.limits.change')
    x.mounted.unmount()
  })
  test('B3 history shows the ask time through the shared local date formatter', async () => {
    const x=mount(mission({changes:[change({outcome:'applied',approvalRequestId:null})]}))
    await nextTick()
    expect(x.mounted.text()).not.toContain('2026-01-01T00:00:00Z')
    expect(x.mounted.text()).toContain(formatDateTime('2026-01-01T00:00:00Z','en'))
    x.mounted.unmount()
  })
  test('B5 submits the trimmed model the schema accepted', async () => {
    const x=mount(); await click(x.mounted.one('button')); await input(x.mounted.one('[data-testid="mission-build-model"]'),' other/model '); await submit(x)
    expect(x.changeLimits).toHaveBeenCalledWith('m1',{model:'other/model'}); x.mounted.unmount()
  })
  test('B5 counts a model that differs only by its spaces as no change at all', async () => {
    const x=mount(); await click(x.mounted.one('button')); await input(x.mounted.one('[data-testid="mission-build-model"]'),' build/model '); await submit(x)
    expect(x.changeLimits).not.toHaveBeenCalled(); x.mounted.unmount()
  })
  test('B8 clears a validation alert once the field is corrected', async () => {
    const x=mount(); await click(x.mounted.one('button')); await input(x.mounted.one('[data-testid="mission-budget"]'),'invalid'); await submit(x)
    expect(x.mounted.text()).toContain('fleet.missions.limits.errors.costCapUsd')
    await input(x.mounted.one('[data-testid="mission-budget"]'),'5')
    expect(x.mounted.text()).not.toContain('fleet.missions.limits.errors.costCapUsd')
    x.mounted.unmount()
  })
})
