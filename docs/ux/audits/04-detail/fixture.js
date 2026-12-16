// Browser-only synthetic services. No connection to Koda.
import * as Vue from 'vue'
import {createApp,ref,h} from 'vue'
import Page from './pages/[project]/tickets/[ref].vue'
import MarkdownEditor from './components/MarkdownEditor.vue'
import FleetAge from './components/fleet/Age.vue'
import * as badge from './components/ui/badge'
import * as avatar from './components/ui/avatar'
import * as button from './components/ui/button'
import * as dialog from './components/ui/dialog'
import * as form from './components/ui/form'
import * as input from './components/ui/input'
import * as textarea from './components/ui/textarea'
import * as label from './components/ui/label'
import * as select from './components/ui/select'
import en from './i18n/locales/en.json'
import zh from './i18n/locales/zh.json'

const {lang}=window.scenario
const lookup=key=>key.split('.').reduce((v,k)=>v?.[k],lang==='en'?en:zh)
const t=(key,args)=>(lookup(key)??key).replace(/\{(\w+)\}/g,(_,k)=>args?.[k]??'')
const createdAt='2026-12-15T02:00:00Z'
const ticket={id:'t',ref:'PULSE-42',title:'Restore the session after reconnect',
  description:'Keep the current draft when a connection drops.',status:'CREATED',type:'BUG',
  priority:'HIGH',allowedActions:['verify','reject'],labels:[],createdAt}
const permissions=ref(new Set(['ticket.update','ticket.transition.verify','comment.create',
  'fleet.job.dispatch','fleet.job.read','fleet.ticket-job.read','thread.read']))
const state={success:[],errors:[],calls:[],ticket,permissions,mode:'pending',events:[]}
const hold=permissionKey=>({status:'pending',id:'hold-'+state.calls.length,permissionKey})
const api={
  async get(path){
    if(path.endsWith('/watchers'))return {watching:false,count:2}
    if(path.endsWith('/fleet/repos'))return {records:[{id:'r'}]}
    if(path.endsWith('/fleet-jobs'))return [{id:'job1',feature:'Reconnect',command:'PLAN',state:'RUNNING',
      resultPrUrl:null,resultSha:null,resultBranch:null,queuedAt:createdAt,costUsd:null}]
    if(path.endsWith('/threads'))return {items:[{id:'discussion',title:'Reconnect investigation',status:'ACTIVE'}]}
    if(path.endsWith('/history'))return [{id:'event',kind:'created',actorName:'Alex',createdAt}]
    if(path.endsWith('/PULSE-42'))return structuredClone(ticket)
    return []
  },
  async put(){return {watching:true,count:3}},
  async delete(){return {watching:false,count:2}},
  async patch(path,values){
    state.calls.push({path,values})
    if(state.mode==='failed')throw Error('offline')
    if(state.mode==='pending')return hold('ticket.update')
    Object.assign(ticket,values)
    return structuredClone(ticket)
  },
  async post(path,values){
    state.calls.push({path,values})
    if(state.mode==='failed')throw Error('Request refused')
    if(path.endsWith('/comments'))return hold('comment.create')
    if(state.mode==='pending')return hold('ticket.transition.verify')
    ticket.status='VERIFIED'
    ticket.allowedActions=['start']
    return structuredClone(ticket)
  }
}
const cache=new Map()
function useNuxtData(key){
  if(!cache.has(key))cache.set(key,ref(null))
  return {data:cache.get(key)}
}
function useAsyncData(key,fetcher){
  const {data}=useNuxtData(key),pending=ref(true),error=ref(null)
  async function refresh(){data.value=await fetcher();pending.value=false}
  refresh()
  return {data,pending,error,refresh}
}
const names=()=>({members:ref([]),load:async()=>{},nameOf:()=>null})
Object.assign(window,{ref,computed:Vue.computed,watch:Vue.watch,onMounted:Vue.onMounted,
  onBeforeUnmount:Vue.onBeforeUnmount,useAttrs:Vue.useAttrs,useId:Vue.useId,nextTick:Vue.nextTick,
  definePageMeta(){},useHead(){},useI18n:()=>({t,locale:ref(lang),te:key=>!!lookup(key)}),
  useRoute:()=>({params:{project:'pulse',ref:'PULSE-42'}}),useConfirm:()=>({confirm:async()=>false}),
  useApi:()=>({$api:api}),useAsyncData,useNuxtData,useProjectPermissions:()=>({permissions,pending:ref(false)}),
  useAppToast:()=>({error:e=>state.errors.push(e),success:m=>state.success.push(m)}),
  useProjectEvents:(slug,handlers)=>state.events.push(handlers),
  useProjectMemberNames:names,useProjectAgentNames:names,state,t})
const NuxtLink={props:['to'],setup:(props,{slots})=>()=>h('a',{href:typeof props.to==='string'?
  props.to:props.to.path+'?'+new URLSearchParams(props.to.query)},slots.default?.())}
const app=createApp({render:()=>h('main',{class:'p-4 min-w-0'},[h(Page)])})
for(const [key,component] of Object.entries({MarkdownEditor,FleetAge,NuxtLink,...badge,...avatar,
  ...button,...dialog,...form,...input,...textarea,...label,...select}))
  if(typeof component==='object')app.component(key,component)
app.mount('#app')
