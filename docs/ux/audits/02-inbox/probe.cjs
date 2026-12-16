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
  useFleetBudgetPage:'export const isForbidden=e=>e.status===403',
  useNotifications:'export const useNotifications=()=>({unreadCount:3})',
  useInboxCounts:"export const useInboxCounts=()=>({value:{total:2,projects:[{slug:'pulse',pending:2,projectId:'p'}]}})"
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
        const {descriptor}=parse(readFileSync(path,'utf8'),{filename:path})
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
    page.on('pageerror',e=>errors.push(e.message))
    page.on('console',m=>{if(m.type()==='error') errors.push(m.text().slice(0,250))})
    await page.route('**/*',r=>r.abort())
    const by=id=>page.getByTestId(id)
    const toggle=id=>by('approval-request-row-'+id).getByRole('button').first()
    const approve=by('approval-request-approve'),reject=by('approval-request-reject')
    const comment=by('approval-request-comment')
    for(const width of [390,320,768,1280,1440])for(const theme of ['light','dark'])for(const lang of ['en','zh']){
      const project=lang==='zh'
      await page.goto('about:blank')
      await page.setViewportSize({width,height:width<500?844:900})
      await page.setContent('<!doctype html><html class="'+theme+'" lang="'+lang+'"><style>'+css+'</style><body><div id="app"></div></body></html>')
      await page.evaluate(s=>window.scenario=s,{lang,project})
      await page.addScriptTag({content:bundle.outputFiles[0].text})
      await toggle('edit').waitFor()
      const out={width,theme,lang,project}
      assert.equal(await by('approval-request-toggle').first().locator('..').getAttribute('data-testid'),'approval-request-row-edit')
      await by('approvals-inbox-next').click()
      await toggle('last').waitFor()
      out.pagerFocus=await page.evaluate(()=>document.activeElement.tagName)
      await by('approvals-inbox-prev').click()
      await by('approvals-mine').check()
      await toggle('own').click()
      await by('approval-request-cancel').waitFor()
      assert.equal(await approve.count(),0)
      await by('approvals-mine').uncheck()
      await toggle('edit').press('Enter')
      await approve.waitFor()
      await by('approval-request-raw').locator('summary').click()
      await by('approval-request-input').waitFor()
      await by('approval-preview-original-description').waitFor()
      out.rawOverflow=await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)
      await by('approval-request-raw').locator('summary').click()
      if([390,1440].includes(width)&&((lang==='en'&&theme==='light')||(lang==='zh'&&theme==='dark')))
        await page.screenshot({path:join(__dirname,lang+'-'+width+'.png'),fullPage:true})
      await comment.fill('a'.repeat(2001))
      await reject.click()
      await by('approval-request-comment-error').waitFor()
      out.validation=await comment.evaluate(el=>[el.getAttribute('aria-invalid'),el.getAttribute('aria-describedby'),document.activeElement.dataset.testid])
      await comment.fill('Please revise')
      out.stillInvalid=await by('approval-request-comment-error').isVisible()
      await toggle('edit').click()
      await toggle('edit').click()
      out.reopenedDraft=await comment.inputValue()
      await page.evaluate(async()=>{data.failed=true;await refresh()})
      assert(await approve.isDisabled())
      await page.evaluate(async()=>{data.failed=false;await refresh()})
      assert(await approve.isEnabled())
      await page.evaluate(()=>{data.row.expiresAt=new Date(Date.now()-5000).toISOString()})
      await toggle('edit').click()
      await toggle('edit').click()
      await page.evaluate(()=>refresh())
      out.countdown=await by('approval-request-countdown').first().innerText()
      out.expiredControls=[await approve.isEnabled(),await reject.isEnabled()]
      await page.evaluate(()=>{data.row.expiresAt=new Date(Date.now()+600000).toISOString()})
      await toggle('edit').click()
      await toggle('edit').click()
      await comment.fill('x'.repeat(160))
      await reject.click()
      await by('approval-request-status').waitFor()
      out.after=await page.evaluate(()=>({focus:document.activeElement.tagName,overflow:document.documentElement.scrollWidth-innerWidth,
        posts:data.posts.length,queries:data.queries.slice(0,5),errors:data.errors}))
      assert.equal(out.after.posts,1)
      assert.equal(out.after.queries[1].current,'2')
      assert.equal(out.after.queries[3].mine,'true')
      assert.equal(out.after.queries[0].projectId,project?'p':undefined)
      assert.deepEqual(errors,[])
      if(width===390&&lang==='en'&&theme==='light') await page.screenshot({path:join(__dirname,'long-comment.png'),fullPage:true})
      results.push(out)
    }
    writeFileSync(join(__dirname,'results.json'),JSON.stringify({browser:browser.version(),results},null,2)+'\n')
    console.log(results.length,results[0])
  }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
