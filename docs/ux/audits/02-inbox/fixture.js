// Synthetic transport. Render the real inbox and ticket panel without a Nuxt server.
import {createApp, h, reactive, ref, useId, useAttrs} from 'vue'
import Inbox from './components/approvals/ApprovalRequestInbox.vue'
import Panel from './components/approvals/ApprovalRequestPanel.vue'
import Preview from './components/approvals/ApprovalInputPreview.vue'
import Header from './components/InboxHeader.vue'
import Button from './components/ui/button/Button.vue'
import Textarea from './components/ui/textarea/Textarea.vue'
import en from './i18n/locales/en.json'
import zh from './i18n/locales/zh.json'

const {lang,project} = window.scenario
const route=reactive({query:{}})
const lookup=key=>key.split('.').reduce((v,k)=>v?.[k],lang==='zh'?zh:en)
const i18n={locale:ref(lang),te:k=>typeof lookup(k)==='string',
  t:(key,args)=>(lookup(key)??key).replace(/\{(\w+)\}/g,(_,k)=>args?.[k]??'')}
const row={id:'edit',actorType:'USER',actorId:'alex',actorName:'Alex',requiredMode:'human',
  projectId:'p',projectSlug:'pulse',permissionKey:'ticket.update',status:'pending',
  createdAt:'2026-12-16T01:00:00Z',expiresAt:new Date(Date.now()+600000).toISOString(),
  input:{projectId:'p',threadId:'t',jobId:null,args:{ref:'PULSE-42',description:'Retry when the connection returns.',priority:'HIGH'}},
  details:{ticketBefore:{description:'Reconnect fails',priority:'MEDIUM'}},decisions:[]}
const own={...row,id:'own',actorId:'me',actorName:'Sam',expiresAt:new Date(Date.now()+3600000).toISOString()}
const data={row,own,queries:[],posts:[],errors:[],failed:false}
const api={
  async get(path,{query}={}){
    if(query){
      data.queries.push(query)
      if(data.failed) throw Error('offline')
      const records=query.mine?[own]:query.current?[{...own,id:'last'}]:[own,row]
      return {current:Number(query.current||1),hasNext:!query.current&&!query.mine,
        records:structuredClone(records.filter(r=>!query.status||r.status===query.status))}
    }
    return structuredClone(path.endsWith('/own')?own:row)
  },
  async post(path,body){
    data.posts.push({path,body})
    row.status='rejected'
    row.decisions=[{id:'d',deciderName:'Sam',decision:'reject',comment:body.comment,decidedAt:new Date().toISOString()}]
    return structuredClone(row)
  }
}
Object.assign(window,{data,useId,useAttrs,useApi:()=>({$api:api}),useAuth:()=>({user:ref({id:'me'})}),
  useRoute:()=>route,useRouter:()=>({replace:({query})=>{route.query=query}}),
  useAppToast:()=>({error:e=>data.errors.push(String(e))}),useI18n:()=>i18n,
  useVisiblePolling:fn=>({runNow:window.refresh=fn,start(){},stop(){}}),useProjectEvents:()=>{},
  useGlobalPermissions:()=>({permissions:ref({mayDecide:()=>!project})})})
const base=project?{kind:'project',projectId:'p',slug:'pulse'}:{kind:'all'}
const app=createApp({render:()=>h('main',{class:'space-y-6 p-4'},[
  h(Header,{section:'approvals',slug:base.slug}),h(Inbox,{base})])})
for(const [key,component] of Object.entries({Button,Textarea,ApprovalsApprovalRequestPanel:Panel,
  ApprovalsApprovalInputPreview:Preview,NuxtLink:{props:['to'],setup:(props,{slots})=>()=>h('a',{href:props.to},slots.default?.())}}))
  app.component(key,component)
app.mount('#app')
