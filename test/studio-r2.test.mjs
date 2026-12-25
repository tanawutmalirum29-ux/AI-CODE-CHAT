import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import pg from 'pg';
import { saveR2, readStoredMedia, deleteUnlinked } from '../src/studio/studio-r2.mjs';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR42mOsWHCCgYGBiYGBgYGBAQAWWgHks5ChOwAAAABJRU5ErkJggg==','base64');
const hash=data=>createHash('sha256').update(data).digest('hex');
const url=process.env.CF_FREE_TEST_DATABASE_URL;

function binding() {
  const objects=new Map(),calls=[];
  return {objects,calls,async fetch(url,opts) {
    const {method,body}=opts;
    calls.push(method);
    if(this.offline)return new Response(null,{status:this.offline});
    if(method==='PUT'){
      const sha256=hash(body);
      assert.ok(url.endsWith('/'+sha256));
      assert.equal(opts.headers['x-studio-size'],String(body.length));
      assert.equal(opts.headers['content-type'],'image/png');
      objects.set(url,Buffer.from(body));
      return Response.json({sha256:this.badReceipt?'incorrect':sha256,size:body.length});
    }
    if(method==='DELETE'){objects.delete(url);return new Response(null,{status:204});}
    const data=objects.get(url);
    if(!data)return new Response(null,{status:404});
    return new Response(this.damaged?Buffer.alloc(data.length):data,{headers:{
      'content-length':String(data.length),'content-type':'image/png','x-studio-sha256':hash(data)
    }});
  }};
}

test('bulk cleanup overlaps a bounded number of committed files without missing any', async () => {
  const owner=hash('delete-fixture').slice(0,32);
  const rows=Array.from({length:8},()=>({path:'studio/'+owner+'/'+randomUUID()+'.png',size:png.length,sha256:hash(png)}));
  let pending=0,peak=0;
  const calls=[];
  await deleteUnlinked({async fetch(path,opts){
    calls.push([path,opts.method]);
    peak=Math.max(peak,++pending);
    await new Promise(resolve=>setImmediate(resolve));
    pending--;
    return new Response(null,{status:204});
  }},owner,rows);
  assert.equal(peak,3);
  assert.equal(pending,0);
  assert.equal(new Set(calls.map(([path])=>path)).size,rows.length);
  assert.equal(calls.length,rows.length);
  assert.ok(calls.every(([path,method])=>path.includes('/'+owner+'/') && method==='DELETE'));
});

test('R2 requires an owner-scoped key, validated bytes, a binding and a verified write receipt',async()=>{
  const owner=hash('fixture').slice(0,32),path='studio/'+owner+'/'+randomUUID()+'.png';
  const service=binding(),db={query:()=>assert.fail('a failed write cannot publish an index row')};
  await assert.rejects(saveR2(db,service,owner,path.replace(owner,'a'.repeat(32)),png),{code:'STUDIO_R2_INTEGRITY'});
  await assert.rejects(saveR2(db,service,owner,path,Buffer.from('invalid')),{code:'STUDIO_R2_INTEGRITY'});
  await assert.rejects(saveR2(db,null,owner,path,png),{code:'STUDIO_R2_BINDING'});
  assert.deepEqual(service.calls,[]);
  service.badReceipt=true;
  await assert.rejects(saveR2(db,service,owner,path,png),{code:'STUDIO_R2_INTEGRITY'});
  for (const [status,code] of [[507,'STUDIO_R2_FULL'],[503,'STUDIO_R2_UNAVAILABLE'],[403,'STUDIO_R2_BINDING']]) {
    service.offline=status;
    await assert.rejects(saveR2(db,service,owner,path,png),{code,retryable:status===503});
  }
});

test('R2 migration is owner-scoped, bounded, repeatable and reversible without altering history', {skip:!url,timeout:30000}, async t=>{
  assert.equal(new URL(url).hostname,'127.0.0.1');
  process.env.CLOUDFLARE_WORKER='1';
  process.env.CF_LOCAL_TEST='1';
  const {workerRequest,studioStorage,workerStudioUpload}=await import('../src/runtime/worker-runtime.mjs');
  const service=binding(),env={DATABASE_URL:url+'?sslmode=disable',STUDIO_STORAGE:'r2',IMAGE_VAULT:service};
  const db=new pg.Client({connectionString:url});
  await db.connect();
  t.after(()=>db.end());
  const login='r2-test-'+randomUUID(),owner=hash(login).slice(0,32);
  const prefix='studio/'+owner+'/',manga='manga/'+owner+'/';
  const op=fn=>workerRequest(async()=>Response.json(await fn()),env);
  const stats=(action='status',offset=0)=>op(()=>studioStorage(login,action,offset));
  const success=async response=>{
    const row=await response.json();
    assert.equal(response.status,200,JSON.stringify(row));
    return row;
  };
  assert.equal((await success(await stats())).r2Files,0);
  const originals=new Map([
    [prefix+'state.json',Buffer.from(JSON.stringify({ownerLogin:login,threads:[{id:randomUUID()}],items:[],uploads:[]}))],
    [manga+'state.json',Buffer.from('{"projects":[]}')],
    [manga+'projects/'+randomUUID()+'/media/'+randomUUID()+'.png',png],
    [prefix+'unrecognized.bin',Buffer.from('keep me')]
  ]);
  for(let i=0;i<7;i++)originals.set(prefix+randomUUID()+'.png',png);
  for(const [path,bytes] of originals)await db.query('insert into cf_original_media_files values($1,$2,$3)',[owner,path,bytes]);
  assert.equal((await success(await stats())).remaining,8);
  assert.deepEqual(service.calls,[]);
  assert.equal((await stats('verify',-1)).status,400);
  service.damaged=true;
  assert.equal((await (await stats('migrate')).json()).code,'STUDIO_R2_INTEGRITY');
  assert.equal((await success(await stats())).r2Files,0);
  service.damaged=false;
  const first=await success(await stats('migrate'));
  assert.equal(first.processed,6);
  assert.equal(first.remaining,2);
  assert.equal(first.unrecognizedFiles,1);
  const second=await success(await stats('migrate'));
  assert.equal(second.remaining,0);
  assert.equal(second.r2Files,8);
  assert.equal(second.r2Bytes,8*png.length);
  assert.equal((await success(await stats('migrate'))).processed,0);
  assert.equal(service.objects.size,8);
  const part=await success(await stats('verify'));
  assert.equal(part.next,6);
  assert.equal((await success(await stats('verify',part.next))).processed,2);
  assert.equal((await success(await op(()=>studioStorage('other-'+login)))).r2Files,0);
  const oldPath=[...originals.keys()].at(-1);
  service.damaged=true;
  assert.deepEqual(await readStoredMedia(db,service,owner,oldPath),png);
  assert.equal((await stats('verify')).status,502);
  service.damaged=false;
  const rows=async()=>new Map((await db.query('select path,data from cf_original_media_files where owner=$1',[owner])).rows.map(r=>[r.path,r.data]));
  assert.deepEqual(await rows(),originals);
  const record={size:png.length,name:'test.png',mime:'image/png',uploadRequestId:randomUUID(),uploadFingerprint:hash(png)};
  const put=()=>op(()=>workerStudioUpload(login,record,'png',png));
  service.offline=507;
  assert.equal((await put()).status,507);
  assert.deepEqual(await rows(),originals);
  service.offline=0;
  const [a,b]=await Promise.all([put(),put()]);
  const uploaded=await success(a);
  assert.deepEqual(await success(b),uploaded);
  assert.equal((await success(await stats())).r2Files,9);
  const path=prefix+uploaded.id+'.png';
  assert.equal((await rows()).has(path),false,'new images live only in R2');
  assert.deepEqual(await readStoredMedia(db,service,owner,path),png);
  const before=service.calls.length;
  await assert.rejects(readStoredMedia(db,service,owner,path,png.length-1),{code:'STUDIO_INPUT_LIMIT'});
  assert.equal(service.calls.length,before,'the input budget is enforced before fetching bytes');
  service.damaged=true;
  await assert.rejects(readStoredMedia(db,service,owner,path),{code:'STUDIO_R2_INTEGRITY'});
  assert.ok(!service.calls.includes('DELETE'));
});

test('direct Studio jobs use verified R2 receipts and recover the same job after a lost browser response', {skip:!url,timeout:30000}, async t=>{
  assert.equal(new URL(url).hostname,'127.0.0.1');
  process.env.CLOUDFLARE_WORKER='1';
  process.env.CF_LOCAL_TEST='1';
  const {workerRequest,prepareMedia,workerPool}=await import('../src/runtime/worker-runtime.mjs');
  const {createStudio}=await import('../src/studio/studio.js');
  const {BRIDGE_IMAGE_PROTOCOL}=await import('../src/studio/bridge-image-jobs.js');
  const service=binding(),env={DATABASE_URL:url+'?sslmode=disable',STUDIO_STORAGE:'r2',IMAGE_VAULT:service};
  const pool=workerPool(env.DATABASE_URL,'select 1');
  const login='direct-'+randomUUID(), owner=hash(login).slice(0,32);
  const provider={id:'saved',type:'openai',baseUrl:'https://fixture-8001.proxy.runpod.net/v1'};
  const ticket='x'.repeat(43), key='only-for-the-server', origin='https://studio.example';
  const posts=[], claims=[];
  let monitor, manifest, accepted=true;
  const studio=createStudio({
    dataDir:'/tmp/ai-code-chat', loadSettings:async()=>({providers:[provider]}), assertPublic:async()=>{},
    resolveProvider:p=>({...p,base:provider.baseUrl,key}),
    fetchImpl:async(url,init)=>{
      const headers=new Headers(init.headers);
      const id=headers.get('idempotency-key');
      const job={id:'remote',status:'completed',image_count:1};
      if(headers.get('authorization')!=='Bearer '+key)return new Response(null,{status:401});
      if(url.endsWith('/capabilities'))return Response.json({object:'bridge.capabilities',protocol:BRIDGE_IMAGE_PROTOCOL,image_jobs:{version:1,studio_direct:1}});
      if(url.endsWith('/direct/grant')){
        manifest={id,origin:headers.get('x-studio-progress-origin'),parts:JSON.parse(init.body)};
        return Response.json({ticket});
      }
      if(url.endsWith('/direct/claim')){claims.push(id);return Response.json({job:accepted?job:null});}
      if(url.endsWith('/images/jobs')){posts.push({id,body:init.body});return Response.json(job);}
      if(url.endsWith('/jobs/remote'))return Response.json(job);
      if(url.endsWith('/content/0'))return new Response(png,{headers:{'content-type':'image/png'}});
      return new Response(null,{status:404});
    }
  });
  const fs=await import('node:fs/promises');
  const run=async(action,prepare=true)=>{
    // Workerd provides a fresh temporary filesystem for each request.
    await fs.rm('/tmp/ai-code-chat/studio/'+owner,{recursive:true,force:true});
    const response=await workerRequest(async()=>{
      await pool.query('select 1');
      if(prepare)await prepareMedia(login);
      return Response.json(await action());
    },env);
    const value=await response.json();
    assert.equal(response.status,200,JSON.stringify(value));
    return value;
  };
  const db=new pg.Client({connectionString:url});
  await db.connect();
  t.after(async()=>{
    await db.end();
    await workerRequest(async()=>{studio.close();return new Response(null);},env);
    await fs.rm('/tmp/ai-code-chat/studio/'+owner,{recursive:true,force:true});
  });
  const upload=await run(()=>studio.upload(login,{data:png,name:'photo.png',slot:'reference',requestId:randomUUID()},{httpUpload:true}),false);
  const body={kind:'image',model:'qwen-rapid-aio-nsfw-v23',provider,prompt:'ภูเขา',refIds:[upload.id],requestId:randomUUID()};
  const access={monitor:{direct:true,origin,receive:value=>{monitor=value;}}};
  const item=await run(()=>studio.generate(login,body,access));
  assert.equal(item.status,'running',JSON.stringify(item));
  assert.equal(monitor.ticket,ticket);
  assert.deepEqual(manifest,{id:item.id,origin,parts:[
    {size:Buffer.byteLength(monitor.command),sha256:hash(monitor.command)}, {size:png.length,sha256:hash(png)}
  ]});
  const persisted=(await db.query('select data from cf_original_media_files where owner=$1 and path=$2',[owner,'studio/'+owner+'/state.json'])).rows[0].data.toString();
  assert.equal(persisted.includes(ticket),false);
  assert.equal(persisted.includes(key),false);
  assert.equal(JSON.parse(persisted).items[0].bridgeJob.direct,true);
  assert.equal(JSON.stringify(monitor).includes(key),false);
  assert.deepEqual(service.calls,['PUT']);
  const recovered=await run(()=>studio.generate(login,body,access));
  assert.equal(recovered.status,'done',JSON.stringify(recovered));
  assert.equal(recovered.id,item.id);
  assert.deepEqual(claims,[item.id]);
  assert.deepEqual(posts,[]);
  assert.deepEqual(service.calls,['PUT','PUT'],'no reference read on delivery or recovery');
  const next={...body,requestId:randomUUID()};
  accepted=false;
  const lost=await run(()=>studio.generate(login,next,access));
  const retry=await run(()=>studio.generate(login,next,access));
  assert.equal(retry.status,'done');
  assert.equal(posts.length,1);
  assert.equal(posts[0].id,lost.id);
  assert.deepEqual(Buffer.from(await posts[0].body.get('image').arrayBuffer()),png);
  assert.deepEqual(service.calls,['PUT','PUT','GET','PUT']);

  // A delete should use the authenticated connection, including the owner
  // lock and commit. Remove any legacy copy but keep unrelated outputs.
  const removedPath='studio/'+owner+'/'+retry.outputs[0].id+'.png';
  await db.query('insert into cf_original_media_files values($1,$2,$3)',[owner,removedPath,png]);
  const deleted=await workerRequest(async()=>{
    await pool.query('select 1');
    await prepareMedia(login,null,{deleting:true});
    studio.remove(login,retry.id);
    return Response.json({ok:true});
  },env);
  assert.equal(deleted.status,200);
  assert.equal(service.calls.at(-1),'DELETE');
  for (const table of ['cf_original_media_files','cf_studio_r2_files']) {
    assert.equal((await db.query('select path from '+table+' where owner=$1 and path=$2',[owner,removedPath])).rowCount,0);
  }
  assert.deepEqual((await run(()=>studio.list(login))).map(i=>i.id),[item.id]);

  // A failed physical deletion must retain a durable cleanup receipt after
  // the logical deletion. A later authenticated write retries it safely.
  const originalPath='studio/'+owner+'/'+recovered.outputs[0].id+'.png';
  service.offline=503;
  const failedCleanup=await workerRequest(async()=>{
    await pool.query('select 1');await prepareMedia(login,null,{deleting:true});
    studio.remove(login,item.id);return Response.json({ok:true});
  },env);
  assert.equal(failedCleanup.status,200);
  assert.equal((await db.query('select path from cf_studio_r2_files where owner=$1 and path=$2',[owner,originalPath])).rowCount,0);
  assert.equal((await db.query('select path from cf_studio_r2_cleanup where owner=$1 and path=$2',[owner,originalPath])).rowCount,1);
  service.offline=0;
  const recoveredCleanup=await workerRequest(async()=>{
    await pool.query('select 1');await prepareMedia(login,null,{deleting:true});
    return Response.json({ok:true});
  },env);
  assert.equal(recoveredCleanup.status,200);
  assert.equal((await db.query('select path from cf_studio_r2_cleanup where owner=$1 and path=$2',[owner,originalPath])).rowCount,0);
});
