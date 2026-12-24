import { describe, expect, test } from '@jest/globals'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, i18nStub, uiStubs } from '../helpers/fleet-harness'
import type { ThreadDetailDto, ThreadWorktreeDto } from '~/lib/thread-types'
import type { ThreadFlowStatus } from '~/lib/thread-flow-status'
import enLocale from '../../i18n/locales/en.json'
import zhLocale from '../../i18n/locales/zh.json'

const thread = (over: Record<string, unknown> = {}): ThreadDetailDto => ({ id:'t', kind:'PROJECT', mode:'ask', repoId:null, baseRef:null, feature:null, title:'t', createdById:'u', runnerId:'r', backend:{kind:'native',model:'x'}, status:'ACTIVE', archivedAt:null, skills:[], maxCostUsd:'5', costUsd:'0', tokens:null, specPath:null, pendingQuestion:null, session:null, lastActivityAt:'', createdAt:'', activeJob:null, sendRefusal:null, handoff:{plan:null,run:null}, worktrees:[], ...over })
const worktree = (over: Record<string, unknown> = {}): ThreadWorktreeDto => ({ id:'w', threadId:'t', repoId:'r1', repo:'acme/app', feature:'f', baseRef:'main', specPath:'spec.md', writtenPaths:[], publishedSha:null, mocksAhead:false, mockSkipReason:null, uiMockGap:null, latestSpecUiImpact:null, specPublished:true, lastWrite:null, stale:false, prUrl:null, prNumber:null, prError:null, prReviewJobId:null, prReviewError:null, handoff:{plan:{jobId:'p',state:'COMPLETED',stateReason:null},run:null}, unpublished:false, ...over })
const status = (over: Partial<ThreadFlowStatus> = {}): ThreadFlowStatus => ({flowId:'f1',repoId:'r1',feature:'feature',kind:'running',stages:[],nextStage:null,currentStep:'SPEC_REVIEW',currentJobId:null,stepStartedAt:null,spentUsd:'0',costCapUsd:'1',stopReason:null,stopDetail:null,prNumber:null,questionCount:0,liveCount:1,...over})
const components = {...uiStubs, FleetThreadsThreadPublishDialog:{template:'<div />'}, FleetThreadsThreadHandoffDialog:{template:'<div />'}}
const mountBar = (props:Record<string,unknown>={}, wt:Record<string,unknown>={}) => mountSfc(webFile('components','fleet','threads','ThreadActionBar.vue'),{props:{thread:thread(),worktree:worktree(wt),messages:[],isCreator:true,...props},components,globals:{useI18n:()=>enI18n()}})
const rowComponents = () => {
 const globals={useI18n:()=>i18nStub()}
 const load=(name:string)=>loadSfc(webFile('components','fleet','threads',name),globals)
 return {...components,FleetThreadsThreadWorktreeRow:load('ThreadWorktreeRow.vue'),FleetThreadsThreadActionBar:load('ThreadActionBar.vue'),FleetThreadsThreadPrStatus:load('ThreadPrStatus.vue'),FleetThreadsThreadStaleBanner:load('ThreadStaleBanner.vue')}
}
const mountStrip=(flowStatus:ThreadFlowStatus|null)=>mountSfc(webFile('components','fleet','threads','ThreadWorktreeStrip.vue'),{props:{thread:thread({worktrees:[worktree()]}),messages:[],isCreator:true,slug:'acme',flowStatus},components:rowComponents(),globals:{useI18n:()=>enI18n()}})

describe('US-006 flow-owned worktree actions',()=>{
 test('AC-1: unpublished Publish button uses the default variant',()=>{const m=mountBar({}, {unpublished:true});expect(m.one('[data-testid="thread-action-publish"]')?.props.variant).toBeUndefined();m.unmount()})
 test('AC-2: published Publish button uses outline variant',()=>{const m=mountBar({}, {unpublished:false});expect(m.one('[data-testid="thread-action-publish"]')?.props.variant).toBe('outline');m.unmount()})
 test('AC-3/4: SPEC_REVIEW flow suppresses Plan and Run',()=>{const m=mountBar({flowStep:'SPEC_REVIEW'});expect(m.one('[data-testid="thread-action-plan"]')).toBeUndefined();expect(m.one('[data-testid="thread-action-run"]')).toBeUndefined();m.unmount()})
 test('AC-5: SPEC_REVIEW flow renders translated flow action line',()=>{const m=mountBar({flowStep:'SPEC_REVIEW'});const line=m.one('[data-testid="thread-action-flow"]');expect(line).toBeDefined();expect(line && m.textOf(line)).toContain(enI18n().t('fleet.threads.handoff.flowRunning',{step:enI18n().t('fleet.flows.step.SPEC_REVIEW')}));m.unmount()})
 test('AC-6: matching running flow provides current step and hides handoff actions',()=>{const m=mountStrip(status());expect(m.one('[data-testid="thread-action-flow"]')).toBeDefined();expect(m.one('[data-testid="thread-action-plan"]')).toBeUndefined();m.unmount()})
 test('AC-7: a flow for another repository does not replace row actions',()=>{const m=mountStrip(status({repoId:'r2'}));expect(m.one('[data-testid="thread-action-plan"]')).toBeDefined();expect(m.one('[data-testid="thread-action-flow"]')).toBeUndefined();m.unmount()})
 test('AC-8: a stopped flow does not replace row actions',()=>{const m=mountStrip(status({kind:'stopped'}));expect(m.one('[data-testid="thread-action-plan"]')).toBeDefined();expect(m.one('[data-testid="thread-action-flow"]')).toBeUndefined();m.unmount()})
 test('AC-10: flow running copy exists in both locales',()=>{expect(enLocale.fleet.threads.handoff.flowRunning.trim().length).toBeGreaterThan(0);expect(zhLocale.fleet.threads.handoff.flowRunning.trim().length).toBeGreaterThan(0)})
 test('AC-11: omitting flowStep keeps eligible Plan enabled',()=>{const m=mountBar({}, {specPublished:true});expect(m.one('[data-testid="thread-action-plan"]')?.props.disabled).toBe(false);m.unmount()})
 test('AC-12: omitting flowStep keeps eligible Run enabled',()=>{const m=mountBar({}, {handoff:{plan:{jobId:'p',state:'COMPLETED',stateReason:null},run:null}});expect(m.one('[data-testid="thread-action-run"]')?.props.disabled).toBe(false);m.unmount()})
 test('AC-13: outline Publish remains enabled for an eligible ask thread',()=>{const m=mountBar({thread:thread({mode:'ask',session:{state:'closed'}})}, {unpublished:false,writtenPaths:[]});expect(m.one('[data-testid="thread-action-publish"]')?.props.disabled).toBe(false);m.unmount()})
})
