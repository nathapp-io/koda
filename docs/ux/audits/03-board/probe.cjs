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
  useApi:'export const extractApiError=e=>e.message',
  useProjectRef:"export const useProjectRef=()=>({name:{value:'Pulse'},load:async()=>{}})"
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
        if(path.endsWith('/ProjectSetupChecklist.vue'))return {contents:'export default {render:()=>null}'}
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
    const search=page.locator('#board-search')
    for(const width of [390,320,768,1280,1440])for(const [theme,lang] of [['light','en'],['dark','zh']]){
      const height=width===320?568:width===390?844:900
      await page.goto('about:blank')
      await page.setViewportSize({width,height})
      await page.setContent('<!doctype html><html class="'+theme+'" lang="'+lang+'"><style>'+css+'</style><body><div id="app"></div></body></html>')
      await page.evaluate(s=>window.scenario=s,{lang})
      await page.addScriptTag({content:bundle.outputFiles[0].text})
      const out={width,height,theme,lang}
      const scroller=by('board-scroll-container')
      await scroller.waitFor()
      const btn=async key=>page.getByRole('button',{name:await page.evaluate(k=>t(k),key),exact:true}).first()
      const shot=async name=>page.screenshot({path:join(__dirname,name+'.png')})
      out.layout=await page.evaluate(()=>{
        const bounds=document.querySelector('[data-testid=board-scroll-right] button').getBoundingClientRect()
        return {overflow:document.documentElement.scrollWidth-innerWidth,arrowTop:Math.round(bounds.top),
          cards:document.querySelectorAll('[role=button]').length}
      })
      if([390,1440].includes(width))await shot(lang+'-'+width)
      await page.locator('#board-filter-assignee').selectOption('a')
      await page.locator('#board-filter-type').selectOption('BUG')
      await page.locator('#board-filter-label').selectOption('tag')
      await (await btn('tickets.priority.HIGH')).click()
      assert.equal(await scroller.locator('[role=button]').count(),25)
      await (await btn('tickets.filter.clear')).click()
      out.clearFocus=await page.evaluate(()=>document.activeElement.tagName)
      await search.fill('pulse-101')
      await scroller.waitFor({state:'hidden'})
      await page.evaluate(()=>state.failMore=true)
      await (await btn('tickets.loadMore')).click()
      await page.evaluate(()=>state.failMore=false)
      await (await btn('tickets.loadMore')).click()
      const target=scroller.locator('[role=button]').first()
      await target.press('Enter')
      await target.press('Space')
      assert.deepEqual(await page.evaluate(()=>state.paths),Array(2).fill('/pulse/tickets/PULSE-101'))
      await search.fill('')
      await page.evaluate(()=>{state.rows[0].assignee.id='long';state.rows[0].assignee.name='A'.repeat(70);state.events.onResync()})
      await page.waitForFunction(()=>document.querySelector('#board-filter-assignee').textContent.includes('A'.repeat(70)))
      if(width===390&&lang==='en')await shot('long-assignee')
      out.longNameOverflow=await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)
      await page.evaluate(()=>{state.rows[0].assignee.id='a';state.rows[0].assignee.name='Alex Chen';state.events.onResync()})
      await page.waitForFunction(()=>!document.querySelector('#board-filter-assignee').textContent.includes('A'.repeat(70)))
      await search.fill('PULSE-101')
      await (await btn('tickets.newTicket')).click()
      const title=page.locator('#create-ticket-title')
      const submit=page.locator('form button[type=submit]')
      await title.fill('New report')
      await page.locator('#create-ticket-type').selectOption('BUG')
      await page.waitForTimeout(300)
      const bounds=()=>page.evaluate(()=>{
        const box=selector=>document.querySelector(selector).getBoundingClientRect()
        return {titleTop:Math.round(box('#create-ticket-title').top),submitBottom:Math.round(box('form button[type=submit]').bottom),height:innerHeight}
      })
      out.dialog=await bounds()
      out.tabs=await page.getByRole('tab').allTextContents()
      if(width===320){
        await submit.evaluate(el=>el.scrollIntoView({block:'center'}))
        out.smallAfterScroll=await bounds()
        out.smallActionable=await submit.click({trial:true,timeout:450}).then(()=>true,()=>false)
      }
      if(width===320&&lang==='en')await shot('dialog-320')
      await page.setViewportSize({width,height:400})
      await submit.focus()
      await submit.evaluate(el=>el.scrollIntoView({block:'center'}))
      out.short=await bounds()
      out.shortActionable=await submit.click({trial:true,timeout:450}).then(()=>true,()=>false)
      await page.setViewportSize({width,height:900})
      await page.evaluate(()=>state.mode='failed')
      await submit.click()
      await page.waitForFunction(()=>state.posts.length===1)
      assert.equal(await title.inputValue(),'New report')
      await page.evaluate(()=>state.mode='pending')
      await submit.click()
      await page.waitForFunction(()=>state.success.length===1 && !document.querySelector('form button[type=submit]').disabled)
      out.pendingEnabled=await submit.isEnabled()
      if(out.pendingEnabled){await submit.click();await page.waitForFunction(()=>state.success.length===2)}
      out.held=await page.evaluate(()=>state.success.slice())
      await page.evaluate(()=>state.mode='success')
      await submit.click()
      await title.waitFor({state:'hidden'})
      out.after=await page.evaluate(()=>({posts:state.posts.length,errors:state.errors,
        query:document.querySelector('#board-search').value,matches:document.querySelectorAll('[role=button]').length,
        status:document.querySelector('[aria-live=polite]')?.innerText}))
      if(width===390&&lang==='en')await shot('after-create')
      await (await btn('tickets.loadMore')).click()
      await target.waitFor()
      out.restored=await target.textContent().then(s=>s.includes('PULSE-101'))
      assert.deepEqual(errors,[])
      results.push(out)
    }
    writeFileSync(join(__dirname,'results.json'),JSON.stringify({browser:browser.version(),results},null,2)+'\n')
    console.log(results.length,results[0])
  }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
