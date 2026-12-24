import {shareWorkerFixture} from './share-worker-fixture.mjs';
import {encode} from 'fast-png';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { spawnWorkerTestProcess } from './worker-test-process.mjs';
import { createWorkerTestProvider } from './worker-test-provider.mjs';
const port=8791,base='http://127.0.0.1:'+port,pw='ci-only-long-password',session='s'.repeat(48);
let worker,fixture,logs='';
const local=await mkdtemp(join(tmpdir(),'studio-vault-test-'));
const config=join(local,'wrangler.jsonc');
const workerConfig=resolve('.agent-ci-'+randomUUID()+'.jsonc');
async function call(path,method='GET',data,cookie='',timeout=25000){
 const r=await fetch(base+path,{method,headers:{origin:base,'content-type':'application/json',cookie},body:data===undefined?undefined:JSON.stringify(data),redirect:'manual',signal:AbortSignal.timeout(timeout)});
 return r;
}
async function jsonCall(path,method,data,cookie,timeout=25000){
 const response=await call(path,method,data,cookie,timeout),text=await response.text();
 assert.equal(response.status,200,path+': '+text);
 return JSON.parse(text);
}
try{
 fixture=await createWorkerTestProvider();
 // Use the real binding-only entrypoint, isolated local R2 and Durable Objects.
 const entry=resolve(dirname(process.env.IMAGE_VAULT_WORKER_FILE || '../image-save/src/index.js'),'worker.js');
 await writeFile(config,JSON.stringify({
   name:'image-save',main:entry,compatibility_date:'2026-11-29',
   vars:{VAULT_SERVICE_TOKEN:'local-fixture-'.repeat(4)},
   r2_buckets:[{binding:'IMAGE_BUCKET',bucket_name:'local-ci-studio'}],
   durable_objects:{bindings:[{name:'VAULT_QUOTA',class_name:'VaultQuota'},{name:'VAULT_AUTH',class_name:'VaultAuth'}]},
   migrations:[{tag:'v1',new_sqlite_classes:['VaultQuota','VaultAuth']}]
 }));
 const original=JSON.parse(await readFile('wrangler.jsonc','utf8'));
 await writeFile(workerConfig, JSON.stringify({...original, main:'scripts/agent-worker-fixture.mjs'}));
 // This isolated local test alone permits its loopback fake provider.
 worker=spawnWorkerTestProcess('npx',['--yes','wrangler@4.172.1','dev','-c',workerConfig,'-c',config,'--local','--ip','127.0.0.1','--inspector-port','0','--port',String(port),'--var','ADMIN_PASSWORD:'+pw,'--var','SESSION_SECRET:'+session,'--var','DATABASE_URL:postgresql://test:test@127.0.0.1:5432/aicodechat?sslmode=disable','--var','GITHUB_TOKEN:mock-github','--var','CF_LOCAL_TEST:1','--var','ALLOW_PRIVATE_URLS:1'],{stdio:['ignore','pipe','pipe'],env:{...process.env,CI:'true',WRANGLER_SEND_METRICS:'false',CLOUDFLARE_CF_FETCH_ENABLED:'false'}});
 const {child}=worker;
 for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{logs=(logs+chunk).slice(-25000);});
 let ready=false;
 for(let i=0;i<90;i++){if(worker.error)throw worker.error;if(child.exitCode!==null||child.signalCode!==null)break;try{const r=await fetch(base+'/api/meta/version',{signal:AbortSignal.timeout(1500)});if(r.ok){await r.text();ready=true;break;}}catch{}await sleep(1000);}
 assert.ok(ready,'Worker startup failed');
 for(const [route,file] of [['/','home.html'],['/admin','admin.html'],['/admin/coding','index.html'],['/admin/studio','home.html'],['/admin/manga','manga.html'],['/admin/game','game.html'],['/admin/developer','developer.html']]){
  const response=await call(route);assert.equal(response.status,200,route);assert.equal(await response.text(),await readFile(new URL('../.worker-assets/'+file,import.meta.url),'utf8'),route+' must serve the versioned file byte-for-byte');
 }
 for(const file of ['studio-upload.mjs','vendor/heic-to.mjs','runpod-share-ui.mjs','share-profiles.mjs']){
   const response=await call('/'+file);
   assert.equal(response.status,200);
   assert.match(response.headers.get('content-type'),/javascript/);
   assert.equal((await response.arrayBuffer()).byteLength,(await readFile(new URL('../.worker-assets/'+file,import.meta.url))).length);
 }
 assert.equal((await call('/api/settings')).status,401);
 assert.equal((await call('/api/studio/storage')).status,401);
 assert.equal((await call('/api/studio/storage/migrate','POST',{})).status,401);
 const login=await call('/api/auth/admin/login','POST',{password:pw});
 assert.equal(login.status,200,await login.clone().text());
 const cookie=login.headers.getSetCookie().find(x=>x.startsWith('sid=')).split(';')[0];
 assert.equal((await call('/api/runpod/share')).status,401);
 {
   const peer=shareWorkerFixture(base);
   const joined=await peer('join',{profile:'qwen4',consent:true});
   const list=await jsonCall('/api/runpod/share','GET',undefined,cookie);
   assert.equal(list.workers[0].id,joined.id);
   const waiting=peer('poll');
   await sleep(120);
   const submit=await call('/api/runpod/share/jobs','POST',{kind:'chat',prompt:'hello',allowExternal:true},cookie);
   assert.equal(submit.status,202,await submit.clone().text());
   const job=await submit.json(), task=await waiting;
   assert.equal(task.id,job.id);
   assert.equal(task.prompt,'hello');
   await peer('result',{id:job.id,output:'hello from a test worker'});
   const result=await call('/api/runpod/share/jobs/'+job.id,'GET',undefined,cookie);
   assert.equal(result.status,200);
   assert.equal(await result.text(),'hello from a test worker');
   await peer('leave');
   assert.deepEqual((await jsonCall('/api/runpod/share','GET',undefined,cookie)).workers,[]);
 }
 assert.equal((await call('/api/developer')).status,401);
 const pair=await jsonCall('/api/developer/pair','POST',{},cookie);
 assert.match(pair.code,/^[A-Za-z0-9_-]{43}$/);
 assert.ok(Array.isArray((await jsonCall('/api/developer','GET',undefined,cookie)).jobs));
 await jsonCall('/api/developer/disconnect','POST',{},cookie);
 const me=await call('/api/me','GET',undefined,cookie);assert.equal((await me.json()).loggedIn,true);
 const settings=await call('/api/settings','GET',undefined,cookie);assert.equal(settings.status,200,await settings.clone().text());assert.ok(Array.isArray((await settings.json()).providers));
 const publicMe=await call('/api/public/me');assert.equal(publicMe.status,200,await publicMe.clone().text());
 const visitor=publicMe.headers.getSetCookie().find(x=>x.startsWith('vid=')).split(';')[0];
 assert.equal((await call('/api/studio/generate','POST',{},visitor)).status,401);
 assert.equal((await call('/api/public/studio/generate','POST',{kind:'image',prompt:'garden'},visitor)).status,403);
 assert.deepEqual((await jsonCall('/api/public/studio/items','GET',undefined,visitor)).items,[]);
 const threadList=await call('/api/studio/items','GET',undefined,cookie);assert.equal(threadList.status,200,await threadList.clone().text());
 const first=(await threadList.json()).threads[0].id;
 const next=await call('/api/studio/items','GET',undefined,cookie);assert.equal(next.status,200,await next.clone().text());assert.equal((await next.json()).threads[0].id,first);
 const created=await call('/api/studio/threads','POST',{name:'CI thread'},cookie);assert.equal(created.status,200,await created.clone().text());const thread=(await created.json()).thread;
 const persisted=await call('/api/studio/items','GET',undefined,cookie);assert.ok((await persisted.json()).threads.some(x=>x.id===thread.id));
 const manga=await call('/api/manga/projects','POST',{name:'CI Manga'},cookie);assert.equal(manga.status,201,await manga.clone().text());
 const project=(await manga.json()).project;
 const mangaList=await call('/api/manga/projects','GET',undefined,cookie);assert.equal(mangaList.status,200,await mangaList.clone().text());assert.ok((await mangaList.json()).projects.some(x=>x.id===project.id));

 // Use real Worker request scopes and PostgreSQL for game state and binaries.
 const gameProject=await jsonCall('/api/projects','POST',{name:'CI Game'},cookie);
 const gamePath='/api/games/'+gameProject.project.id;
 assert.equal((await call(gamePath)).status,401);
 const demo=await jsonCall(gamePath,'POST',{op:'director',template:true,prompt:'station',revision:0},cookie);
 assert.deepEqual(demo.jobs.map(j=>j.status),['Draft','Draft','Draft']);
 const gamePng=Buffer.from(encode({width:2,height:2,channels:4,data:new Uint8Array(16).fill(188)}));
 const imported=await jsonCall(gamePath+'/upload','POST',{revision:1,asset:'station-rain',approve:true,data:gamePng.toString('base64')},cookie);
 assert.equal(imported.assets['station-rain'].selected,1);
 const media=await call(gamePath+'/assets/station-rain/1','GET',undefined,cookie);
 assert.deepEqual(Buffer.from(await media.arrayBuffer()),gamePng);
 const gameZip=await call(gamePath+'/download','GET',undefined,cookie);
 assert.equal(gameZip.status,200,gameZip.ok?'':await gameZip.text());
 assert.equal(Buffer.from(await gameZip.arrayBuffer()).readUInt32LE(0),0x04034b50);
 assert.equal((await call(gamePath,'POST',{op:'pause',revision:0},cookie)).status,409);

 // An authenticated device upload must work before any provider is configured.
 const storage=()=>jsonCall('/api/studio/storage','GET',undefined,cookie);
 const before=await storage();
 assert.equal(before.storage,'r2');
 const uploadId=randomUUID(), filename='รูปทดสอบ.png';
 const upload=(sid=cookie,origin=base,type='image/png',bytes=fixture.png,id=uploadId)=>fetch(base+'/api/studio/upload',{
   method:'POST',headers:{cookie:sid,origin,'content-type':type,'x-upload-id':id,
     'x-upload-name':encodeURIComponent(filename),'x-upload-slot':'reference'},body:bytes
 });
 assert.equal((await upload('')).status,401);
 assert.equal((await upload(cookie,'https://unrelated.example')).status,403);
 assert.equal((await upload(cookie,base,'image/jpeg')).status,415);
 const [firstUpload,duplicate]=await Promise.all([upload(),upload()]);
 assert.equal(firstUpload.status,200,await firstUpload.clone().text());
 const ref=await firstUpload.json();
 assert.deepEqual(await duplicate.json(),ref);
 assert.equal(ref.name,filename);
 const conflict=await upload(cookie,base,'image/png',Buffer.concat([fixture.png,Buffer.from([1])]));
 assert.equal(conflict.status,409);
 assert.equal((await conflict.json()).code,'UPLOAD_CONFLICT');
 const readRef=async()=>{
   const r=await call('/api/studio/media/'+ref.id,'GET',undefined,cookie);
   assert.equal(r.status,200);assert.deepEqual(Buffer.from(await r.arrayBuffer()),fixture.png);
 };
 await readRef();
 assert.equal(fixture.calls.length,0);
 assert.equal((await storage()).r2Files,before.r2Files+1);
 // Cross the old per-owner cap while issuing bounded uploads on separate requests.
 const large=Buffer.concat([fixture.png,Buffer.alloc(5*1024*1024)]);
 for(let i=0;i<5;i++){
   const response=await upload(cookie,base,'image/png',large,randomUUID());
   assert.equal(response.status,200,await response.clone().text());
   const {id}=await response.json();
   const media=await call('/api/studio/media/'+id,'GET',undefined,cookie);
   assert.equal(media.status,200);
   assert.deepEqual(Buffer.from(await media.arrayBuffer()),large);
 }
 const stored=await storage();
 assert.equal(stored.r2Bytes-before.r2Bytes,fixture.png.length+5*large.length);
 assert.equal(stored.originalFiles,before.originalFiles);
 await readRef();
 console.log('Over 25 MiB of private uploads stored and read back from local R2.');

 // Fake Bridge; real HTTP adapter, PostgreSQL checkpoints and request boundaries.
 const gpu={id:'ci-fake-gpu',name:'CI fake GPU Bridge',type:'openai',baseUrl:fixture.baseUrl,model:fixture.imageModel,gpuEndpoint:true,apiKey:fixture.key};
 const coding={id:'ci-fake-coding',name:'CI fake Coding',type:'openai',baseUrl:fixture.baseUrl,model:fixture.codingModel,chatOnly:true,apiKey:fixture.key,maxTokens:128};
 await jsonCall('/api/settings','PUT',{cur:0,sys:'',amode:'auto',providers:[gpu,coding]},cookie);
 const saved=await jsonCall('/api/settings','GET',undefined,cookie);
 assert.ok(saved.providers.some(provider=>provider.id===gpu.id&&provider.gpuEndpoint));
 assert.equal(JSON.stringify(saved).includes(fixture.key),false,'Saved provider keys must stay private.');
 const imageBody={kind:'image',model:gpu.model,prompt:'A garden from the fake CI provider',provider:{id:gpu.id,type:gpu.type,baseUrl:gpu.baseUrl},threadId:thread.id,requestId:randomUUID()};
 const generated=await jsonCall('/api/studio/generate','POST',{...imageBody,refIds:[ref.id]},cookie,5000);
 const generatedDiagnostic=JSON.stringify({item:generated.item,fixtureCalls:fixture.calls.slice(-12),fixtureErrors:fixture.errors.slice(-5)}).slice(0,8000);
 assert.equal(generated.item.status,'running',generatedDiagnostic);assert.equal(generated.item.stage,'processing',generatedDiagnostic);assert.equal(generated.item.progress,37,generatedDiagnostic);assert.equal(generated.item.finishedAt,null,generatedDiagnostic);
 assert.match(generated.item.statusText,/37%/);
 assert.equal(fixture.jobs.size,1);
 fixture.complete([...fixture.jobs.keys()][0]);
 const recovered=await jsonCall('/api/studio/items','GET',undefined,cookie,5000);
 const done=recovered.items.find(item=>item.id===generated.item.id);
 assert.deepEqual(done?.refIds,[ref.id]);await readRef();
 assert.equal(done?.status,'done',done?.error);assert.equal(done.outputs.length,1);
 assert.equal(fixture.calls.filter(call=>call.path.endsWith('/content/0')).length,1);
 assert.equal(fixture.calls.filter(call=>call.path.endsWith('/result')).length,0);
 assert.equal((await storage()).r2Files,stored.r2Files+1);
 const verified=await jsonCall('/api/studio/storage/verify','POST',{offset:0},cookie);
 assert.ok(verified.processed>0);
 // Rendering several previews in parallel must neither acquire the writer lock
 // nor checkpoint the partial directory used by each read-only request.
 const previews=await Promise.all(Array.from({length:3},()=>call('/api/studio/media/'+done.outputs[0].id,'GET',undefined,cookie)));
 for (const media of previews) {
   assert.equal(media.status,200);
   assert.deepEqual(Buffer.from(await media.arrayBuffer()),fixture.png);
 }
 const retained=await jsonCall('/api/studio/items','GET',undefined,cookie);
 assert.ok(retained.threads.some(x=>x.id===thread.id));
 // A lost response must be recoverable under the same ID across object calls.
 const replay=await jsonCall('/api/studio/generate','POST',{...imageBody,refIds:[ref.id]},cookie);
 assert.equal(replay.item.id,done.id);
 assert.equal(replay.item.status,'done');
 assert.equal((await call('/api/studio/media/'+done.outputs[0].id,'GET',undefined,visitor)).status,401);
 assert.deepEqual((await jsonCall('/api/public/studio/items','GET',undefined,visitor)).items,[]);
 assert.equal(fixture.calls.filter(call=>call.path==='/v1/images/jobs'&&call.method==='POST').length,1,'Recovery must not submit another GPU job.');
 // The GPU is still inside a live generate request, not merely between polls.
 // Neither deleting an unrelated result nor archiving an upload can wait on it.
 const gate=fixture.pauseNextStatus();
 const generating=jsonCall('/api/studio/generate','POST',{...imageBody,requestId:randomUUID()},cookie,20000);
 try {
   await Promise.race([gate.waiting, generating.then(()=>assert.fail('GPU request was not held'))]);
   const [deleted,archived]=await Promise.all([
     jsonCall('/api/studio/items/'+done.id,'DELETE',undefined,cookie,8000),
     jsonCall('/api/studio/media/'+ref.id+'/archive','POST',{},cookie,8000)
   ]);
   assert.equal(deleted.ok,true);
   assert.equal(archived.id,ref.id);
   assert.equal(archived.ok,true);
   const during=await jsonCall('/api/studio/items?snapshot=1','GET',undefined,cookie);
   assert.ok(!during.items.some(row=>row.id===done.id));
   assert.ok(during.items.some(row=>row.status==='running'));
   assert.ok(during.archives[ref.id]?.archivedAt);
 } finally { gate.release(); }
 const second=await generating;
 assert.equal(second.item.status,'running');
 const concurrent=await jsonCall('/api/studio/items?snapshot=1','GET',undefined,cookie);
 assert.ok(!concurrent.items.some(row=>row.id===done.id),'a late GPU checkpoint must not restore the deleted result');
 assert.ok(concurrent.archives[ref.id]?.archivedAt,'a late GPU checkpoint must retain the archive receipt');
 console.log('Deleted an unrelated result and archived a file concurrently before the GPU responded.');
 const cancelled=await jsonCall('/api/studio/items/'+second.item.id+'/cancel','POST',{},cookie,5000);
 assert.equal(cancelled.item.status,'cancelled');assert.equal(cancelled.item.outputs.length,0);
 const afterCancel=await jsonCall('/api/studio/items','GET',undefined,cookie);
 assert.equal(afterCancel.items.find(item=>item.id===second.item.id)?.status,'cancelled');
 assert.equal(fixture.calls.filter(call=>call.path.endsWith('/cancel')).length,1);
 assert.equal(fixture.calls.filter(call=>call.path==='/v1/images/jobs'&&call.method==='POST').length,2);

 // Fake OpenAI stream exercises the real Coding tool write/syntax/snapshot path.
 const codeProject=(await jsonCall('/api/projects','POST',{name:'CI fake Coding project'},cookie)).project;
 // Exercise the real Worker -> private service binding -> authenticated HTTP adapter.
 const video=await readFile(new URL('../test/fixtures/blue.mp4',import.meta.url));
 const clip=await upload(cookie,base,'video/mp4',video,randomUUID());
 assert.equal(clip.status,200,await clip.clone().text());
 const videoId=(await clip.json()).id;
 assert.equal((await jsonCall('/api/studio/media/'+videoId+'/archive','POST',{},cookie)).id,videoId);
 const vault=await jsonCall('/api/studio/vault/items','GET',undefined,cookie);
 assert.ok(vault.items.some(item=>item.id===videoId && item.mime==='video/mp4'));
 for (const model of ['vision-fixture','text-only','unknown-fixture','llama-rejection']) {
   const messages=[{role:'user',text:'Check '+model,images:[{vaultId:ref.id},{vaultId:videoId}]}];
   const request={agent:'off',provider:{id:coding.id,type:coding.type,baseUrl:coding.baseUrl,model,autoTokens:true},messages};
   const response=await call('/api/chat','POST',request,cookie);
   const stream=await response.text();
   assert.match(stream,model==='llama-rejection'?/image input is not supported/:model==='text-only'?/fixture media rejection/:/fixture received both files/);
   const requests=fixture.mediaRequests.filter(item=>item.model===model);
   const rejected=['text-only','llama-rejection'].includes(model);
   assert.equal(requests.length,rejected?1:2);
   if (model==='text-only') assert.equal(requests[0].max_tokens,2048);
   if (!rejected) {
     const events=stream.trim().split('\n').map(line=>JSON.parse(line));
     assert.equal(events.filter(e=>e.t).map(e=>e.t).join(''),'fixture received both files and finished');
     const completion=events.find(e=>e.done);
     assert.equal(completion.truncated,false);
     assert.equal(completion.requests.attempted,2);
     assert.match(requests[1].messages.at(-1).content,/Continue from/);
     assert.deepEqual(requests[1].messages.find(m=>Array.isArray(m.content)),requests[0].messages.at(-1));
   }
   assert.deepEqual(requests[0].messages.at(-1).content.slice(1),[
     {type:'image_url',image_url:{url:'data:image/png;base64,'+fixture.png.toString('base64')}},
     {type:'video_url',video_url:{url:'data:video/mp4;base64,'+video.toString('base64')}}
   ]);
 }
 assert.equal(fixture.mediaRequests.length,6,'Only explicit length stops continue. No retries on media errors or fallback.');
 console.log('Verified PNG and MP4 over HTTP through real Vault binding and local Worker for four model profiles including a llama.cpp HTTP 500');
 const chat=await call('/api/chat','POST',{agent:'local',projectId:codeProject.id,provider:{id:coding.id,type:coding.type,baseUrl:coding.baseUrl,model:coding.model},messages:[{role:'user',text:'Create the small JavaScript fixture file.',images:[{name:filename,mime:'image/png',data:fixture.png.toString('base64')},{vaultId:videoId}]}]},cookie);
 const chatText=await chat.text();assert.equal(chat.status,200,chatText);
 const events=chatText.trim().split('\n').map(line=>JSON.parse(line));
 assert.equal(events.some(event=>event.error),false,chatText);
 const toolResult=events.find(event=>event.res?.id==='ci-write-file')?.res;
 assert.equal(toolResult?.ok,true,chatText);assert.doesNotMatch(toolResult.out,/✗|not implemented/i);
 assert.equal(events.find(event=>event.done)?.wrote,true,chatText);
 const snapshot=events.find(event=>event.projectSnapshot)?.projectSnapshot;
 assert.ok(snapshot?.version?.id,chatText);
 const restoredFile=await jsonCall('/api/projects/'+codeProject.id+'/file?version='+encodeURIComponent(snapshot.version.id)+'&path='+encodeURIComponent(fixture.codingFile.path),'GET',undefined,cookie);
 assert.equal(restoredFile.content,fixture.codingFile.content);
 // Reproduce the two CPU-sensitive production routes with the real HTTP
 // adapter, SQL database and alarm dispatcher. No polling drives execution.
 const jobId=randomUUID(), chatId=randomUUID(), github={repository:'test/repo',branch:'main'};
 const jobPath='/api/agent-jobs/'+jobId+'/';
 assert.equal((await call(jobPath+'status','POST',{})).status,401);
 const savedChat={title:'Long CI history',github,history:[{role:'user',text:'read a file'}],
   view:[{r:'u',text:'read a file'},{r:'a',runId:jobId,text:''}],
   runs:[{id:jobId,background:true,github,status:'background',events:[],model:coding.model}]};
 savedChat.history.unshift({role:'user',text:'long previous turn '.repeat(50000)});
 await jsonCall('/api/chats/'+chatId,'PUT',savedChat,cookie);
 const payload={chatId,github,provider:{id:coding.id,type:coding.type,baseUrl:coding.baseUrl,model:coding.model},
   messages:[{role:'user',text:'read a file'}]};
 const started=await jsonCall(jobPath+'start','POST',payload,cookie);
 assert.equal(started.status,'running');
 assert.equal((await jsonCall(jobPath+'start','POST',payload,cookie)).id,jobId);
 await sleep(4000); // browser gone
 let finalChat;
 for(let i=0;i<30;i++){
   finalChat=await jsonCall('/api/chats/'+chatId,'GET',undefined,cookie);
   if(finalChat.runs[0].status!=='background')break;
   await sleep(1000);
 }
 const job=await jsonCall(jobPath+'status','POST',{},cookie);
 assert.equal(job.status,'completed',JSON.stringify(job));
 assert.equal(job.requests.attempted,2);
 assert.equal(job.github,3);
 const report=await jsonCall(jobPath+'tools','POST',{},cookie);
 assert.equal(report.items.length,1);
 assert.equal(report.items[0].requests,1);
 assert.match(report.items[0].content,/fixture/);
 assert.equal(JSON.stringify(report).includes(fixture.key),false);
 assert.equal(job.subrequests,5);
 console.log('CodingJob closed-browser verification',job.alarms,'alarms,',job.github,'GitHub requests,',job.requests.attempted,'model requests.');
 assert.ok(job.alarms>=3);
 assert.equal(finalChat.runs[0].status,'completed');
 assert.match(finalChat.history.at(-1).text,/Durable job finished/);
 assert.equal(JSON.stringify(job).includes(fixture.key),false);
 assert.deepEqual(fixture.errors,[]);
 assert.equal((await call('/api/auth/logout','POST',{},cookie)).status,200);
 assert.equal((await call('/api/studio/vault/items','GET',undefined,cookie)).status,401);
 assert.equal((await call('/api/settings','GET',undefined,cookie)).status,401);
}catch(error){console.error(logs);if(fixture)console.error('Fake provider diagnostics:',JSON.stringify({calls:fixture.calls.slice(-20),errors:fixture.errors.slice(-5)}).slice(0,8000));throw error;}finally{
 const results=await Promise.allSettled([worker?.stop(),fixture?.close(),rm(workerConfig,{force:true})]);
 await rm(local,{recursive:true,force:true});
 const errors=results.filter(result=>result.status==='rejected').map(result=>result.reason);
 if(errors.length)throw new AggregateError(errors,'Worker integration fixture cleanup failed.');
}
console.log('Original pages, real Worker HTTP adapter, PostgreSQL login/settings, Studio/Manga persistence, fake GPU progress/recovery/cancellation, and fake Coding tool/snapshot passed; all fixtures closed.');
