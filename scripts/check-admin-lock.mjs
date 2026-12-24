// Real browser layout smoke test. Uses an isolated local server and fixture credentials.
// Install the optional Playwright test dependency in CI; it is not a production dependency.
import assert from 'node:assert/strict';
import { checkAdminDesign } from './check-admin-design.mjs';
import { checkChatCopy } from './check-chat-copy.mjs';
import { checkVaultContext } from './check-vault-context.mjs';
import { checkDeviceUploads } from './check-device-uploads.mjs';
import { checkStudioConcurrency } from './check-studio-concurrency.mjs';
import { checkResponsiveDeletes } from './check-responsive-deletes.mjs';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
let playwright;
try { playwright = require('playwright'); }
catch { playwright = require(path.join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES || '', 'playwright')); }
const root = fileURLToPath(new URL('..', import.meta.url));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-lock-'));
const password = crypto.randomBytes(24).toString('hex');
const child = spawn(process.execPath, ['--input-type=module', '-e', "import {app} from './server.js'; app.listen(0,'127.0.0.1',function(){process.send({port:this.address().port});});"], {
  cwd: root,
  env: { ...process.env, NODE_ENV: 'test', STORAGE_DRIVER: 'file', DATA_DIR: data, DATA_KEY: '',
    SESSION_SECRET: crypto.randomBytes(32).toString('hex'), ADMIN_USERNAME: 'ui-test', ADMIN_PASSWORD: password,
    APP_PASSWORD: '', ADMIN_TOTP_SECRET: '', RUNPOD_IMAGE_BASE_URL: '', RUNPOD_IMAGE_API_KEY: '' },
  stdio: ['ignore', 'ignore', 'ignore', 'ipc']
});
let browser;
try {
  const [ready] = await Promise.race([
    once(child, 'message'),
    once(child, 'exit').then(() => { throw new Error('Local test server failed to start'); }),
    new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('Local startup timeout')), 10_000); timer.unref(); })
  ]);
  const base = 'http://127.0.0.1:' + ready.port;
  browser = await playwright.chromium.launch({ headless: true,
    ...(process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {}) });
  const context = await browser.newContext({hasTouch:true, viewport:{width:768,height:1024}});
  const login = await context.request.post(base + '/api/auth/admin/login', { data: { username: 'ui-test', password } });
  assert.equal(login.status(), 200);
  context.setDefaultTimeout(10000);
  const settings=await context.request.put(base+'/api/settings',{headers:{origin:base},data:{
    providers:[{id:'fixture',name:'Test',type:'openai',baseUrl:'https://api.example.test/v1',model:'gpt-4o',models:['gpt-4o']}],cur:0,amode:'off'
  }});
  assert.equal(settings.status(),200);
  await checkChatCopy(browser,base,await context.storageState());
  // A restored job must attach to the old id instead of becoming a
  // legacy interrupted run. Exercise real chat persistence and browser controls.
  const jobId='browser-job', chatId='browser-chat';
  const record={title:'Job UI',history:[{role:'user',text:'test'}],view:[{r:'a',runId:jobId,text:''}],
    runs:[{id:jobId,status:'background',background:true,events:[]}]};
  assert.equal((await context.request.put(base+'/api/chats/'+chatId,{headers:{origin:base},data:record})).status(),200);
  const job={id:jobId,model:'mock',status:'running',stage:'กำลังอ่านไฟล์',recent:[],output:'',
    requests:{attempted:2,completed:2,failed:0,unknown:0},usage:{in:12,out:3},github:5,subrequests:7,alarms:3,
    hits:0,slice:2,peak:3,tools:4,retries:0,callCap:300};
  for(const pass of [1,2]){
    const tab=await context.newPage();
    await tab.addInitScript(id=>localStorage.setItem('lastChat',JSON.stringify(id)), chatId);
    await tab.route('**/api/agent-jobs/'+jobId+'/*',route=>{
      const command=route.request().url().split('/').at(-1);
      if(command==='pause')job.status='paused';
      if(command==='resume')job.status='running';
      if(command==='cancel')Object.assign(job,{status:'cancelled',stage:'ยกเลิกงานแล้ว',finished:Date.now()});
      return route.fulfill({json:job});
    });
    await tab.goto(base+'/admin/coding');
    await tab.getByText(/Subrequest ที่นับได้ 7/).first().waitFor();
    if(pass===1){
      await tab.locator('.job-watch').getByText('พักงาน',{exact:true}).click();
      await tab.getByText('พักงานแล้ว',{exact:true}).waitFor();
    }else{
      await tab.locator('.job-watch').getByText('ทำงานต่อ',{exact:true}).click();
      await tab.getByText(/ทำงานเบื้องหลังอยู่/).waitFor();
      await tab.locator('.job-watch').getByText('ยกเลิกงาน',{exact:true}).click();
      await tab.getByText(/ยกเลิกงานแล้ว/).first().waitFor();
      await tab.evaluate(()=>localStorage.removeItem('lastChat'));
    }
    await tab.close();
  }
  await context.request.delete(base+'/api/chats/'+chatId,{headers:{origin:base}});
  const pages = [];
  const errors = [];
  for (const path of ['/admin', '/admin/studio', '/admin/manga', '/admin/coding']) {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.stack || error.message));
    await page.goto(base + path);
    await page.locator('#adminQuickLock').waitFor();pages.push(page);
  }
  for (const page of pages) {
    for (const [width,height] of [[390,844],[820,1100],[1440,900],[844,390]]) {
      await page.setViewportSize({width,height});
      const result=await page.evaluate(()=>{
        window.scrollTo(10000,10000);
        document.scrollingElement.scrollTop=10000;
        document.scrollingElement.scrollLeft=10000;
        return {x:scrollX,y:scrollY,w:document.scrollingElement.scrollWidth,h:document.scrollingElement.scrollHeight,
          vw:innerWidth,vh:innerHeight};
      });
      assert.equal(result.x,0,page.url()+' horizontal document scroll');
      assert.equal(result.y,0,page.url()+' vertical document scroll');
      assert.ok(result.w<=result.vw+1 && result.h<=result.vh+1, JSON.stringify(result));
    }
    await page.setViewportSize({width:768,height:1024});
  }
  const [admin, studio, manga, coding] = pages;
  await coding.bringToFront();
  const button = coding.locator('#adminQuickLock');
  const moon = coding.locator('#extraDimToggle'), slider = coding.locator('#extraDimLevel');
  await coding.setViewportSize({width:360,height:780});
  assert.equal(await moon.getAttribute('aria-pressed'),'false');
  await moon.tap();
  assert.equal(await slider.inputValue(),'25');
  await slider.press('Home');
  assert.equal(await slider.inputValue(),'5');
  for (const page of pages) {
    await page.waitForFunction(()=>document.documentElement.hasAttribute('data-extra-dim') &&
      getComputedStyle(document.body,'::after').backgroundColor === 'rgba(0, 0, 0, 0.95)');
  }
  await coding.locator('#extraDimDone').tap();
  await coding.setViewportSize({width:768,height:1024});
  await coding.waitForFunction(()=>document.querySelector("#adminQuickLock").getBoundingClientRect().x>360);
  const start = await button.boundingBox();
  await coding.mouse.move(start.x+24, start.y+24);
  await coding.mouse.down();
  await coding.mouse.move(140,130,{steps:8});
  await coding.mouse.up();
  await coding.reload();
  assert.ok(Math.abs((await button.boundingBox()).x - 116) < 2);
  assert.equal(await moon.getAttribute('aria-pressed'),'true');
  assert.equal(await slider.inputValue(),'5');
  await moon.tap();
  await coding.locator('#extraDimOff').tap();
  assert.equal(await coding.locator('[data-extra-dim]').count(),0);
  assert.equal(await coding.locator('meta[name="theme-color"]').getAttribute('content'),'#141514');
  await coding.setViewportSize({width:1024,height:768});
  // Exercise the real picker with two local catalog pages and an interrupted request.
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
  await checkAdminDesign(browser,base,await context.storageState());
  await checkVaultContext(browser,base,await context.storageState(),png);
  await checkDeviceUploads(browser,base,await context.storageState(),png);
  await checkStudioConcurrency(browser,base,await context.storageState(),png);
  await checkResponsiveDeletes(browser,base,await context.storageState(),png);
  const items=Array.from({length:60},(_,i)=>({id:crypto.randomUUID(),mime:'image/png',sizeBytes:png.length,
    name:'fixture-'+i+'.png',createdAt:Date.now()-i*1000}));
  let requests=0, originals=0;
  await coding.route('**/api/studio/vault/**',route=>{
    const url=new URL(route.request().url());
    if (url.pathname.endsWith('/storage')) return route.fulfill({json:{remainingBytes:5000,limitBytes:10000}});
    if (url.pathname.endsWith('/items')) {
      if (!requests++) return route.abort('internetdisconnected');
      const next=url.searchParams.get('cursor')==='second';
      return route.fulfill({json:{items:next?items.slice(50):items.slice(0,50),cursor:next?null:'second'}});
    }
    if (url.pathname.endsWith('/file')) originals++;
    return route.fulfill({body:png,contentType:'image/png'});
  });
  const openVault=async()=>{
    await coding.locator('#attach').click();
    await coding.getByText('จาก Image Vault',{exact:true}).click();
  };
  await openVault();
  await coding.locator('.iv-msg button').click();
  await coding.locator('.iv-tile').first().waitFor();
  await coding.locator('.iv-scroll').evaluate(el=>{el.scrollTop=680;});
  await coding.waitForTimeout(100);
  await coding.locator('.iv-head button').click();
  await coding.locator('dialog.iv-browser').waitFor({state:'detached'});
  await openVault();
  await coding.waitForFunction(()=>document.querySelector('.iv-scroll')?.scrollTop>500);
  await coding.locator('.iv-controls input').fill('fixture-59');
  await coding.getByText('fixture-59.png',{exact:true}).waitFor();
  assert.equal(originals,0);
  await coding.locator('.iv-star').click();
  await coding.locator('.iv-pick').click();
  await coding.locator('.iv-foot .iv-main').click();
  await coding.locator('#chips b').first().waitFor();
  await coding.locator('#chips .chip-remove').click();
  assert.equal(await coding.locator('#chips b').count(),0);
  // A slow album scan must not block the first selection or flood the API
  // with thumbnails. The only automatic POST retry is a rolled-back import.
  const albums=Array.from({length:101},(_,n)=>({id:crypto.randomUUID(),name:'album-'+n}));
  const many=Array.from({length:1000},(_,n)=>({...items[0],id:crypto.randomUUID(),name:'photo-'+n+'.png'}));
  const imported=crypto.randomUUID();
  let active=0,peak=0,attempts=0,pagesRead=0;
  let releasePage;
  const slowPage=new Promise(resolve=>{releasePage=resolve;});
  const albumRoute=async route=>{
    const url=new URL(route.request().url()),cursor=url.searchParams.get('cursor');
    if(url.pathname.endsWith('/albums'))return route.fulfill({json:cursor?
      {items:albums.slice(100)}:{items:albums.slice(0,100),cursor:'next'}});
    if(url.pathname.endsWith('/items') && url.searchParams.has('album')){
      if(url.searchParams.get('album')===albums.at(-1).id)return route.fulfill({json:{items:[items[2]]}});
      const start=Number(cursor||0);
      if(start===20)await slowPage;
      pagesRead++;
      return route.fulfill({json:{items:many.slice(start,start+20),cursor:start<980?String(start+20):null}});
    }
    if(url.pathname.endsWith('/thumbnail')){
      active++; peak=Math.max(active,peak);
      await new Promise(resolve=>setTimeout(resolve,100));
      active--;
      return route.fulfill({body:png,contentType:'image/png'});
    }
    if(url.pathname.endsWith('/import')){
      assert.equal(route.request().postDataJSON().slot,'reference');
      if(!attempts++)return route.fulfill({status:409,headers:{'Retry-After':'1'},json:{code:'STUDIO_MEDIA_BUSY',error:'busy'}});
      return route.fulfill({json:{id:imported,mime:'image/png',size:png.length}});
    }
    return route.fallback();
  };
  await coding.route('**/api/studio/vault/**',albumRoute);
  await coding.route('**/api/models',r=>r.fulfill({json:{models:['gpt-4o']}}));
  await coding.route('**/api/studio/media/'+imported,r=>r.fulfill({body:png,contentType:'image/png'}));
  await coding.locator('#stOpen').click();
  if(await coding.locator('#stOptionsPanel').isHidden())await coding.locator('#stOptionsToggle').click();
  await coding.locator('#stVaultOpen').click();
  await coding.locator('[data-tab=albums]').click();
  await coding.getByText('photo-0.png',{exact:true}).waitFor();
  assert.equal(pagesRead,1);
  assert.equal(await coding.locator('.iv-album option').count(),102);
  await coding.waitForTimeout(250);
  releasePage();
  await coding.waitForFunction(()=>document.querySelector('.iv-msg')?.textContent.includes('1000'));
  assert.equal(pagesRead,50);
  assert.ok(peak>0 && peak<=4,'max simultaneous thumbnails: '+peak);
  await coding.locator('.iv-album select').selectOption(albums.at(-1).id);
  await coding.getByText(items[2].name,{exact:true}).waitFor();
  await coding.locator('.iv-pick').click();
  await coding.locator('.iv-foot .iv-main').click();
  await coding.getByText(/รอ Studio บันทึกข้อมูล/).waitFor();
  await coding.locator('#stRefs [data-id="'+imported+'"]').waitFor();
  assert.equal(attempts,2);
  assert.equal(originals,0);
  await coding.locator('#stClose').click();
  await coding.unroute('**/api/studio/vault/**',albumRoute);
  console.log('Studio passed: 101 albums, 1000 metadata rows, delayed page, bounded thumbnails, busy retry.');
  await openVault();
  await coding.locator('[data-tab=favorites]').click();
  await coding.getByText('fixture-59.png',{exact:true}).waitFor();
  await coding.locator('.iv-see').click();
  await coding.locator('dialog.iv-preview[open] #adminQuickLock').waitFor();
  await coding.waitForFunction(()=>document.querySelector('.iv-preview img')?.naturalWidth===1);
  assert.equal(originals,1);
  console.log('Picker passed: retry, scroll position, multi-page search, favorites, chat, preview and lazy loading.');
  await coding.locator('dialog[open] #adminQuickLock').waitFor();
  await coding.route('**/api/auth/logout', route => route.abort());
  // No network at all, even for the login page. The old document must be
  // discarded synchronously, including the open preview and hidden dialogs.
  await context.setOffline(true);
  await coding.locator('.iv-preview #extraDimToggle').tap();
  assert.equal(await slider.inputValue(),'5');
  await slider.press('ArrowRight');
  await slider.press('Escape');
  assert.equal(await coding.locator('#extraDimPanel').isVisible(),false);
  assert.equal(await coding.locator('.iv-preview[open]').count(),1);
  assert.equal(await coding.locator('.iv-preview').evaluate(el=>getComputedStyle(el,'::after').backgroundColor),'rgba(0, 0, 0, 0.9)');
  // Verify actual light output in the top layer, not only the stylesheet.
  await coding.locator('.iv-preview img').evaluate(el=>{el.style.background='white';el.style.objectFit='none';});
  const pixel=await coding.screenshot({clip:{x:490,y:360,width:1,height:1}});
  const rgb=await coding.evaluate(async bytes=>{
    const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d');
    ctx.drawImage(await createImageBitmap(new Blob([new Uint8Array(bytes)],{type:'image/png'})),0,0);
    return [...ctx.getImageData(0,0,1,1).data.slice(0,3)];
  },Array.from(pixel));
  assert.ok(rgb.every(c=>c>=24&&c<=27),'Preview should be at 10%: '+rgb);
  await moon.tap();
  await button.tap();
  for (const page of [coding, admin, studio, manga]) {
    await page.locator('#adminLocalLock').waitFor();
    assert.equal(new URL(page.url()).pathname,'/admin');
    assert.equal(await page.locator('dialog,#dashboard,#studio,#adminQuickLock,#extraDimPanel,#log,video,img,textarea').count(),0);
    assert.match(await page.locator('#adminLocalLock').innerText(),/ล็อกเครื่องนี้แล้ว/);
  }
  await coding.waitForTimeout(1500);
  assert.equal(await coding.locator('#adminLocalLock').isVisible(),true);
  await context.setOffline(false);
  for (const page of [coding, admin, studio, manga]) {
    await page.waitForURL('**/admin?locked=1');
    await page.locator('#loginForm').waitFor();
    assert.equal(await page.locator('#adminQuickLock').count(), 0);
  }
  assert.equal((await context.request.get(base + '/api/settings')).status(), 401);
  await coding.goto(base + '/admin/coding');
  await coding.locator('#passwordGate.on').waitFor();
  await coding.goBack();
  await moon.tap();
  await coding.locator('#extraDimOff').tap();
  assert.equal(await moon.isVisible(),false);
  let releaseConfig;
  const configDelayed = new Promise(resolve=>{ releaseConfig=resolve; });
  await coding.route('**/api/admin/studio-config', async route=>{await configDelayed;await route.abort().catch(()=>{});},{times:1});
  await coding.locator('#password').fill(password);
  await coding.locator('#loginSubmit').click();
  await coding.locator('#adminQuickLock').waitFor();
  // Simulate a very slow connection while the browser still reports online.
  let release;
  const delayed=new Promise(resolve=>{release=resolve;});
  await coding.route('**/api/me',async route=>{await delayed; await route.continue();},{times:1});
  await coding.locator('#adminQuickLock').press('Enter');
  await coding.locator('#adminLocalLock').waitFor();
  assert.equal(await coding.locator('#dashboard').count(),0);
  releaseConfig();
  release();
  await coding.waitForURL('**/admin?locked=1');
  await coding.locator('#loginForm').waitFor();
  assert.equal((await context.request.get(base + '/api/settings')).status(),401);
  assert.deepEqual(errors,[]);
  console.log('Extra dim passed: mobile, admin tabs, reload, nested preview pixels, offline controls and recovery.');
  console.log('Admin lock passed: drag, reload, rotation, modal, tap, tabs, offline, delayed network, interrupted logout, reconnect, login and keyboard.');
} finally {
  await browser?.close();
  child.kill();
  fs.rmSync(data, {recursive:true,force:true});
}
