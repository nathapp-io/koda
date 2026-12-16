const at='2026-12-16T05:12:00Z'
const schedule={id:'s1',name:'Nightly',cron:'0 3 * * *',timezone:'Asia/Kuala_Lumpur',feature:'restore',ref:'main',repoId:'r1',profiles:[],selectorLabels:[],pinnedRunnerId:null,approvalTimeoutSec:60,enabled:true,createdById:'u1',maxCostUsd:'5',totalCostUsd:'1',nextFireAt:'2026-12-16T19:00:00Z',lastPassedCount:2,noProgressTicks:0,noProgressLimit:3,bashMode:'raw'}
const flow={id:'f1',projectId:'p1',repoId:'r1',threadId:null,entry:'THREAD',createdBy:{type:'USER',id:'u1'},branch:'feature/restore',specSha:'abc',roles:{reviewer:'review-model',supervisor:'supervisor-model'},costCapUsd:'10',spentUsd:'2.50',state:'RUNNING',createdAt:at,features:[{feature:'restore',specPath:'restore.md',dependsOn:[],state:'WAITING_ANSWER',questionsJobId:'j1',questions:[{id:'q1',question:'Keep existing tabs?'}],answers:null}],url:'/pulse/flows/f1'}
module.exports=(p,id,list)=>{
 if(p==='/audit/keys')return {keys:['project.update']}
 if(p==='/admin/security')return {requireTwoFactor:false}
 if(p==='/admin/security/mcp-hosts')return {hosts:[]}
 if(p.endsWith('/tickets')&&id===25)return list([{ref:'PULSE-42',title:'restoreSession',status:'CREATED'}])
 if(p==='/code-intel/status')return {repos:[]}
 if(p==='/projects/pulse/roles')return [{id:'r',key:'member',name:'Member',scope:'project'}]
 if(p.endsWith('/knowledge/repos'))return {patterns:[],repos:[],enabled:true}
 if(p.endsWith('/vcs'))return null
 if(p.endsWith('/flows'))return list([flow])
 if(p.endsWith('/flows/f1'))return flow
 if(p.endsWith('/f1/overview'))return {repo:null,ticketRef:null,jobs:[],truncated:false,unknownCostCount:0}
 if(p.endsWith('/nax-files'))return {baseSha:'abcd1234567890',defaultBranch:'main',files:[{path:'.nax/context.md',size:5,blobSha:'ctx1',group:'context'}]}
 if(p.endsWith('/nax-files/content'))return {path:'.nax/context.md',content:'Start',blobSha:'ctx1',baseSha:'abcd1234567890'}
 if(p.endsWith('/credential-board'))return {generatedAt:at,warnDays:7,kodaKeys:[],runners:[],providers:[],profiles:[]}
 if(p.endsWith('/dashboard'))return {generatedAt:at,counts:{runnersOnline:0,runnersTotal:0,queued:0,running:0,attention:0},runners:[],activeJobs:[],recentJobs:[],attention:[]}
 if(p.endsWith('/schedules'))return [schedule]
 if(p.endsWith('/schedules/s1'))return schedule
 if(p==='/admin/slos')return {retrievalLatency:{p50:0,p95:0,p99:0,sampleCount:0},staleHitRate:0,provenanceCoverage:0,leakageIncidents:0,memoryGrowthRate:0,targets:{retrievalLatencyP95MaxMs:500,staleHitRateMax:0.05,provenanceCoverageMin:0.9,leakageIncidentsMax:0}}
 if(p.endsWith('/analytics/spend'))return {window:{from:'2026-11-16',to:'2026-12-16'},bucket:'day',groupBy:'model',totals:{costUsd:'0',tokens:0,cacheShare:null,jobs:0,medianJobCostUsd:null},series:[]}
 if(p.endsWith('/analytics/quality'))return {stories:0,reviewByReviewer:[],finishOutcomes:{opened:0,promoted:0,escalated:0,skipped:0,other:0},topEscalationReasons:[],firstPassSeries:[]}
 if(p.endsWith('/labels'))return [{id:'l1',name:'Needs review',color:'#e2e8f0'}]
 if(p==='/me/notification-preferences')return {items:[],emailAvailable:false,emailEnabled:false}
 if(p==='/admin/outbox')return {items:[{id:'e1',eventId:'evt1',projectId:'p1',type:'ticket.created',payload:{ref:'PULSE-1'},headers:null,status:'dead',attempts:5,lastError:'Service unavailable',createdAt:at,updatedAt:at}],total:1}
 if(p.startsWith('/invites/'))return {email:'alex@example.invalid',projectName:'Pulse',projectSlug:'pulse',expiresAt:'2027-02-01T00:00:00Z'}
 if(p==='/agents'||/\/(roles|role-bindings|budgets|mcp-servers|invites|sessions|catalog|keys|provider-credentials)$/.test(p))return []
 return {...list(),items:[],rows:[]}
}
