const en=require('../../../../apps/web/i18n/locales/en.json'),zh=require('../../../../apps/web/i18n/locales/zh.json')
const labels={}
function pair(e,z){for(const k in e)if(typeof e[k]==='string')labels[e[k]]=z?.[k];else if(e[k])pair(e[k],z?.[k])}
pair(en,zh)
module.exports=async(page,r,i)=>{
 const id=r.id,by=t=>page.getByTestId(t),main=page.locator('main').last()
 const btn=s=>page.getByRole('button',{name:r.lang==='zh'?labels[s]||s:s,exact:true}).first()
 const pause=()=>page.waitForTimeout(240)
 const focus=()=>page.evaluate(()=>{const e=document.activeElement;return [e.tagName,e.id,e.dataset.testid,e.innerText?.slice(0,30)]})
 const actions={9:i?'Stop flow':null,10:'New Project',11:'Ready check',12:['@project-delete','@settings-dispatch-profiles-add',null,'@memory-mode-proposal',null][i],13:'Send invite',14:i?'Add repo':'Add repository',15:'@nax-file',16:i?null:'@agent-create',17:'@fleet-credentials-tab-profiles',18:i?'@provider-key-scope-repo':'@provider-key-add-submit',19:'Enrollment token',20:'@model-access-tab-keys',22:'@fleet-budget-create',23:i?'@fleet-schedule-edit':'@fleet-schedule-create',24:'@fleet-analytics-range-custom',27:'Edit',32:i?null:'Add source',34:'@policy-create',35:i?null:'@notifications-filter-unread',40:'@user-create',41:'@role-create',42:'@security-require-two-factor',43:'@audit-refresh',44:'Retry',46:'Create Label',47:i?'@error-page-home':'@error-page-retry'}
 if(id===33){await by('mcp-all-tools').uncheck();actions[id]='@mcp-tool-add'}
 if(id===13){
    await by('invite-email').fill('operator@example.invalid')
    if(await by('invite-role').locator('option').count()>1)await by('invite-role').selectOption({index:1})
 }
 if(id===27)actions[id]='Edit'
 const action=actions[id]
 if(action){
   const control=action.startsWith('@')?by(action.slice(1)).first():btn(action)
   r.action=action
   if(await control.isVisible()&&await control.isEnabled()){
     if(id===47)r.retryStarted=true
     await control.click();await pause()
     r.clicked=true
     if((id===9||id===44)&&await by('confirm-dialog-confirm').isVisible()){
       await by('confirm-dialog-confirm').click();await pause()
       r.enabledAgain=await control.isEnabled()
     }
   }else r.clicked=false
 }
 if(id===13||id===18&&i){
   const selector=main.locator('[role=combobox]:visible').first()
   if(await selector.isVisible()){
     await selector.click();await pause();r.expanded=await selector.getAttribute('aria-expanded');await page.keyboard.press('Escape')
   }
 }
 if(id===15){
   const editor=main.locator('textarea').first()
   if(await editor.isVisible()){await editor.fill('Updated context');await pause();r.edited=true}
 }
 if(id===15&&r.edited){
   await by('nax-changes-discard-all').click();await pause()
   r.discarded=await by('nax-changes-discard-all').count()===0
 }
 if(id===16&&!i){
   await by('create-agent-submit').click();await pause()
   r.invalid=await page.locator('[aria-invalid=true]').count()
 }
 if(id===19){
   const submit=page.locator('[role=dialog] button[type=submit]').first()
   if(await submit.isVisible()){await submit.click();await pause();r.token=await by('enrollment-token').isVisible()}
 }
 if(id===9&&i&&r.enabledAgain){await btn('Stop flow').click();await pause();r.duplicateConfirmation=await by('confirm-dialog-confirm').isVisible();await page.keyboard.press('Escape');await pause()}
 if(id===21){
   r.drill=await main.locator('a').evaluateAll(es=>es.map(e=>[e.innerText,e.getAttribute('href')]))
 }
 if([14,22,23,32,34,40,41].includes(id)){
   const submit=page.locator('[role=dialog] button[type=submit]:visible').last()
   if(await submit.isVisible()&&await submit.isEnabled()&&!(id===23&&i)){
     await submit.click();await pause();r.invalid=await page.locator('[aria-invalid=true]').count()
   }
 }
 if(id===24){
   const dates=main.locator('input[type=date]')
   if(await dates.count()===2){
     await dates.first().fill('2026-12-15');await page.waitForTimeout(380);await dates.last().fill('2026-12-10')
     await dates.last().press('Tab');await pause()
   }
 }
 if(id===44)r.retryEnabled=await btn('Retry').isEnabled()
 if(id===47&&!i)await page.waitForTimeout(700)
 if([25,28,29,30].includes(id)){
   const input=main.locator('input:visible:not([type=checkbox])').first()
   if(await input.isVisible()){
     await input.fill('restoreSession');await input.press('Enter');await page.waitForTimeout(540)
     r.search=await input.inputValue()
     r.firstSearch=(await main.innerText()).replace(/\s+/g,' ').slice(-240)
     if(id===28){
       await input.fill('slow');await input.press('Enter');await page.waitForTimeout(90)
       await input.fill('fast');await input.press('Enter');await page.waitForTimeout(300)
       r.intermediate=(await main.innerText()).slice(-110)
       await page.waitForTimeout(700)
     }
     if(id===30){await input.fill('offline');await input.press('Enter');await pause()}
     if(id===25){
       const filters=main.locator('[role=group] button')
       if(await filters.count()){await filters.last().click();await pause();r.filteredUrl=page.url().split('audit.invalid')[1]}
     }
   }
 }
 if(id===26){
   const toggle=page.locator('#sidebar-toggle')
   if(await toggle.isVisible()){await toggle.click();await pause();r.drawerFocus=await focus();await page.keyboard.press('Escape');await pause();r.drawerReturn=await focus()}
   await page.keyboard.press('Meta+k');await pause()
 }
 if([31,43,45].includes(id)){
   const dates=main.locator('input[type=date]')
   if(await dates.count()===2){
     await dates.first().fill('2026-12-15');await page.waitForTimeout(380);await dates.last().fill('2026-12-10')
     await dates.last().press('Tab');await page.waitForTimeout(500)
     r.dates=await dates.evaluateAll(es=>es.map(e=>[e.value,e.validity.valid,e.getAttribute('aria-invalid')]))
   }
 }
 if(id===35&&i){
   const check=main.locator('button[role=switch]:enabled,input[type=checkbox]:enabled').first()
   if(await check.isVisible()){r.original=await check.isChecked();await check.click();await pause();r.toggled=await check.isChecked()}
 }
 if([36,37,38].includes(id)){
   const submit=page.locator('button[type=submit]:visible').first()
   if(await submit.isVisible()&&await submit.isEnabled()){
     await submit.click();await pause()
     r.invalid=await page.locator('[aria-invalid=true]').count()
   }
 }
 if(id===39){
   const tabs=main.getByRole('tab')
   r.sections=[]
   for(const j of [1,2,3]){
     await tabs.nth(j).click();await pause()
     r.sections.push([page.url().split('audit.invalid')[1],(await main.innerText()).replace(/\s+/g,' ').slice(0,135)])
   }
 }
 if(id===27||id===46){
   const text=id===27?main.locator('tbody input:visible').first():main.locator('input:visible').first()
   if(await text.isVisible()){await text.fill('Urgent');await text.press('Escape');await pause();r.escapeText=await text.inputValue().catch(()=>null)}
 }
 if(id===24){await by('fleet-analytics-range-apply').click();await pause()}
 if(id===42)r.switch=await by('security-require-two-factor').getAttribute('aria-checked')
 if(id===27){
   r.editorAxe=await main.evaluate(async el=>(await axe.run(el)).violations.map(v=>[v.id,v.nodes[0].target]))
 }
 if(id===33){
   const field=by('mcp-tool-name').first()
   if(await field.isVisible()){
     await field.fill('read_docs');await by('mcp-all-tools').check();await by('mcp-all-tools').uncheck()
     r.toolsRestored=await field.inputValue().catch(()=>null)
   }
 }
 if(id===11)r.sameStep=await by('project-wizard-steps').locator('[aria-current=step]').innerText()
 if(id===15)r.changeCount=await by('config-save').innerText()
 if(id===17)r.panelText=await page.getByRole('tabpanel').innerText()
 r.feedback=await page.locator('[data-sonner-toast],[role=alert]:visible').allTextContents()
 r.focus=await focus()
 const dialog=page.locator('[role=dialog]:visible,[role=alertdialog]:visible').last()
 const scope=await dialog.count()?dialog:await main.count()?main:page.locator('body')
 r.after=(await scope.innerText()).replace(/\s+/g,' ').slice(0,900)
 r.afterPath=page.url().split('audit.invalid')[1]
 r.fields=await scope.locator('input:visible,textarea:visible,select:visible').evaluateAll(es=>es.slice(0,14).map(e=>[e.id||e.name||e.dataset.testid||e.placeholder,e.type,e.labels?.length||e.getAttribute('aria-label')||e.getAttribute('aria-labelledby')||false]))
 r.bounds=await scope.evaluate(el=>{const b=el.getBoundingClientRect();return [Math.round(b.left),Math.round(b.right),Math.round(b.top),Math.round(b.bottom),document.documentElement.scrollWidth-innerWidth]})
 if(await dialog.count()){
   r.dialog=true
   r.dialogAxe=await dialog.evaluate(async el=>(await axe.run(el,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa']}})).violations.map(v=>[v.id,v.nodes.length,v.nodes[0].target]))
 }
}
