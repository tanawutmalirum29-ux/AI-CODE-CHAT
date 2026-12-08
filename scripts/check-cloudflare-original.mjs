import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
const port=8791,base='http://127.0.0.1:'+port,pw='ci-only-long-password',session='s'.repeat(48);
const child=spawn('npx',['--yes','wrangler@4.171.1','dev','--local','--port',String(port),'--var','ADMIN_PASSWORD:'+pw,'--var','SESSION_SECRET:'+session,'--var','DATABASE_URL:postgresql://test:test@127.0.0.1:5432/aicodechat?sslmode=disable','--var','CF_LOCAL_TEST:1'],{stdio:['ignore','pipe','pipe'],env:{...process.env,CI:'true',WRANGLER_SEND_METRICS:'false'}});
let logs='';
for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{logs=(logs+chunk).slice(-25000);});
async function call(path,method='GET',data,cookie=''){
 const r=await fetch(base+path,{method,headers:{origin:base,'content-type':'application/json',cookie},body:data===undefined?undefined:JSON.stringify(data),redirect:'manual',signal:AbortSignal.timeout(25000)});
 return r;
}
try{
 let ready=false;
 for(let i=0;i<90;i++){if(child.exitCode!==null)break;try{const r=await fetch(base+'/api/meta/version',{signal:AbortSignal.timeout(1500)});if(r.ok){await r.text();ready=true;break;}}catch{}await sleep(1000);}
 assert.ok(ready,'Worker startup failed');
 for(const [route,file] of [['/','home.html'],['/admin','admin.html'],['/admin/coding','index.html'],['/admin/studio','home.html'],['/admin/manga','manga.html']]){
  const response=await call(route);assert.equal(response.status,200,route);assert.equal(await response.text(),await readFile(new URL('../public/'+file,import.meta.url),'utf8'),route+' must serve the original file byte-for-byte');
 }
 assert.equal((await call('/api/settings')).status,401);
 const login=await call('/api/auth/admin/login','POST',{password:pw});
 assert.equal(login.status,200,await login.clone().text());
 const cookie=login.headers.getSetCookie().find(x=>x.startsWith('sid=')).split(';')[0];
 const me=await call('/api/me','GET',undefined,cookie);assert.equal((await me.json()).loggedIn,true);
 const settings=await call('/api/settings','GET',undefined,cookie);assert.equal(settings.status,200,await settings.clone().text());assert.ok(Array.isArray((await settings.json()).providers));
 const publicMe=await call('/api/public/me');assert.equal(publicMe.status,200,await publicMe.clone().text());
 const threadList=await call('/api/studio/items','GET',undefined,cookie);assert.equal(threadList.status,200,await threadList.clone().text());
 const first=(await threadList.json()).threads[0].id;
 const next=await call('/api/studio/items','GET',undefined,cookie);assert.equal(next.status,200,await next.clone().text());assert.equal((await next.json()).threads[0].id,first);
 const created=await call('/api/studio/threads','POST',{name:'CI thread'},cookie);assert.equal(created.status,200,await created.clone().text());const thread=(await created.json()).thread;
 const persisted=await call('/api/studio/items','GET',undefined,cookie);assert.ok((await persisted.json()).threads.some(x=>x.id===thread.id));
 const manga=await call('/api/manga/projects','POST',{name:'CI Manga'},cookie);assert.equal(manga.status,201,await manga.clone().text());
 const project=(await manga.json()).project;
 const mangaList=await call('/api/manga/projects','GET',undefined,cookie);assert.equal(mangaList.status,200,await mangaList.clone().text());assert.ok((await mangaList.json()).projects.some(x=>x.id===project.id));
 console.log('Original pages, real Worker HTTP adapter, PostgreSQL login/settings, durable Studio threads and Manga projects passed.');
}catch(error){console.error(logs);throw error;}finally{if(child.exitCode===null){const done=once(child,'exit');child.kill('SIGTERM');await Promise.race([done,sleep(5000)]);}}
