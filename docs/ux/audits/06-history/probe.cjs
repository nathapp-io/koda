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
// Optional diagnostic only. Never write to application source.
const diagnostic=process.argv.includes('--compare-open')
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
        if(diagnostic && path.endsWith('/ui/select/Select.vue')){
          source=source.replace('v-bind="props"', 'v-bind="props" :open="undefined"')
        }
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
    const origin='https://history.invalid/pulse/fleet'
    await page.route('**/*',r=>r.request().url()===origin?r.fulfill({contentType:'text/html',body:'<!doctype html><div id="app"></div>'}):r.abort())
    const by=id=>page.getByTestId(id)
    const shot=name=>page.screenshot({path:join(__dirname,name+'.png')})
    const chip=id=>by('fleet-filter-chip-'+id)
    const row=id=>by('fleet-job-row-job'+id)
    const inspect=id=>by('inspect-job'+id)
    const btn=async key=>page.getByRole('button',{name:await page.evaluate(k=>t(k),key),exact:true}).first()
    const retry=by('run-retry'),cancel=by('run-cancel'),panel=by('run-inspector')
    const focus=()=>page.evaluate(()=>[document.activeElement.tagName,document.activeElement.dataset.testid])
    for(const width of (diagnostic?[390]:[390,320,768,1280,1440]))for(const [theme,lang] of (diagnostic?[['light','en']]:[['light','en'],['dark','zh']])){
      await page.setViewportSize({width,height:width<500?844:900})
      await page.goto(origin)
      await page.addStyleTag({content:css})
      await page.evaluate(s=>{window.scenario=s;document.documentElement.className=s.theme;document.documentElement.lang=s.lang},{theme,lang})
      await page.addScriptTag({content:bundle.outputFiles[0].text})
      const out={width,theme,lang}
      await row(1).waitFor()
      assert.equal(await by('fleet-jobs-table').locator('li').first().getAttribute('data-testid'),'fleet-job-row-job1')
      assert.equal(await page.evaluate(()=>state.details.length),0)
      out.overflow=await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)
      if(diagnostic){
        await page.locator('summary').first().click()
        for(const [key,label] of [['repo','east.example'],['runner','Builder'],['requester','Alex']]){
          await by('fleet-filter-'+key).press('Enter')
          await page.getByRole('option').filter({hasText:label}).click()
        }
        const q=await page.evaluate(()=>state.queries.at(-1))
        assert.deepEqual(q,{repoId:'east',runnerId:'r',requestedById:'a',size:'20'})
        assert.deepEqual(errors,[])
        writeFileSync(join(__dirname,'comparison.json'),JSON.stringify({diagnostic:'open explicitly undefined',query:q},null,2)+'\n')
        console.log(q)
        return
      }
      if([390,1440].includes(width))await shot(lang+'-'+width)
      out.repos=await Promise.all([row(1),row(0)].map(r=>r.locator('p').first().innerText()))
      await inspect(1).press('Enter')
      await cancel.waitFor()
      assert.deepEqual(await page.evaluate(()=>state.details),['job1'])
      await cancel.press('Enter')
      out.confirmFocus=await focus()
      await by('run-confirm').click()
      await panel.getByRole('status').filter({hasText:'cancel-hold'}).waitFor()
      assert.equal(await cancel.count(),0)
      if(width===390&&lang==='en')await shot('cancel-pending')
      await inspect(1).click()
      await inspect(1).click()
      await panel.locator('a').first().waitFor()
      out.cancelAfterReopen=await cancel.count()
      if(width===390&&lang==='en')await shot('cancel-reopened')
      await inspect(0).click()
      await retry.click()
      await by('run-confirm').click()
      await retry.waitFor()
      out.retry=await page.evaluate(()=>({messages:state.messages,posts:state.posts,job:state.rows[0].state}))
      out.retryOffered=await retry.isEnabled()
      if(width===390&&lang==='en')await shot('retry-pending')
      await inspect(2).click()
      assert.match(await by('run-review').getAttribute('href'),/prNumber=73/)
      await page.evaluate(()=>{state.slow=true})
      await chip('active').click()
      await chip('COMPLETED').click()
      await row(2).waitFor()
      await page.waitForTimeout(400)
      assert.equal(await row(1).count(),0)
      await page.evaluate(()=>{state.slow=false})
      await chip('attention').click()
      await row(1).waitFor()
      await page.locator('summary').first().click()
      await by('fleet-linked').selectOption('thread')
      assert.equal(await by('fleet-jobs-table').locator('li').count(),1)
      await page.evaluate(()=>{state.fail=true;state.rows[1].pendingApprovals=0;state.events.onApprovalRequest()})
      await page.waitForFunction(()=>state.errors.length===1)
      out.stale={badge:await by('fleet-job-needs-approval-job1').count(),retry:await (await btn('common.retry')).count()}
      await page.evaluate(()=>{state.fail=false;state.events.onResync()})
      await by('fleet-jobs-table').waitFor({state:'detached'})
      await by('fleet-clear').press('Enter')
      await row(1).waitFor()
      out.clearFocus=await focus()
      await chip('FAILED').click()
      await row(0).waitFor()
      await (await btn('fleet.jobs.next')).press('Enter')
      await row(22).waitFor()
      out.pageFocus=await focus()
      await inspect(22).click()
      await retry.waitFor()
      out.before=await page.evaluate(()=>({query:state.queries.at(-1),url:location.href}))
      await row(22).locator('a').first().click()
      await page.getByText('Synthetic detail').waitFor()
      await page.goBack()
      await by('fleet-jobs-table').waitFor()
      out.after=await page.evaluate(()=>({query:state.queries.at(-1),url:location.href,expanded:!!document.querySelector('[data-testid=run-inspector]')}))
      await page.locator('summary').first().click()
      await by('fleet-exact-state').selectOption('FAILED')
      await by('fleet-linked').selectOption('schedule')
      out.selects={}
      for(const key of ['repo','runner','requester']){
        const trigger=by('fleet-filter-'+key)
        const attempts=[]
        for(const method of ['click','Enter','ArrowDown']){
          if(method==='click')await trigger.click()
          else await trigger.press(method)
          await page.waitForTimeout(125)
          attempts.push({method,expanded:await trigger.getAttribute('aria-expanded'),
            options:await page.getByRole('option').count(),disabled:await trigger.isDisabled()})
          await page.keyboard.press('Escape')
        }
        out.selects[key]=attempts
      }
      out.combined=await page.evaluate(()=>state.queries.at(-1))
      assert.equal(out.combined.linked,'schedule')
      assert.equal(await by('fleet-jobs-table').locator('li').count(),1)
      out.advancedOverflow=await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)
      if(width===390&&lang==='en')await shot('filters')
      await page.evaluate(()=>state.fail=true)
      await by('fleet-linked').selectOption('ticket')
      const retryList=await btn('common.retry')
      await retryList.waitFor()
      assert.equal(await by('fleet-jobs-table').count(),0)
      await page.evaluate(()=>state.fail=false)
      await retryList.click()
      await row(0).waitFor()
      await by('fleet-clear').click()
      await row(1).waitFor()
      await page.evaluate(()=>state.permissions.value.clear())
      await inspect(0).click()
      await panel.locator('a').first().waitFor()
      assert.equal(await retry.count(),0)
      assert(await by('fleet-dispatch-button').isDisabled())
      assert.equal(await by('run-ticket-count').count(),0)
      out.queries=await page.evaluate(()=>state.queries)
      assert.deepEqual(errors,[])
      results.push(out)
    }
    writeFileSync(join(__dirname,'results.json'),JSON.stringify({browser:browser.version(),results},null,2)+'\n')
    console.log(results.length,JSON.stringify(results[0]))
  }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
