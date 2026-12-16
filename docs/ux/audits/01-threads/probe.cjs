// Run from repository root with Node 22+, Bun dependencies, built web CSS and Playwright Chromium.
const { createRequire } = require('node:module')
const { resolve, join } = require('node:path')
const { readFileSync, globSync } = require('node:fs')
const root = resolve('apps/web')
const web = createRequire(join(root,'package.json'))
const { parse, compileScript } = web('vue/compiler-sfc')
const { chromium } = web('@playwright/test')
const esbuild = require(resolve(globSync('node_modules/.bun/esbuild@*/node_modules/esbuild')[0]))
async function main() {
  const bundle = await esbuild.build({
    stdin: { resolveDir:root, contents:`
      import {createApp,h,useAttrs} from 'vue'
      import Composer from './components/fleet/threads/ThreadComposer.vue'
      import Timeline from './components/fleet/threads/ThreadTimeline.vue'
      import Button from './components/ui/button/Button.vue'
      import Textarea from './components/ui/textarea/Textarea.vue'
      import en from './i18n/locales/en.json'
      Object.assign(window,{onBeforeRouteLeave:()=>{},onBeforeRouteUpdate:()=>{},onBeforeUnmount:()=>{},onMounted:()=>{},useAttrs,useI18n:()=>({t:(key,args)=>(key.split('.').reduce((obj,k)=>obj?.[k],en)??key).replace('{id}',args?.id??'')}),
        useConfirm:()=>({confirm:async()=>true}),sent:[]})
      const messages=Array.from({length:70},(_,id)=>({id:String(id),role:'user',turnId:null,createdAt:new Date(id*1000).toISOString()}))
      const app=createApp({render:()=>h('main',{class:'mx-auto max-w-3xl p-4'},[
        h(Timeline,{thread:{id:'demo',lastWrite:null,handoff:{plan:null,run:null}},messages,separateReview:true}),
        h(Composer,{composerState:{canSend:true,reason:null},showStop:false,canUploadImages:false,uploadPath:'',
          mcpCatalog:{docs:{prompts:['review','revise'].map(name=>({name,arguments:[]})),resources:[]}},
          send:async text=>{sent.push(text);return sent.length===1?{ok:false}:{ok:false,pendingApproval:'request-'+sent.length}}})
      ])})
      app.component('Button',Button).component('Textarea',Textarea)
      app.component('FleetThreadsThreadMessage',{props:['message'],render(){return h('p','Message '+this.message.id)}})
      app.mount('#app')
    `},
    bundle:true, write:false, alias:{'~':root}, define:{'process.env.NODE_ENV':'"production"'},
    plugins:[{name:'sfc',setup(build){
      build.onLoad({filter:/\.vue$/},({path})=>{
        if (/Thread(ImageAttach|McpStatus)\.vue$/.test(path)) return {contents:'export default {}'}
        const {descriptor}=parse(readFileSync(path,'utf8'),{filename:path})
        return {contents:compileScript(descriptor,{id:'probe',inlineTemplate:true}).content,loader:'ts'}
      })
    }}]
  })
  const browser=await chromium.launch()
  try {
    const page=await browser.newPage()
    page.on('console',msg=>console.error(msg.text().slice(0,250)))
    page.on('pageerror',e=>console.error(e.message))
    await page.route('**/*',route=>route.abort())
    const css=readFileSync(globSync('apps/web/.output/public/_nuxt/entry*.css')[0],'utf8')
    const results=[]
    for(const width of [320,390,768,1280,1440]) for(const theme of ['light','dark']){
      await page.setViewportSize({width,height:width<500?740:900})
      await page.setContent('<html class="'+theme+'"><style>'+css+'</style><body><div id="app"></div></body></html>')
      await page.addScriptTag({content:bundle.outputFiles[0].text})
      const input=page.locator('textarea')
      await input.fill('abcd',{timeout:2000})
      await input.press('Home')
      await input.press('ArrowRight')
      await input.press('Shift+Enter')
      await input.press('X')
      const edit=await input.inputValue()
      await input.fill('/')
      await input.press('ArrowDown')
      const popup=await input.evaluate(el=>[el.getAttribute('aria-controls'),el.getAttribute('aria-activedescendant')])
      await input.press('Escape')
      await input.fill('Retry this')
      await input.press('Enter')
      await page.waitForFunction(()=>window.sent.length===1,null,{timeout:2000})
      const retained=await input.inputValue()
      await page.getByTestId('thread-send').click()
      await page.getByTestId('thread-composer-pending').waitFor({timeout:2000})
      const resendEnabled=await page.getByTestId('thread-send').isEnabled()
      await input.press('Enter')
      await page.waitForTimeout(80)
      const timeline=page.getByTestId('thread-timeline')
      await timeline.focus()
      await timeline.press('Control+Home')
      await timeline.evaluate(el=>el.scrollTop=0)
      const latest=page.getByTestId('thread-latest')
      await latest.focus({timeout:2000})
      await latest.press('Enter')
      await latest.waitFor({state:'hidden',timeout:2000})
      results.push({width,theme,edit,popup,retained,resendEnabled,...await page.evaluate(()=>({
        focus:document.activeElement.tagName,overflow:document.documentElement.scrollWidth-innerWidth,sent:window.sent
      }))})
      if(width===390) await page.screenshot({path:join(__dirname,theme+'.png')})
    }
    require('node:fs').writeFileSync(join(__dirname,'results.json'),JSON.stringify(results,null,2)+'\n')
    console.log(results.length,results[0])
  } finally { await browser.close() }
}
main().catch(e=>{console.error(e);process.exitCode=1})
