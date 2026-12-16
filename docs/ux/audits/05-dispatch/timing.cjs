// From repository root, Node 22+, installed Bun dependencies, built CSS and Playwright Chromium.
// Use the same compiler, dependencies and error reporting as the main probe.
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

    for(const delay of [0,5,15,30,80,250]){
      await page.goto('about:blank')
      await page.setViewportSize({width:390,height:844})
      await page.setContent('<!doctype html><html><style>'+css+'</style><body><div id="app"></div></body></html>')
      await page.evaluate(()=>window.scenario={lang:'en'})
      await page.addScriptTag({content:bundle.outputFiles[0].text})
      await by('dispatch-prefilled').waitFor()
      await by('dispatch-repo').selectOption('west')
      await by('dispatch-plan-from-input').fill('docs/reconnect.md')
      await by('dispatch-max-cost').fill('10001')
      await page.locator('#dispatch-max-cost-error').waitFor()
      const timing=await page.evaluate(async delay=>{
        const submit=document.querySelector('[data-testid=dispatch-submit]')
        const cost=document.querySelector('#dispatch-max-cost')
        const start=performance.now()
        submit.click()
        await new Promise(done=>setTimeout(done,delay))
        const elapsed=performance.now()-start
        const busy=submit.disabled
        cost.value='3.25'
        cost.dispatchEvent(new Event('input',{bubbles:true}))
        return {elapsed,busy}
      },delay)
      await page.waitForTimeout(300)
      results.push({delay,...timing,calls:await page.evaluate(()=>state.calls)})
    }
    assert.deepEqual(errors,[])
    console.log(results)
    writeFileSync(join(__dirname,'timing.json'),JSON.stringify(results,null,2)+'\n')
  }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
