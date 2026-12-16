// From repository root, Node 22+, installed Bun dependencies, built CSS and Playwright Chromium.
const {createRequire}=require('node:module')
const {resolve,join}=require('node:path')
const {readFileSync,writeFileSync,globSync}=require('node:fs')
const assert=require('node:assert/strict')
const root=resolve('apps/web')
const web=createRequire(join(root,'package.json'))
const {parse,compileScript}=web('vue/compiler-sfc')
const {chromium}=web('@playwright/test')
const esbuild=require(resolve(globSync('node_modules/.bun/esbuild@*/node_modules/esbuild')[0]))
const mocks={
  useApi:'export class ApiError extends Error {} export const extractApiError=e=>e.message,extractErrorStatus=e=>e.status',
}
async function main(){
  const bundle=await esbuild.build({
    stdin:{resolveDir:root,contents:readFileSync(join(__dirname,'fixture.js'),'utf8')},
    bundle:true,write:false,alias:{'~':root},define:{'process.env.NODE_ENV':'"production"'},
    plugins:[{name:'sfc',setup(build){
      build.onLoad({filter:/\/composables\/\w+\.ts$/},({path})=>{
        const contents=mocks[path.split('/').pop().split('.')[0]]
        if(contents)return {contents}
      })
      build.onLoad({filter:/\.vue$/},({path})=>{
        let source=readFileSync(path,'utf8')
        if(!source.includes('<script'))source+='<script setup>const placeholder = true</script>'
        const {descriptor}=parse(source,{filename:path})
        return {contents:compileScript(descriptor,{id:'probe',inlineTemplate:true}).content,loader:'ts'}
      })
    }}]
  })
  const css=readFileSync(globSync('apps/web/.output/public/_nuxt/entry*.css')[0],'utf8')
  const browser=await chromium.launch()
  const results=[]
  try{
    const page=await browser.newPage()
    page.setDefaultTimeout(2200)
    const errors=[]
    page.on('pageerror',e=>{console.error(e.message);errors.push(e.message)})
    page.on('console',m=>{if(m.type()==='error'){console.error(m.text().slice(0,150));errors.push(m.text().slice(0,250))}})
    await page.route('**/*',r=>r.abort())
    const by=id=>page.getByTestId(id)
    const btn=async key=>page.getByRole('button',{name:await page.evaluate(k=>t(k),key),exact:true}).first()
    const shot=name=>page.screenshot({path:join(__dirname,name+'.png')})
    const title=by('ticket-title-input')
    const reason=page.locator('#ticket-action-comment')
    const draft=page.locator('form textarea').first()
    const dispatch=by('ticket-fleet-dispatch')
    const chip=by('ticket-status-chip')
    for(const width of [390,320,768,1280,1440])for(const [theme,lang] of [['light','en'],['dark','zh']]){
      await page.goto('about:blank')
      await page.setViewportSize({width,height:width<500?844:900})
      await page.setContent('<!doctype html><html class="'+theme+'" lang="'+lang+'"><style>'+css+'</style><body><div id="app"></div></body></html>')
      await page.evaluate(s=>window.scenario=s,{lang})
      await page.addScriptTag({content:bundle.outputFiles[0].text})
      const out={width,theme,lang}
      await chip.waitFor()
      out.run=await by('ticket-fleet-run-link').getAttribute('href')
      out.dispatch=await dispatch.getAttribute('href')
      assert.match(out.dispatch,/tickets=PULSE-42/)
      assert.equal(out.run,'/pulse/fleet/jobs/job1')
      assert.equal(await by('ticket-feed-event').count(),1)
      out.overflow=await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)
      if([390,1440].includes(width))await shot(lang+'-'+width)
      await by('ticket-view-threads').click()
      assert.equal(await page.locator('a[href="/pulse/threads/discussion"]').count(),1)
      await by('ticket-view-runs').click()
      const watch=by('ticket-watch-toggle')
      for(const value of ['true','false']){
        await watch.click()
        assert.equal(await watch.getAttribute('aria-pressed'),value)
      }
      await page.evaluate(()=>state.mode='failed')
      await (await btn('tickets.actions.verify')).click()
      await reason.fill('Reproduced after reconnect')
      await (await btn('common.confirm')).click()
      await page.waitForFunction(()=>state.errors.length===1)
      await reason.waitFor({state:'hidden'})
      await (await btn('tickets.actions.verify')).click()
      out.retryReason=await reason.inputValue()
      await page.evaluate(()=>state.mode='pending')
      await reason.fill('Reproduced after reconnect')
      await (await btn('common.confirm')).click()
      await reason.waitFor({state:'hidden'})
      out.pendingStatus=await chip.getAttribute('data-status')
      await page.keyboard.press('e')
      await title.fill('New title awaiting approval')
      await (await btn('common.save')).click()
      await title.waitFor({state:'hidden'})
      out.pendingTitle=await page.locator('h1').innerText()
      await draft.fill('Keep this comment until confirmed')
      await page.locator('form button[type=submit]').click()
      await page.waitForFunction(()=>state.success.length>=3)
      out.commentAfter=await draft.inputValue()
      out.pending=await page.evaluate(()=>({messages:state.success.slice(),calls:state.calls.slice(),errors:state.errors.slice()}))
      out.commentCount=await by('comment-body').count()
      await page.evaluate(()=>state.mode='success')
      await (await btn('tickets.actions.verify')).click()
      await reason.fill('Confirmed after reconnect')
      await (await btn('common.confirm')).click()
      await page.waitForFunction(()=>document.querySelector('[data-testid=ticket-status-chip]').dataset.status==='VERIFIED')
      await page.evaluate(()=>state.mode='failed')
      await page.keyboard.press('e')
      await title.fill('Updated title')
      await page.evaluate(()=>{state.ticket.description='Newer text from another reviewer';state.ticket.allowedActions=[];state.events[0].onResync()})
      await by('ticket-no-actions').waitFor()
      await (await btn('common.save')).click()
      await page.waitForFunction(()=>state.calls.length===6)
      out.concurrent=await page.evaluate(()=>({latest:state.ticket.description,submitted:state.calls.at(-1).values.description}))
      out.editAfterError=await title.inputValue()
      await title.dispatchEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true})
      out.compositionSaves=await page.evaluate(()=>state.calls.length-6)
      await draft.fill('Independent comment')
      await draft.press('Escape')
      out.editSurvivedEscape=await title.isVisible()
      if(out.editSurvivedEscape)await page.keyboard.press('Escape')
      await page.evaluate(()=>{state.permissions.value.clear();state.ticket.allowedActions=[];state.events[0].onResync()})
      await dispatch.waitFor({state:'detached'})
      await by('ticket-fleet-run-link').waitFor({state:'detached'})
      await page.locator('h1').click()
      out.restricted={dispatch:await dispatch.count(),run:await by('ticket-fleet-run-link').count(),
        edit:await (await btn('common.edit')).count(),comment:await draft.count()}
      await page.keyboard.press('e')
      out.restricted.shortcut=await title.isVisible()
      if(out.restricted.shortcut)await page.keyboard.press('Escape')
      await page.evaluate(()=>state.events[0].onEvent({ticketId:'t',action:'deleted'}))
      await by('ticket-deleted-notice').waitFor()
      out.deleted={edit:await (await btn('common.edit')).count(),comment:await draft.count(),watch:await watch.count()}
      if(lang==='en'&&width===390){
        await page.evaluate(()=>window.scrollTo(0,0))
        await shot('deleted-390')
      }
      assert.deepEqual(errors,[])
      results.push(out)
    }
    writeFileSync(join(__dirname,'results.json'),JSON.stringify({browser:browser.version(),results},null,2)+'\n')
    console.log(results.length,JSON.stringify(results[0]))
  }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
