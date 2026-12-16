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
        if(path.includes('/fleet/config/'))return {contents:'export default {render:()=>null}'}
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
    const origin='https://inspector.invalid/pulse/fleet/jobs/job1'
    await page.route('**/*',r=>r.request().url()===origin?r.fulfill({contentType:'text/html',body:'<!doctype html><div id="app"></div>'}):r.abort())
    const by=id=>page.getByTestId(id)
    const shot=name=>page.screenshot({path:join(__dirname,name+'.png'),fullPage:true})
    const diagnostic=!!process.env.DIAG
    for(const width of (diagnostic?[390]:[390,320,768,1280,1440]))for(const [theme,lang] of (diagnostic?[['light','en']]:[['light','en'],['dark','zh']])){
      await page.setViewportSize({width,height:width<500?844:900})
      await page.goto(origin)
      await page.addStyleTag({content:css})
      await page.evaluate(s=>{window.scenario=s;document.documentElement.className=s.theme;document.documentElement.lang=s.lang},{theme,lang})
      await page.addScriptTag({content:bundle.outputFiles[0].text})
      const out={width,lang}
      const cancel=by('fleet-job-cancel'),retry=by('fleet-job-requeue')
      await by('fleet-job-progress').waitFor()
      if([390,1440].includes(width))await shot(lang+'-'+width)
      await by('fleet-story-view-graph').click()
      await by('fleet-story-edge').first().waitFor({state:'attached'})
      out.nodes=await by('fleet-story-node').count()
      await page.getByRole('tab').last().click()
      out.event=await by('fleet-job-event').locator(':scope > span').last().evaluate(el=>[el.offsetWidth,el.offsetHeight,el.innerText])
      out.logs=await by('fleet-job-timeline-logs').getAttribute('href')
      if(width===320)await shot(lang+'-timeline')
      await cancel.click()
      await by('fleet-job-cancel-confirm').click()
      await cancel.waitFor()
      out.afterApproval=await cancel.isEnabled()
      await page.evaluate(()=>{state.job.cancelRequestedAt=new Date().toISOString();state.events.onResync()})
      await by('fleet-job-cancel-pending').waitFor()
      out.afterCancel=await cancel.isEnabled()
      await page.evaluate(()=>{state.hold=true;state.events.onResync()})
      await page.waitForFunction(()=>!!state.release)
      await page.evaluate(()=>{Object.assign(state.job,{state:'FAILED',cancelRequestedAt:null,stateReason:'Build failed'});state.events.onResync()})
      await retry.waitFor()
      await page.evaluate(()=>state.release())
      await cancel.waitFor()
      out.staleCancel=await cancel.isEnabled()
      await page.evaluate(()=>{state.fail=true;resetJob({})})
      await retry.click()
      await page.getByRole('tab').last().click()
      out.timeline=await by('fleet-job-timeline').innerText()
      Object.assign(out,await page.evaluate(()=>({messages:state.messages,errors:state.errors,posts:state.posts})))
      await page.evaluate(()=>resetJob({command:'AGENT',state:'COMPLETED',stateReason:null,agentResult:{status:'completed',model:'demo',output:'summary',truncated:true,deniedAsks:[],deniedAsksTruncated:false}}))
      await by('fleet-agent-output').waitFor()
      out.truncated=await by('fleet-agent-truncated').isVisible()
      await page.evaluate(()=>{state.fail=false;resetJob({command:'RUN',agentResult:null,resultPrUrl:'https://github.com/demo/web/pull/73',
        workflow:{outcome:'draft',reasons:['Review needed'],openItems:[{id:'A',kind:'review',issue:'Review test',file:'test.ts',line:4}]}})})
      const input=by('ruling-reason-A'),keyword=page.locator('#ruling-keyword-A')
      await input.waitFor()
      await keyword.click()
      out.keyword=await keyword.getAttribute('aria-expanded')
      await page.keyboard.press('Escape')
      await input.fill('Reviewed the failing test')
      out.before=await input.inputValue()
      const previous=await input.elementHandle()
      await page.evaluate(()=>state.events.onResync())
      await page.waitForFunction(el=>!el.isConnected,previous)
      out.after=await input.inputValue()
      const finish=by('fleet-job-open-items').getByTestId('fleet-job-finish')
      await finish.click()
      out.finish=await by('finish-approval').getAttribute('href')
      out.finishDisabled=await finish.isDisabled()
      assert.deepEqual(errors,[])
      results.push(out)
    }
    writeFileSync(join(__dirname,'results.json'),JSON.stringify({browser:browser.version(),results},null,2)+'\n')
    console.log(results.length,JSON.stringify(results[0]))
  }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
