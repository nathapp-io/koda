// Render the log viewer with Vue Router and synthetic service responses.
import * as Vue from 'vue'
import {createApp,ref,h} from 'vue'
import {createRouter,createWebHistory,RouterView,RouterLink,useRoute,useRouter} from 'vue-router'
import Page from './pages/[project]/fleet/jobs/[id]/logs.vue'
import PageHeader from './components/PageHeader.vue'
import ErrorState from './components/ErrorState.vue'
import LoadingState from './components/LoadingState.vue'
import {useFleetJobs} from './composables/useFleetJobs'
import * as badge from './components/ui/badge'
import * as button from './components/ui/button'
import en from './i18n/locales/en.json'
import zh from './i18n/locales/zh.json'
const {lang}=window.scenario
const lookup=key=>key.split('.').reduce((v,k)=>v?.[k],lang==='en'?en:zh)
const t=(key,args)=>(lookup(key)??key).replace(/\{(\w+)\}/g,(_,k)=>args?.[k]??'')
import * as input from './components/ui/input'
import FleetNativeSelect from './components/fleet/NativeSelect.vue'
import {useFleetJobLogs} from './composables/useFleetJobLogs'

const job={id:'job1',command:'RUN',feature:'restore-session',leaseEpoch:2,state:'RUNNING',stories:[{id:'S1'},{id:'S2'}]}
const state={job,calls:[],count:80,lists:0,failList:true,fail:0}
const timestamp='2026-12-16T04:00:00Z'
const router=createRouter({history:createWebHistory(),routes:[{path:'/:project/fleet/jobs/:id/logs',component:Page}]})
const api={async get(path,{query}={}){
  if(path.endsWith('/job1'))return structuredClone(job)
  if(path.endsWith('/logs')){
    state.lists++
    if(state.failList)throw Error('List unavailable')
    return {attempts:[2,1].map(leaseEpoch=>({leaseEpoch,legacySampled:false,
      streams:['run','stdout','stderr'].map(stream=>({stream,sizeBytes:stream==='stderr'?0:state.count*200,
        updatedAt:timestamp,complete:leaseEpoch===1,expired:false,truncated:false,source:'stream'}))}))}
  }
  if(!path.endsWith('/entries'))throw Error(path)
  const stream=path.split('/').at(-2)
  state.calls.push({stream,...query})
  if(state.fail)throw Object.assign(Error('Read failed '+state.fail),{status:state.fail})
  const size=stream==='stderr'?0:state.count*200
  const scannedFrom=Number(query.cursor??0)
  const entries=[]
  for(let offset=scannedFrom;offset<size;offset+=200){
    const i=offset/200+1,level=i%5?'info':'error'
    const message='Attempt '+query.leaseEpoch+' line '+i+' '+(level==='error'?'Restore failed':'Checking session')
    if(query.level==='error'&&level!=='error'||query.q&&!message.includes(query.q))continue
    entries.push({offset,length:200,...(stream==='run'?{level,message,timestamp,stage:'build',storyId:'S1',sessionRole:'worker',data:{line:i}}:{text:message})})
  }
  return {entries,size,scannedFrom,scannedTo:size,nextCursor:query.direction==='forward'?size:0,atEnd:true,complete:query.leaseEpoch==='1',truncated:false}
}}
Object.assign(window,{useHead(){},useAttrs:Vue.useAttrs,useId:Vue.useId,computed:Vue.computed,state,useRouter,useRoute,useFleetJobs,useFleetJobLogs,definePageMeta(){},
 useI18n:()=>({t,locale:ref(lang),te:key=>!!lookup(key)}),useRuntimeConfig:()=>({public:{apiBaseUrl:'/api'}}),
 useApi:()=>({$api:api}),useProjectEvents:(_,handlers)=>{state.events=handlers}})
const app=createApp({render:()=>h('main',{class:'p-4 min-w-0'},[h(RouterView)])})
for(const [key,component] of Object.entries({PageHeader,ErrorState,LoadingState,FleetNativeSelect,NuxtLink:RouterLink,...badge,...button,...input}))
  if(typeof component==='object')app.component(key,component)
app.use(router)
router.isReady().then(()=>app.mount('#app'))
