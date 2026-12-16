// Render the inspector with Vue Router and synthetic service responses.
import * as Vue from 'vue'
import {createApp,ref,h} from 'vue'
import {createRouter,createWebHistory,RouterView,RouterLink,useRoute} from 'vue-router'
import Page from './pages/[project]/fleet/jobs/[id]/index.vue'
import PageHeader from './components/PageHeader.vue'
import FilterBar from './components/FilterBar.vue'
import ErrorState from './components/ErrorState.vue'
import EmptyState from './components/EmptyState.vue'
import LoadingState from './components/LoadingState.vue'
import {useFleetJobs} from './composables/useFleetJobs'
import {useFleetDispatchOptions} from './composables/useFleetDispatchOptions'
import * as badge from './components/ui/badge'
import * as button from './components/ui/button'
import * as select from './components/ui/select'
import en from './i18n/locales/en.json'
import zh from './i18n/locales/zh.json'
const {lang}=window.scenario
const lookup=key=>key.split('.').reduce((v,k)=>v?.[k],lang==='en'?en:zh)
const t=(key,args)=>(lookup(key)??key).replace(/\{(\w+)\}/g,(_,k)=>args?.[k]??'')
const permissions=ref(new Set(['fleet.job.read','fleet.job.cancel','fleet.job.requeue','fleet.job.dispatch',
  'fleet.job.rule','ticket.read','thread.read','fleet.schedule.read']))
import * as tabs from './components/ui/tabs'
import * as dialog from './components/ui/dialog'
import * as table from './components/ui/table'
import * as input from './components/ui/input'
import * as label from './components/ui/label'

const at=new Date().toISOString(),version=ref(0)
const job={id:'job1',command:'RUN',feature:'restore-session',ref:'main',repoId:'west',runnerId:'r',requestedById:'a',
 requesterName:'Alex',state:'RUNNING',progress:{total:2,passed:1,pending:1,failed:0},currentStoryId:'S2',currentPhase:'build',
 stories:[{id:'S1',title:'Read session',status:'passed',attempts:1,dependsOn:[]},{id:'S2',title:'Restore tabs',status:'pending',attempts:1,dependsOn:['S1']}],
 queuedAt:at,startedAt:at,lastHeartbeatAt:at,finishedAt:null,profiles:['web'],bashMode:'raw',cancelRequestedAt:null,
 pendingApprovals:0,costSpentUsd:'0.42',maxCostUsd:'5',tickets:[{ref:'PULSE-42',title:'Restore',status:'VERIFIED'}],threadId:null,threadTitle:null}
const state={permissions,job,posts:[],messages:[],errors:[]}
const api={
  async get(path,{query:q}={}){
    if(path.endsWith('/repos'))return {records:['east','west'].map(id=>({id,owner:'demo',name:'web',host:id+'.example'}))}
    if(path.endsWith('/runners'))return {records:[{id:'r',name:'Builder',profiles:[],labels:[]}]}
    if(path.includes('/approvals/'))return {id:'cancel-hold',status:'pending'}

    if(path.endsWith('/job1')){
      const snapshot=structuredClone(job)
      if(state.hold){state.hold=false;await new Promise(resolve=>state.release=resolve)}
      return snapshot
    }
    if(path.endsWith('/events')){
      if(state.fail)throw Error('Timeline unavailable')
      return {records:[{id:'ev',seq:1,runnerSeq:null,leaseEpoch:1,type:'state',payload:{to:'RUNNING',from:'ASSIGNED'},createdAt:at}],hasNext:false}
    }
    if(path.endsWith('/rulings')){await new Promise(resolve=>setTimeout(resolve,120));return []}
    return {records:[]}
  },
  async post(path){
    state.posts.push(path)
    const action=path.endsWith('/jobs')?'dispatch':path.split('/').pop()
    return {permissionKey:'fleet.job.'+action,id:action+'-hold',status:'pending'}
  }
}
const router=createRouter({history:createWebHistory(),routes:[
  {path:'/:project/fleet/jobs/:id',component:Page},
  {path:'/:pathMatch(.*)*',component:{render:()=>h('p','Other destination')}}
]})
Object.assign(window,{...Vue,useFleetRepoConfig:()=>({}),
  resetJob:patch=>{Object.assign(job,patch);version.value++},
  useFleetJobLogs:()=>({list:async()=>({attempts:[{leaseEpoch:1,streams:[{expired:false}]}]})}),
  computed:Vue.computed,useAttrs:Vue.useAttrs,useId:Vue.useId,
  definePageMeta(){},useHead(){},useI18n:()=>({t,locale:ref(lang),te:key=>!!lookup(key)}),
  useRoute,navigateTo:path=>router.push(path),useApi:()=>({$api:api}),useAuth:()=>({user:ref({id:'me'})}),
  useFleetJobs,useFleetDispatchOptions,useProjectPermissions:()=>({permissions}),
  useProjectMemberNames:()=>({load:async()=>{},members:ref([{userId:'a',name:'Alex'}]),nameOf:()=> 'Alex'}),
  useProjectEvents:(_,handlers)=>{state.events=handlers},
  useAppToast:()=>({error:e=>state.errors.push(e),success:m=>state.messages.push(m)}),state,t})
const app=createApp({render:()=>h('main',{class:'p-4 min-w-0'},[h(RouterView,{key:version.value})])})
for(const [key,component] of Object.entries({PageHeader,FilterBar,ErrorState,EmptyState,LoadingState,
  NuxtLink:RouterLink,FleetBudgetBanner:{setup(_,{expose}){expose({refresh:async()=>{}});return()=>null}},
  ...tabs,...dialog,...input,...label,...table,...badge,...button,...select}))
  if(typeof component==='object')app.component(key,component)
app.use(router)
router.isReady().then(()=>app.mount('#app'))
