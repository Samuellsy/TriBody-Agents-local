// Read-only checks. The example dispatch only exists inside the browser.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const base = process.env.BASE_URL || 'http://127.0.0.1:8765';
const capture = process.env.ORBIT_CAPTURE_DIR;
(async () => {
 const browser = await chromium.launch({channel:'msedge'});
 try {
  for(const path of ['/','/orbit']) {
   const page = await browser.newPage({viewport:{width:1380,height:960},locale:'zh-CN'});
   const errors=[];
   page.on('pageerror',e=>errors.push(e.message));
   page.setDefaultTimeout(5000);
   if (capture && path === '/') {
     await page.goto(base+path);
     const live = page.locator('#currentTaskPanel');
     await live.locator('.current-task-title, .empty-note').first().waitFor();
     await live.evaluate(el=>el.scrollIntoView({block:'start'}));
     await page.evaluate(()=>scrollBy(0,-70));
     await page.waitForTimeout(500);
     await page.screenshot({path:capture+'/Home-Live.png'});
   }
   let active = false;
   await page.route('**/api/state*',async route=>{
     const s=await (await route.fetch()).json();
     const id='T-EXAMPLE';
     const timeline=['任务已创建','已定位空闲误报原因','已修复拖动时误选星球','正在验证空白区拖动'].map((text,i)=>({at:new Date(Date.now()-(3-i)*60000).toISOString(),text}));
     const t={task_id:id,title:'验证星盘拖动与空闲状态',project:'TriBody',owner:'executor',initiator:'codex',executor:'dsh',stage:active?'execute':'done',status:active?'in_progress':'done',progress:active?75:100,updated_at:new Date().toISOString()};
     if(!active) timeline.push({text:'验收完成',at:t.updated_at});
     s.tasks=[t,{task_id:'T-OLD',title:'上一条已完成任务',project:'TriBody',owner:'executor',initiator:'codex',executor:'dsh',stage:'done',status:'done',progress:100,updated_at:new Date(Date.now()-3600000).toISOString()}];
     s.practical.cost.by_task[id]={timeline,durations:{total_ms:184000},cost:{available:true,tokens:{total:7310}}};
     s.task_scope=s.orbit.task_scope=active?{...t,active:true,origin_zh:'Codex 直派',hub_model:'Astra',active_tasks:[t],
       progress:{...t,phase:'selftest',pct:75,phase_zh:'自测',phase_en:'Testing',label_zh:'自测 75%',timeline,last_3:timeline.slice(-3)}}:{active:false};
     await route.fulfill({json:s});
   });
   const panel=page.locator('#currentTaskPanel'), pop=page.locator('.orbit-task-popover');
   const orbit=page.locator('.orbit-view');
   async function shot(name) {
     await orbit.evaluate(el=>el.scrollIntoView({block:'center'}));
     await page.waitForTimeout(400);
     if(capture) await page.screenshot({path:capture+'/'+(path==='/'?'Home':'Full')+'-'+name+'.png'});
   }
   await page.goto(base+path);
   await panel.getByText('100%').waitFor();
   if(path==='/') {
     const other=page.locator('#recentDockBody [data-recent-task="T-OLD"]');
     await other.waitFor({state:'visible'});
     assert.doesNotMatch(await page.locator('#recentDockBody').innerText(), /验证星盘拖动与空闲状态/, 'recent list must exclude the current task');
     await other.click();
     await page.locator('#recentDockBody .recent-detail').waitFor({state:'visible'});
     assert.match(await page.locator('#recentDockBody').innerText(), /T-OLD/);
     await page.locator('#recentDockBody [data-recent-back]').click();
     await other.waitFor({state:'visible'});
   }
   const [a,b]=await Promise.all([orbit.boundingBox(),panel.boundingBox()]);
   if(path==='/') {
     // Orbit-first cockpit: the stage is the whole viewport and the task dock
     // floats on the right without moving the viewport centre.
     const vp=page.viewportSize();
     assert(Math.abs(a.x)<1 && Math.abs(a.y)<1 && Math.abs(a.width-vp.width)<2 && Math.abs(a.height-vp.height)<2, JSON.stringify(a));
     assert(b.x>vp.width/2 && b.y<100 && b.x+b.width<=vp.width-4, JSON.stringify(b));
     const docked=await page.locator('.orbit-stage canvas').evaluate(el=>{const r=el.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height};});
     assert(Math.abs(docked.w-vp.width)<2 && Math.abs(docked.h-vp.height)<2, JSON.stringify(docked));
     const railBox=await page.locator('#rail').boundingBox();
     assert(railBox.width>=50 && railBox.width<=60, `icon rail should be ~52px: ${railBox.width}`);
     await page.locator('#railToggle').click();
     await page.waitForTimeout(260);
     const railOpenBox=await page.locator('#rail').boundingBox();
     assert(railOpenBox.width>=210 && railOpenBox.width<=240, `expanded rail should be ~220px: ${railOpenBox.width}`);
     const stageAfterRail=await page.locator('.orbit-stage').boundingBox();
     assert(Math.abs(stageAfterRail.width-vp.width)<2 && Math.abs(stageAfterRail.height-vp.height)<2, 'rail expansion must not resize the orbit');
     await page.locator('#railToggle').click();
     await page.waitForTimeout(260);
     const cardBox=await page.locator('#quotaGrid .quota-card').first().boundingBox();
     assert(cardBox.height>=52 && cardBox.height<=60, `top cards should start at ~56px: ${cardBox.height}`);
     await page.locator('#quotaGrid .quota-card').first().locator('[data-model-card-toggle]').click();
     assert(await page.locator('#quotaGrid .quota-card').first().locator('.quota-card-body').isVisible(), 'model card did not expand');
     await page.keyboard.press('Escape');
     assert(await page.locator('#quotaGrid .quota-card').first().locator('.quota-card-body').isHidden(), 'Escape did not close the model card');
     const stageAfterTop=await page.locator('.orbit-stage').boundingBox();
     assert(Math.abs(stageAfterTop.width-vp.width)<2 && Math.abs(stageAfterTop.height-vp.height)<2, 'card overlay must not resize the orbit');
     await page.locator('#dockToggle').click();
     await page.waitForTimeout(260);
     assert(await page.locator('#rightDock').evaluate(el=>el.classList.contains('is-collapsed')), 'dock did not collapse');
     const stageAfterDock=await page.locator('.orbit-stage').boundingBox();
     assert(Math.abs(stageAfterDock.width-vp.width)<2 && Math.abs(stageAfterDock.height-vp.height)<2, 'dock collapse must not resize the orbit');
     await page.locator('#dockToggle').click();
     await page.waitForTimeout(260);
   } else {
     assert(b.x>=a.x+a.width-1 && Math.abs(a.y-b.y)<5, JSON.stringify([a,b]));
   }
   await panel.locator('[data-show-progress]').click();
   assert.match(await pop.innerText(),/验收完成/);
   await pop.locator('.orbit-task-popover-close').click();
   active=true;
   await page.reload();
   await pop.waitFor({state:'visible'});
   await shot('Running');
   assert.match(await pop.innerText(),/75%/);
   assert.equal(await pop.locator('li').count(),3);
   await pop.locator('.orbit-task-popover-close').click();
   await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
   await page.waitForTimeout(250);
   assert(await pop.isHidden());
   active=false;
   await page.evaluate(()=>document.dispatchEvent(new CustomEvent('tribody-task-choice')));
   await panel.getByText('100%').waitFor();
   await page.locator('[data-node="executor"] [data-task-capsule]').click();
   assert.match(await pop.innerText(),/验收完成/);
   await page.setViewportSize({width:390,height:844});
   await page.reload();
   if(path==='/' && await page.locator('#rightDock').evaluate(el=>el.classList.contains('is-collapsed'))) {
     await page.locator('#dockToggle').click();
   }
   await panel.getByText('100%').waitFor();
   if(path==='/') {
     const pb=await panel.boundingBox();
     assert(pb.x>=0 && pb.y>=0 && pb.x+pb.width<=391, JSON.stringify(pb));
   } else {
     assert((await panel.boundingBox()).y >= (await orbit.boundingBox()).y+(await orbit.boundingBox()).height-1);
   }
   assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
   assert.deepEqual(errors,[]);
   await page.close();
   console.log('PASS',path,'side panel, automatic progress, completion, history, mobile stack');
  }
 } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
