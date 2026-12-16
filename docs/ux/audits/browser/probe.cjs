// Usage from repository root: node docs/ux/audits/browser/probe.cjs TEMP_BUILD [feature numbers...]
const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module')
const web=path.resolve('apps/web'),load=createRequire(web+'/package.json')
const {chromium}=load('@playwright/test')
const axe=fs.readFileSync(fs.globSync('node_modules/.bun/axe-core@*/node_modules/axe-core/axe.min.js')[0],'utf8')
const root=path.resolve(process.argv[2],'.output/public')
const limited=process.env.RESTRICTED==='1'
const ids=process.argv.slice(3).map(Number)
const routes={
9:'/pulse/flows /pulse/flows/f1',10:'/ /projects',11:'/projects/new',12:'/pulse/settings /pulse/settings?tab=automation /pulse/settings?tab=knowledge /pulse/settings?tab=memory /pulse/settings?tab=vcs',
13:'/pulse/settings?tab=members',14:'/pulse/repos /admin/fleet/repos',15:'/pulse/fleet/repos/r1/config',16:'/agents /pulse/agents',
17:'/admin/fleet/model-access',18:'/admin/fleet/provider-keys /pulse/settings?tab=provider-keys',19:'/admin/fleet/runners',20:'/admin/fleet/credentials',
21:'/admin/fleet /pulse/fleet/overview',22:'/admin/fleet/budgets /pulse/fleet/budgets',23:'/pulse/fleet/schedules /pulse/fleet/schedules/s1',
24:'/admin/fleet/analytics /pulse/fleet/analytics',25:'/pulse/search?q=restore',26:'/pulse/search',27:'/pulse/labels',28:'/pulse/kb',
29:'/pulse/memory',30:'/pulse/code-intel',31:'/pulse/timeline',32:'/admin/skills /pulse/settings?tab=skills',33:'/pulse/settings?tab=tools',
34:'/admin/approval-policies /pulse/approval-policies',35:'/notifications /settings/notifications',36:'/login?redirect=/pulse/search /register',
37:'/invite/test-invitation',38:'/forgot-password /reset-password/test-reset',39:'/settings/account',40:'/admin/users',41:'/admin/roles',
42:'/admin/security',43:'/admin/audit',44:'/admin/outbox',45:'/admin/slos',46:'/pulse/labels',47:'/pulse/search?q=restore /missing/page/route'}
const perms=[...new Set(fs.globSync(['pages/**/*.vue','components/**/*.vue','composables/*.ts','lib/*.ts'],{cwd:web})
.flatMap(f=>Array.from(fs.readFileSync(web+'/'+f,'utf8').matchAll(/['"]([a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+)['"]/g),m=>m[1])))]
const user={id:'u1',name:'Alex',email:'alex@example.invalid',twoFactorEnabled:false}
const project={id:'p1',slug:'pulse',name:'Pulse',key:'PULSE',description:'Restore a workspace',members:[],settings:{},role:'owner'}
const list=(records=[])=>({records,current:1,size:20,total:records.length,hasNext:false})
const origin='https://audit.invalid'
function reply(p,id){
  if(p==='/me/permissions')return {keys:limited?[]:perms}
  if(p==='/projects/pulse')return project
  if(p==='/projects')return [project]
  if(p==='/home')return {projects:[],needsYou:[],recent:[]}
  if(p.includes('unread'))return {count:0,unreadCount:0}
  return require('./fixtures.cjs')(p,id,list)
}
async function visit(browser,id,url,index,width,lang){
 const out={id,url,width,lang,calls:[],errors:[],queries:[]}
 const page=await browser.newPage({locale:lang==='zh'?'zh-CN':'en-US',colorScheme:lang==='zh'?'dark':'light',viewport:{width,height:width<600?844:900},serviceWorkers:'block'})
 page.setDefaultTimeout(1400)
 await page.context().addCookies([{name:'koda_locale',value:lang,url:origin}])
 page.on('pageerror',e=>out.errors.push(e.message.slice(0,150)))
 page.on('console',m=>{if(m.type()==='error')out.errors.push(m.text().slice(0,125))})
 await page.route('**/*',async r=>{
   const req=r.request(),u=new URL(req.url()),p=u.pathname
   if(u.origin!==origin)return r.abort()
   if(p.startsWith('/api/')){
     const k=p.slice(4)
     out.calls.push(req.method()+' '+k)
     if(u.search&&![ '/me/permissions','/live' ].includes(k))out.queries.push(k+u.search)
     if(k==='/auth/me')return id===47&&!index&&!out.retryStarted?r.fulfill({status:503,json:{message:'Unavailable'}}):r.fulfill({json:{user:[36,37,38].includes(id)?null:user}})
     if(limited&&k!=='/me/permissions'&&k!=='/projects/pulse'&&k!=='/projects'&&k!=='/me/notifications'&&k!=='/me/notifications/unread-count'&&k!=='/approvals/counts'&&k!=='/live'&&k!=='/auth/refresh')return r.fulfill({status:403,json:{ret:403,message:'Synthetic access denied'}})
     if(k==='/auth/refresh')return r.fulfill({json:{ok:true}})
     if(k==='/fleet/enrollments')return r.fulfill({json:{ret:0,data:{token:'demo-only-not-usable',expiresAt:'2026-12-17T06:00:00Z'}}})
     if(k.endsWith('/stop')||k.endsWith('/retry'))return r.fulfill({status:202,json:{ret:0,data:{status:'pending',id:'hold1',permissionKey:k.endsWith('/stop')?'fleet.flow.stop':'outbox.retry'}}})
     if(id===30&&k==='/code-intel/symbols'&&u.searchParams.get('q')==='offline')return r.fulfill({status:503,json:{ret:503,message:'Lookup unavailable'}})
     if(id===28&&k.endsWith('/kb/search')){
       const q=req.postDataJSON().query
       out.queries.push(q)
       if(q==='slow')await new Promise(resolve=>setTimeout(resolve,900))
       return r.fulfill({json:{ret:0,data:{verdict:null,bestMatch:null,results:q==='restoreSession'?[]:[{id:'doc',source:'doc',sourceId:'intro',content:'Result for '+q,similarity:'high',score:0.95,createdAt:'2026-12-16T05:12:00Z'}]}}})
     }
     if(id===34&&req.method()==='POST')out.pattern=req.postDataJSON().permissionPattern
     if(k.endsWith('/search'))return r.fulfill({json:{ret:0,data:{records:[],results:[],items:[],hits:[]}}})
     if(req.method()!=='GET')return r.fulfill({status:422,json:{ret:422,message:'Synthetic refusal'}})
     if(k==='/live'||req.resourceType()==='eventsource')return r.fulfill({status:204})
     return r.fulfill({json:{ret:0,data:reply(k,id)}})
   }
   const file=path.resolve(root,'.'+p)
   if(p.startsWith('/_nuxt/')&&file.startsWith(root+'/')&&fs.existsSync(file)&&fs.statSync(file).isFile())return r.fulfill({path:file})
   if(req.isNavigationRequest())return r.fulfill({path:root+'/index.html'})
   out.errors.push(p.slice(0,85))
   return r.abort()
 })
 try{
   await page.goto(origin+url)
   await page.waitForFunction(()=>document.body.innerText.trim().length>5,null,{timeout:4000}).catch(()=>{})
   await page.waitForTimeout(380)
   const main=page.locator('main').last()
   out.path=page.url().slice(origin.length)
   out.text=(await (await main.count()?main:page.locator('body')).innerText()).replace(/\s+/g,' ').slice(0,850)
   out.meta=await page.evaluate(()=>({lang:document.documentElement.lang,theme:document.documentElement.className,overflow:document.documentElement.scrollWidth-innerWidth,headings:[...document.querySelectorAll('h1,h2')].map(e=>e.innerText).slice(0,8),buttons:[...document.querySelectorAll('main button')].map(b=>b.dataset.testid||b.innerText).slice(0,18)}))
   if(limited){
     out.enabled=await page.locator('main button:visible:enabled').evaluateAll(es=>es.map(e=>e.dataset.testid||e.innerText))
     out.disabled=await page.locator('main button:visible:disabled').evaluateAll(es=>es.map(e=>e.dataset.testid||e.innerText))
   }
   if(!process.env.SURVEY&&!limited){
     await page.addScriptTag({content:axe})
     out.axe=await page.evaluate(async()=> (await axe.run(document.querySelector('main')||document,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']}})).violations.map(v=>({rule:v.id,n:v.nodes.length,sample:v.nodes.slice(0,3).map(n=>[n.target,n.failureSummary.slice(0,190)])})))
     await interact(page,out,index)
     await page.waitForTimeout(200)
     if(width===390||width===1440)await page.screenshot({path:path.join(__dirname,id+'-'+index+'-'+width+'.png')})
     if(out.dialog){
       await page.keyboard.press('Escape');await page.waitForTimeout(300)
       out.escape=await page.evaluate(()=>[!!document.querySelector('[role=dialog],[role=alertdialog]'),document.activeElement.tagName,document.activeElement.dataset.testid])
     }
   }
 }catch(e){out.issue=e.message.slice(0,220)}
 finally{await page.close()}
 return out
}
const interact=require('./interact.cjs')
async function main(){
 const browser=await chromium.launch()
 try{
 for(const [n,paths] of Object.entries(routes)){
  const id=Number(n)
  if(ids.length&&!ids.includes(id)||limited&&[36,37,38,47].includes(id))continue
  const results=[]
  for(const [index,url] of paths.split(' ').entries()){
    const cases=limited||process.env.SURVEY?[[390,'en']]:[[390,'en'],[320,'zh'],[768,'en'],[1280,'zh'],[1440,'en']]
    for(let i=0;i<cases.length;i+=3)results.push(...await Promise.all(cases.slice(i,i+3).map(([w,l])=>visit(browser,id,url,index,w,l))))
  }
  fs.writeFileSync(path.join(__dirname,(limited?'restricted-':process.env.SURVEY?'survey-':'')+id+'.json'),JSON.stringify({version:browser.version(),results},null,2)+'\n')
  console.log(n,results.map(r=>r.issue||r.text?.slice(0,36)).join(' | '))
 }
 }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
