// Real authenticated HTTP fixture and Chromium, with no provider traffic.
// Run with Playwright installed as a test-only dependency.
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {chromium}=require(require.resolve('playwright',{paths:[process.cwd(),process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES].filter(Boolean)}));
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
const dir=await mkdtemp(path.join(tmpdir(),'aicc-ui-')),pw='fixture-ui-password';
const child=spawn(process.execPath,['--input-type=module','-e',"import {app} from './server.js';app.listen(0,'127.0.0.1',function(){process.send({port:this.address().port})})"],{env:{...process.env,NODE_ENV:'test',STORAGE_DRIVER:'file',DATA_DIR:dir,LOCAL_WORKSPACE_DIR:path.join(dir,'ws'),SESSION_SECRET:'fake-session-'.repeat(4),ADMIN_PASSWORD:pw,APP_PASSWORD:'',LOCAL_RUN_ENABLED:'0',DATABASE_URL:''},stdio:['ignore','ignore','inherit','ipc']});
let browser;
try {
 const [{port}]=await Promise.race([once(child,'message'),once(child,'exit').then(()=>{throw Error('fixture did not start')})]),base='http://127.0.0.1:'+port;
 browser=await chromium.launch({...(process.env.AICC_CHROMIUM_PATH?{executablePath:process.env.AICC_CHROMIUM_PATH}:{}),args:JSON.parse(process.env.AICC_CHROMIUM_ARGS||'[]'),headless:true});
 const errors=[];
 for(const [width,height] of [[360,800],[375,812],[820,1100],[1280,900]]){
   const ctx=await browser.newContext({viewport:{width,height}});
   const login=await ctx.request.post(base+'/api/auth/admin/login',{data:{password:pw}});assert.equal(login.status(),200);
   const page=await ctx.newPage();page.on('pageerror',error=>errors.push(error.message));
   await page.goto(base+'/admin/coding#add-key');
   await page.locator('#qProvider').waitFor({state:'visible',timeout:15000});
   const opts=await page.locator('#qProvider option').count();assert.equal(opts,13);
   await page.locator('#qKey').fill('ambiguous-fixture-key');
   await page.locator('#qSubmit').click();
   await page.locator('#qOut').filter({hasText:/เลือกผู้ให้บริการ/}).waitFor({timeout:10000});
   let observed;
   await page.route('**/api/quick-key',route=>{observed=route.request().postDataJSON();return route.fulfill({status:400,contentType:'application/json',body:JSON.stringify({error:'mock fixture only'})});});
   await page.locator('#qProvider').selectOption('OPENAI_API_KEY');
   await page.locator('#qSubmit').click();await page.locator('#qOut').filter({hasText:'mock fixture only'}).waitFor();
   assert.equal(observed.provider,'OPENAI_API_KEY');
   const dims=await page.evaluate(()=>({w:document.documentElement.scrollWidth,c:document.documentElement.clientWidth,s:document.querySelector('#qProvider').getBoundingClientRect().toJSON()}));
   assert.ok(dims.w<=dims.c+1,JSON.stringify(dims));assert.ok(dims.s.width>0&&dims.s.left>=0&&dims.s.right<=width+1);
   console.log('Responsive Quick Key '+width+'x'+height+' pass');await ctx.close();
 }
 const ctx=await browser.newContext({viewport:{width:1280,height:900},acceptDownloads:true});
 assert.equal((await ctx.request.post(base+'/api/auth/admin/login',{data:{password:pw}})).status(),200);
 const id='browser-two-tabs',seed={title:'initial title',updated:Date.now(),history:[{role:'user',text:'fixture prompt'}],view:[{r:'u',text:'fixture prompt'}],runs:[],expectedRevision:0};
 assert.equal((await ctx.request.put(base+'/api/chats/'+id,{data:seed})).status(),200);
 const pages=await Promise.all([ctx.newPage(),ctx.newPage()]);
 for(const page of pages){
   page.on('pageerror',error=>errors.push(error.message));await page.goto(base+'/admin/coding');await page.locator('[data-chat="'+id+'"]').waitFor({timeout:15000});
   await page.locator('[data-chat="'+id+'"]').click();await page.locator('#ttl').filter({hasText:'initial title'}).waitFor();
   await page.locator('.history-tools > summary').click();await page.locator('#cRen').click();
 }
 await pages[0].locator('#cRenIn').fill('newer title');await pages[0].locator('#cRenOk').click();
 await pages[0].waitForFunction(async()=>{const r=await fetch('/api/chats/browser-two-tabs');return (await r.json()).title==='newer title'});
 await pages[1].locator('#cRenIn').fill('older draft');await pages[1].locator('#cRenOk').click();
 await pages[1].locator('#cStat').filter({hasText:/เก็บฉบับร่าง/}).waitFor({timeout:10000});
 const result=await ctx.request.get(base+'/api/chats/'+id);assert.equal((await result.json()).title,'newer title');
 const downloadPromise=pages[1].waitForEvent('download');await pages[1].locator('#cDrafts').click();
 const download=await downloadPromise;assert.equal(download.suggestedFilename(),'aicc-chat-drafts.json');
 const stream=await download.createReadStream();const chunks=[];for await(const chunk of stream)chunks.push(chunk);
 const drafts=JSON.parse(Buffer.concat(chunks).toString());assert.ok(drafts.some(d=>d.snapshot.title==='older draft'&&d.snapshot.history[0].text==='fixture prompt'));
 assert.deepEqual(errors,[]);console.log('Actual two-tab UI conflict, server preservation, IndexedDB download: pass');
 // Test offline queue against a mocked server on the same browser origin.
 const page=pages[1];const queueResult=await page.evaluate(async()=>{
   const oldFetch=window.fetch;let attempts=0,starts=0;
   // The existing authenticated origin is reused only for the mock, no external requests.
   window.fetch=async(url,opts)=>{
     if(String(url)==='/api/me')return Response.json({selfHosted:'fixture-queue'});
     if(String(url).includes('/agent-jobs/')){if(String(url).endsWith('/start'))starts++;return Response.json({error:'not found'},{status:404});}
     if(String(url).includes('/api/chats/')){attempts++;return Response.json({error:'revision conflict'},{status:409});}
     return oldFetch(url,opts);
   };
   const {phoneQueue}=await import('/phone-queue.mjs');
   try{
     const q=await phoneQueue('fixture-queue',()=>{});
     await q.submit('offline-fixture',{id:'browser-two-tabs',expectedRevision:1,history:[{role:'user',text:'offline draft'}]},{chatId:'browser-two-tabs',provider:{id:'fixture'}}).catch(()=>{});
     const reopened=await phoneQueue('fixture-queue',()=>{});
     const saved=await reopened.drafts();
     return {attempts,starts,waiting:reopened.waiting('offline-fixture'),saved};
   }finally{window.fetch=oldFetch;}
 });
 assert.equal(queueResult.attempts,1);assert.equal(queueResult.starts,0);assert.equal(queueResult.waiting,false);assert.equal(queueResult.saved[0].snapshot.history[0].text,'offline draft');
 console.log('Offline conflict encrypted queue retained: pass');
 const migrations=await page.evaluate(async()=>{
   const {openLegacyDatabase,migrateLegacyChats}=await import('/legacy-chat-migration.mjs');
   const db=await openLegacyDatabase(),a='legacy-a',b='legacy-b',c='legacy-c';
   const write=async(id,text)=>new Promise((resolve,reject)=>{
     const tx=db.transaction('chats','readwrite');tx.objectStore('chats').put({id,title:text,updated:42,history:[{role:'user',text}],view:[{r:'u',text}],runs:[]});tx.oncomplete=resolve;tx.onabort=reject;
   });
   await write(a,'ข้อความทดสอบ ก');await write(b,'ข้อความทดสอบ ข');
   const calls=[];
   let lost=true;
   const api=async(path,opts={})=>{
     calls.push([path,opts.method||'GET']);
     const r=await fetch('/api/'+path,{...opts,headers:{'content-type':'application/json'}});
     const data=await r.json();if(!r.ok)throw Error(data.error);
     if(lost&&path.endsWith(a)&&opts.method==='PUT'){lost=false;throw Error('fixture lost acknowledgement');}
     return data;
   };
   const first=await migrateLegacyChats({api});
   const retry=await migrateLegacyChats({api});
   const bPuts=calls.filter(x=>x[0].endsWith(b)&&x[1]==='PUT').length;
   // A previously marked migration is not automatically resurrected if the old source remains.
   await api('chats/'+a,{method:'DELETE',body:JSON.stringify({expectedRevision:1})});
   const afterDelete=await migrateLegacyChats({api});
   const deleted=(await fetch('/api/chats/'+a)).status;
   await write(c,'ต้องยืนยันก่อนนำเข้า');
   const checkOnly=await migrateLegacyChats({api,verifyOnly:true});
   const missing=(await fetch('/api/chats/'+c)).status;
   const manual=await migrateLegacyChats({api});
   const final=await api('chats/'+c);
   const read=await new Promise((resolve,reject)=>{const tx=db.transaction('chats');const req=tx.objectStore('chats').getAll();tx.oncomplete=()=>resolve(req.result);tx.onabort=reject;});
   db.close();
   return {first,retry,bPuts,afterDelete,deleted,checkOnly,missing,manual,final,readCount:read.length};
 });
 assert.equal(migrations.first.verified,1);assert.equal(migrations.first.failed,1);assert.equal(migrations.first.complete,false);
 assert.equal(migrations.retry.complete,true);assert.equal(migrations.bPuts,1);assert.equal(migrations.afterDelete.complete,true);assert.equal(migrations.deleted,404);
 assert.equal(migrations.checkOnly.complete,false);assert.equal(migrations.missing,404);assert.equal(migrations.manual.complete,true);
 assert.equal(migrations.final.history[0].text,'ต้องยืนยันก่อนนำเข้า');assert.equal(migrations.readCount,3);
 console.log('Legacy IndexedDB: lost ack, per-record resume, deletion guard, verify-only and explicit import pass');
 await ctx.close();
} finally {await browser?.close();if(child.exitCode===null){const exited=once(child,'exit');child.kill('SIGTERM');await exited;}await rm(dir,{recursive:true,force:true});}
