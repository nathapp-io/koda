// Compiled against apps/web, only synthetic data reaches the page.
import * as Vue from 'vue'
import {createApp,ref,h} from 'vue'
import BoardPage from './pages/[project]/index.vue'
import TicketBoard from './components/TicketBoard.vue'
import PageHeader from './components/PageHeader.vue'
import CreateTicketDialog from './components/CreateTicketDialog.vue'
import FleetNativeSelect from './components/fleet/NativeSelect.vue'
import * as card from './components/ui/card'
import * as badge from './components/ui/badge'
import * as avatar from './components/ui/avatar'
import * as button from './components/ui/button'
import * as dialog from './components/ui/dialog'
import * as form from './components/ui/form'
import * as input from './components/ui/input'
import en from './i18n/locales/en.json'
import zh from './i18n/locales/zh.json'

const {lang}=window.scenario
const messages=lang==='en'?en:zh
const t=(key,args)=>(key.split('.').reduce((v,k)=>v?.[k],messages)??key)
  .replace(/\{(\w+)\}/g,(_,k)=>args?.[k]??'')
const statuses=['CREATED','VERIFIED','IN_PROGRESS','VERIFY_FIX','CLOSED','REJECTED']
const titles=['Restore session after reconnect','Show last successful sync','Retry a failed import',
  'Keep changes when switching tabs','Review the export summary','Remove duplicate entries']
const rows=Array.from({length:101},(_,i)=>({
  id:String(i+1),ref:'PULSE-'+(i+1),title:i===100?'Unique follow-up':titles[i%6],
  priority:['HIGH','LOW','MEDIUM','CRITICAL'][i%4],type:i%2?'ENHANCEMENT':'BUG',
  status:statuses[i%6],assignee:i%2?null:{id:'a',name:'Alex Chen',kind:'user'},
  labels:i%2?[]:[{id:'tag',name:'Release'}]
}))
const state={paths:[],errors:[],success:[],posts:[],rows,mode:'pending',failMore:false}
const api={
  async get(path,{query}={}){
    if(!query)return null
    const current=query.current||1
    if(current===2&&state.failMore) throw Error('offline')
    return {current,total:rows.length,size:100,hasNext:current*100<rows.length,hasPrev:current>1,
      records:structuredClone(rows.slice((current-1)*100,current*100))}
  },
  async post(path,values){
    state.posts.push({path,title:values.title,type:values.type})
    if(state.mode==='failed')throw Error('offline')
    if(state.mode==='pending')return {permissionKey:'ticket.create',status:'pending',id:'demo-'+state.posts.length}
    const ticket={...rows[0],...values,id:'102',ref:'PULSE-102'}
    rows.unshift(ticket)
    return ticket
  }
}
function useAsyncData(key,fetcher){
  const data=ref(null),pending=ref(true),error=ref(null)
  async function refresh(){data.value=await fetcher();pending.value=false}
  refresh()
  return {data,pending,error,refresh}
}
Object.assign(window,{ref,computed:Vue.computed,watch:Vue.watch,onMounted:Vue.onMounted,
  onBeforeUnmount:Vue.onBeforeUnmount,useAttrs:Vue.useAttrs,useId:Vue.useId,
  definePageMeta(){},useHead(){},useI18n:()=>({t}),useRoute:()=>({params:{project:'pulse'}}),
  useRouter:()=>({push:url=>state.paths.push(url)}),useApi:()=>({$api:api}),useAsyncData,
  useAppToast:()=>({error:e=>state.errors.push(e),success:m=>state.success.push(m)}),
  useProjectEvents:(slug,handlers)=>{state.events=handlers},
  useProjectMemberNames:()=>({members:ref([]),load:async()=>{},nameOf:()=>null}),state,t})
const app=createApp({render:()=>h('main',{class:'p-4 min-w-0'},[h(BoardPage)])})
for(const [key,component] of Object.entries({TicketBoard,PageHeader,CreateTicketDialog,FleetNativeSelect,
  ...card,...badge,...avatar,...button,...dialog,...form,...input}))
  if(typeof component==='object')app.component(key,component)
app.mount('#app')
