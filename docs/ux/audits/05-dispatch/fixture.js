// Compiled from apps/web. All reads and writes are local synthetic responses.
import * as Vue from 'vue'
import {createApp,ref,h} from 'vue'
import Page from './pages/[project]/fleet/dispatch.vue'
import PageHeader from './components/PageHeader.vue'
import FleetNativeSelect from './components/fleet/NativeSelect.vue'
import FleetScheduleEditDialog from './components/fleet/ScheduleEditDialog.vue'
import {useFleetJobs} from './composables/useFleetJobs'
import {useFleetDispatchOptions} from './composables/useFleetDispatchOptions'
import {ApiError} from './composables/useApi'
import * as badge from './components/ui/badge'
import * as button from './components/ui/button'
import * as dialog from './components/ui/dialog'
import * as form from './components/ui/form'
import * as input from './components/ui/input'
import en from './i18n/locales/en.json'
import zh from './i18n/locales/zh.json'
const {lang}=window.scenario
const lookup=key=>key.split('.').reduce((v,k)=>v?.[k],lang==='en'?en:zh)
const t=(key,args)=>(lookup(key)??key).replace(/\{(\w+)\}/g,(_,k)=>args?.[k]??'')
const permissions=ref(new Set(['fleet.job.dispatch','fleet.schedule.create']))
const feature='pulse-42-restore-the-session-after-reconnect'
const query={command:'PLAN',tickets:'PULSE-42',feature}
const state={permissions,calls:[],errors:[],mode:'pending',feature}
const api={
  async get(path){
    if(path.endsWith('/repos'))return {records:['east','west'].map(id=>({id,owner:'demo',name:'web',host:id+'.example',defaultBranch:'main'}))}
    if(path.endsWith('/runners'))return {records:['ready','offline','disabled'].map(id=>({
      id,name:id,enabled:id!=='disabled',online:id!=='offline',profiles:['web'],labels:['mac']}))}
    if(path.endsWith('/tickets'))return {records:[{ref:'PULSE-42',title:'Restore the session after reconnect',status:'CREATED'},
      {ref:'PULSE-43',title:'Fix empty state',status:'VERIFIED'}]}
    if(path.endsWith('/specs')){
      if(path.includes('/west/'))throw Error('No discovery')
      return {files:[feature,...Array.from({length:9},(_,i)=>'test-'+i)].map(feature=>({feature,path:'.nax/features/'+feature+'/spec.md'})),truncated:false}
    }
    if(path.endsWith('/jobs')){
      if(state.mode==='lookupFailed')throw Error('Could not check active jobs')
      return {records:state.mode==='active'?[{id:'duplicate',state:'RUNNING',feature}]:[]}
    }
    return {recommendedProfiles:['web']}
  },
  async post(path,body){
    state.calls.push({path,body})
    if(state.mode==='pending')return {permissionKey:'fleet.job.dispatch',id:'hold-'+state.calls.length,status:'pending'}
    if(state.mode==='refused')throw Error('Dispatch refused')
    if(['active','lookupFailed','pr'].includes(state.mode))throw Object.assign(new ApiError('Conflict'),{code:409})
    return {job:{id:'job-'+state.calls.length},placement:{assigned:false,runnerId:null,misfits:[]}}
  }
}
Object.assign(window,{ref,computed:Vue.computed,watch:Vue.watch,onMounted:Vue.onMounted,
  onBeforeUnmount:Vue.onBeforeUnmount,useAttrs:Vue.useAttrs,useId:Vue.useId,nextTick:Vue.nextTick,
  definePageMeta(){},useHead(){},useI18n:()=>({t,locale:ref(lang),te:key=>!!lookup(key)}),
  useRoute:()=>({params:{project:'pulse'},query}),useApi:()=>({$api:api}),
  useFleetJobs,useFleetDispatchOptions,useProjectPermissions:()=>({permissions,pending:ref(false)}),
  useAppToast:()=>({error:e=>state.errors.push(e)}),state,t})
const NuxtLink={props:['to'],setup:(props,{slots})=>()=>h('a',{href:props.to},slots.default?.())}
const app=createApp({render:()=>h('main',{class:'p-4 min-w-0'},[h(Page)])})
const empty={render:()=>null}
for(const [key,component] of Object.entries({PageHeader,FleetNativeSelect,FleetScheduleEditDialog,NuxtLink,
  FleetBudgetBanner:empty,LoadingState:empty,...badge,...button,...dialog,...form,...input}))
  if(typeof component==='object')app.component(key,component)
app.mount('#app')
