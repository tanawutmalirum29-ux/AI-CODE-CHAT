import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { spawnWorkerTestProcess } from './worker-test-process.mjs';

// Reproduce deploy validation with no auth or database bindings. This is
// intentionally a separate workerd process from the configured DB smoke test.
const port=8792,base='http://127.0.0.1:'+port;
const env={...process.env,CI:'true',WRANGLER_SEND_METRICS:'false',CLOUDFLARE_CF_FETCH_ENABLED:'false',CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV:'false',CLOUDFLARE_INCLUDE_PROCESS_ENV:'false'};
for(const name of ['ADMIN_PASSWORD','SESSION_SECRET','DATABASE_URL','DATA_KEY'])delete env[name];
const worker=spawnWorkerTestProcess('npx',['--yes','wrangler@4.172.1','dev','--local','--ip','127.0.0.1','--inspector-port','0','--port',String(port)],{stdio:['ignore','pipe','pipe'],env});
let logs='';
for(const stream of [worker.child.stdout,worker.child.stderr])stream.on('data',chunk=>{logs=(logs+chunk).slice(-25000);});
async function call(route,options={}){
 return fetch(base+route,{...options,redirect:'manual',signal:AbortSignal.timeout(5000)});
}
try{
 let ready=false;
 for(let i=0;i<90;i++){
  if(worker.error)throw worker.error;
  if(worker.child.exitCode!==null||worker.child.signalCode!==null)break;
  try{const response=await call('/admin');await response.text();if(response.ok){ready=true;break;}}catch{}
  await sleep(1000);
 }
 assert.ok(ready,'Worker must boot and serve assets without runtime secrets');
 const root=await call('/');
 assert.equal(root.status,302);
 assert.equal(new URL(root.headers.get('location'),base).pathname,'/admin');
 for(const [route,file] of [['/admin','admin.html'],['/admin/coding','index.html'],['/admin/studio','home.html'],['/admin/manga','manga.html']]){
  const response=await call(route);
  assert.equal(response.status,200,route);
  assert.equal(await response.text(),await readFile(new URL('../.worker-assets/'+file,import.meta.url),'utf8'));
 }
 for(const [route,options] of [['/api/me',{}],['/api/settings',{}],['/api/auth/admin/login',{method:'POST',headers:{'content-type':'application/json',origin:base},body:JSON.stringify({password:'test'})}]]){
  const response=await call(route,options);
  assert.equal(response.status,503,route);
  const body=await response.json();
  assert.equal(body.configurationRequired,true);
  for(const name of ['DATABASE_URL','SESSION_SECRET','ADMIN_PASSWORD'])assert.ok(body.error.includes(name));
  assert.equal(response.headers.get('cache-control'),'no-store');
  assert.equal(response.headers.get('set-cookie'),null);
 }
 console.log('Unconfigured Worker boot, all original pages, and fail-closed API passed.');
}catch(error){console.error(logs);throw error;}
finally{await worker.stop();}
