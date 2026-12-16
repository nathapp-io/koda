// Render the history page with Vue Router and synthetic service responses.
import * as Vue from 'vue'
import {createApp,ref,h} from 'vue'
import {createRouter,createWebHistory,RouterView,RouterLink,useRoute} from 'vue-router'
import Page from './pages/[project]/fleet/index.vue'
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
  'ticket.read','thread.read','fleet.schedule.read']))
const rows=Array.from({length:23},(_,i)=>{
  const at=Date.now()-600000-i*60000
  return {id:'job'+i,command:'RUN',repoId:i%2?'west':'east',runnerId:'r',requestedById:'a',
    feature:i===1?'restore-reconnect':i===0?'refresh-session':'sync-release-'+i,
    state:i===1?'RUNNING':i===2?'COMPLETED':'FAILED',
    pendingApprovals:i===1?1:0,currentPhase:i===1?'Build':null,costSpentUsd:'0.42',
    ticketCount:1,threadId:i===1?'discussion':null,scheduleId:i===0?'nightly':null,
    queuedAt:new Date(at).toISOString(),startedAt:new Date(at+3000).toISOString(),
    finishedAt:i===1?null:new Date(at+63000).toISOString()}
})
const state={permissions,rows,queries:[],details:[],posts:[],messages:[],errors:[],fail:false,slow:false}
const api={
  async get(path,{query:q}={}){
    if(path.endsWith('/repos'))return {records:['east','west'].map(id=>({id,owner:'demo',name:'web',host:id+'.example'}))}
    if(path.endsWith('/runners'))return {records:[{id:'r',name:'Builder',profiles:[],labels:[]}]}
    if(path.includes('/approvals/'))return {id:'cancel-hold',status:'pending'}
    if(path.endsWith('/jobs')){
      state.queries.push(q)
      if(state.fail)throw Error('Refresh failed')
      if(state.slow&&q.group==='active')await new Promise(resolve=>setTimeout(resolve,350))
      const matches=rows.filter(j=>(!q.state||q.state===j.state)&&(!q.repoId||j.repoId===q.repoId)
        &&(!q.runnerId||j.runnerId===q.runnerId)&&(!q.requestedById||j.requestedById===q.requestedById)
        &&(!q.group||(q.group==='active'?j.state==='RUNNING':j.state==='FAILED'||j.pendingApprovals))
        &&(!q.linked||(q.linked==='ticket'?j.ticketCount:j[q.linked+'Id'])))
      const current=Number(q.current||1),size=Number(q.size)
      return {current,total:matches.length,hasNext:matches.length>current*size,records:structuredClone(matches.slice((current-1)*size,current*size))}
    }
    const id=path.split('/').pop()
    state.details.push(id)
    const row=rows.find(j=>j.id===id)
    return {...row,ref:'main',tickets:[{ref:'PULSE-42',title:'Restore session'}],
      stateReason:row.state==='FAILED'?'Build check failed':null,
      resultPrUrl:row.state==='COMPLETED'?'https://example.org/demo/web/pull/73':null}
  },
  async post(path){
    state.posts.push(path)
    const action=path.split('/').pop()
    return {permissionKey:'fleet.job.'+action,id:action+'-hold',status:'pending'}
  }
}
const router=createRouter({history:createWebHistory(),routes:[
  {path:'/:project/fleet',component:Page},
  {path:'/:project/fleet/jobs/:id',component:{render:()=>h('h1','Synthetic detail')}},
  {path:'/:pathMatch(.*)*',component:{render:()=>h('p','Other destination')}}
]})
Object.assign(window,{computed:Vue.computed,useAttrs:Vue.useAttrs,useId:Vue.useId,
  definePageMeta(){},useHead(){},useI18n:()=>({t,locale:ref(lang),te:key=>!!lookup(key)}),
  useRoute,navigateTo:path=>router.push(path),useApi:()=>({$api:api}),useAuth:()=>({user:ref({id:'me'})}),
  useFleetJobs,useFleetDispatchOptions,useProjectPermissions:()=>({permissions}),
  useProjectMemberNames:()=>({load:async()=>{},members:ref([{userId:'a',name:'Alex'}]),nameOf:()=> 'Alex'}),
  useProjectEvents:(_,handlers)=>{state.events=handlers},
  useAppToast:()=>({error:e=>state.errors.push(e),success:m=>state.messages.push(m)}),state,t})
const app=createApp({render:()=>h('main',{class:'p-4 min-w-0'},[h(RouterView)])})
for(const [key,component] of Object.entries({PageHeader,FilterBar,ErrorState,EmptyState,LoadingState,
  NuxtLink:RouterLink,FleetBudgetBanner:{setup(_,{expose}){expose({refresh:async()=>{}});return()=>null}},
  ...badge,...button,...select}))
  if(typeof component==='object')app.component(key,component)
app.use(router)
router.isReady().then(()=>app.mount('#app'))
