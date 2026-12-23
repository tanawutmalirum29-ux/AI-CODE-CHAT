import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { registerStudioRoutes, createStudio } from '../studio.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR42mOsWHCCgYGBiYGBgYGBAQAWWgHks5ChOwAAAABJRU5ErkJggg==','base64');
const JPEG = Buffer.from([255,216,255,224,0,16,74,70,73,70,0,1,1,0,0,1,0,1,0,0,255,217]);
const WEBP = Buffer.concat([Buffer.from('RIFF'),Buffer.from([4,0,0,0]),Buffer.from('WEBPVP8 '),Buffer.alloc(16)]);
const TOKEN = 'test-fixture-only';
const URL = 'https://vault.example.test';
const OWNER = crypto.createHash('sha256').update('shared').digest('hex').slice(0,32);
const json = (value,status=200) => Response.json(value,{status});
function memoryBucket() {
  const entries = new Map(), uploads = new Map();
  return {
    entries,
    async put(key, value, opts = {}) {
      const bytes = typeof value === 'string' ? Buffer.from(value) : Buffer.from(value);
      if (opts.sha256) assert.deepEqual(crypto.createHash('sha256').update(bytes).digest(),Buffer.from(opts.sha256));
      entries.set(key,{key,bytes,size:bytes.length,uploaded:new Date(),customMetadata:opts.customMetadata,httpMetadata:opts.httpMetadata,httpEtag:'"test"',writeHttpMetadata(headers){headers.set('content-type',opts.httpMetadata.contentType);}});
    },
    async head(key) { return entries.get(key) || null; },
    async get(key,opts) {
      const o=entries.get(key);
      if (!o) return null;
      const r=opts?.range;
      const body=r ? o.bytes.subarray(r.offset,r.offset+r.length) : o.bytes;
      return {...o,body,json:async()=>JSON.parse(o.bytes.toString())};
    },
    async createMultipartUpload(key,options) {
      const uploadId=crypto.randomUUID();
      uploads.set(uploadId,{key,options,parts:new Map()});
      return {uploadId};
    },
    resumeMultipartUpload(key,uploadId) {
      const row=uploads.get(uploadId), bucket=this;
      assert.equal(row.key,key);
      return {
        async uploadPart(n,bytes) { row.parts.set(n,Buffer.from(bytes)); return {partNumber:n,etag:'part-'+n}; },
        async complete(parts) {
          await bucket.put(key,Buffer.concat(parts.map(p=>row.parts.get(p.partNumber))),row.options);
          uploads.delete(uploadId);
          return bucket.head(key);
        },
        async abort() { uploads.delete(uploadId); }
      };
    },
    async list({prefix="",limit=1000,cursor}) {
      const all=[...entries.values()].filter(o=>o.key.startsWith(prefix)).sort((a,b)=>a.key.localeCompare(b.key));
      const start=Number(cursor)||0,end=start+limit;
      return {objects:all.slice(start,end),truncated:all.length>end,cursor:String(end)};
    },
    async delete(key){ entries.delete(key); }
  };
}
function setup(t, overrides={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'archive-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const routes=new Map(), calls=[], objects=new Map();
  const app=Object.fromEntries(['get','post','delete','put','patch'].map(method=>[method,(route,fn)=>routes.set(`${method} ${route}`,fn)]));
  let mode='ok';
  const studio=registerStudioRoutes(app,{
    dataDir:dir, imageVaultUrl:URL, imageVaultToken:TOKEN,
    resolveProvider:p=>({type:'openai',base:'https://provider.example.test/v1',key:'fixture',model:p.model}),
    loadSettings:async()=>({providers:[]}), assertPublic:async()=>{},
    fetchImpl:async(url,init)=>{
      if (!url.startsWith(URL)) return json({data:[{b64_json:PNG.toString('base64')}]});
      if (url.endsWith('/info')) {
        const path=url.slice(0,-5);
        const found=[...objects.entries()].find(([key])=>key.startsWith(path+':'));
        if (!found) return json({},404);
        return json({id:path.split('/').at(-1),mime:'image/png',sizeBytes:found[1].length,createdAt:Number(found[0].split(':').at(-1))});
      }
      calls.push({url,init});
      const id=url.split('/').pop(); const meta=JSON.parse(Buffer.from(init.headers['x-image-meta'],'base64url'));
      assert.equal(init.method,'PUT');assert.equal(init.redirect,'error');assert.ok(init.signal);assert.equal(init.headers.Authorization,`Bearer ${TOKEN}`);
      if(mode==='network') throw new Error(TOKEN);
      if(mode==='401') return json({error:TOKEN},401);
      if(mode==='507') return json({error:'full'},507);
      if(mode==='500') return json({error:TOKEN},500);
      if(mode==='302') return json({},302);
      if(mode==='wrong-id') return json({id:'bad',sizeBytes:init.body.length},201);
      if(mode==='wrong-size') return json({id,sizeBytes:0},201);
      if(mode==='ok200') return json({id,sizeBytes:init.body.length});
      objects.set(`${url}:${meta.createdAt}`,Buffer.from(init.body));
      if(mode==='lost-response') throw new Error('lost response after write');
      return json({id,sizeBytes:init.body.length},201);
    }, ...overrides
  });
  const route=routes.get('post /api/studio/media/:id/archive');
  async function invoke(id,{admin=true,login='shared',body={}}={}) {
    const res={statusCode:200,headers:{},set(k,v){this.headers[k]=v;return this;},status(s){this.statusCode=s;return this;},json(data){this.data=data;return this;}};
    await route({admin,login,params:{id},body},res);return res;
  }
  return {studio,dir,invoke,calls,objects,routes,setMode:m=>mode=m};
}
const upload=(studio,buf=PNG,login='shared',name='รูปต้นฉบับ.png')=>studio.upload(login,{name,data:buf.toString('base64'),slot:'reference'});
async function generated(studio){const item=await studio.generate('shared',{kind:'image',model:'gpt-image-1',prompt:'test landscape',n:1});for(let i=0;i<100;i++){const row=studio.list('shared').find(x=>x.id===item.id);if(row?.status==='done')return row.outputs[0];if(row?.status==='error')throw new Error(row.error);await new Promise(r=>setTimeout(r,10));}throw new Error('generation did not finish');}

test('Archive upload + generated image: exact bytes, shared owner, stable timestamp and no duplicates on retry',async t=>{
  const h=setup(t);const up=await upload(h.studio);const result=await generated(h.studio);
  for(const img of [up,result]){
    assert.equal((await h.invoke(img.id)).statusCode,200);
    const first=h.calls.at(-1);await new Promise(r=>setTimeout(r,3));
    assert.equal((await h.invoke(img.id)).statusCode,200);const second=h.calls.at(-1);
    assert.equal(first.url,`${URL}/internal/v1/users/${OWNER}/images/${img.id}`);
    assert.equal(first.init.headers['x-image-meta'],second.init.headers['x-image-meta']);
    const meta=JSON.parse(Buffer.from(first.init.headers['x-image-meta'],'base64url'));assert.ok(Number.isSafeInteger(meta.createdAt));assert.ok(meta.name);
    assert.deepEqual(first.init.body,PNG);assert.deepEqual(fs.readFileSync(h.studio.media('shared',img.id).file),PNG);
  }
  assert.equal(h.objects.size,2);
  assert.equal(h.calls.length,2);
});
test('Archive retry after upstream saved bytes then timed out; concurrent duplicate request is coalesced',async t=>{
  const h=setup(t);const img=await upload(h.studio);h.setMode('lost-response');assert.equal((await h.invoke(img.id)).statusCode,502);h.setMode('ok');
  const count=h.calls.length;const pair=await Promise.all([h.invoke(img.id),h.invoke(img.id)]);assert.deepEqual(pair.map(r=>r.statusCode),[200,200]);assert.equal(h.calls.length,count+1);assert.equal(h.objects.size,1);
});
test('Archive route requires admin and owned UUID; ignores browser owner, endpoint and filename',async t=>{
  const h=setup(t);const img=await upload(h.studio);const other=await upload(h.studio,PNG,'public:other');
  assert.equal((await h.invoke(img.id,{admin:false})).statusCode,403);assert.equal((await h.invoke(img.id,{login:''})).statusCode,403);
  assert.equal((await h.invoke(other.id)).statusCode,404);assert.equal((await h.invoke('../state.json')).statusCode,404);assert.equal(h.calls.length,0);
  assert.equal((await h.invoke(img.id,{body:{login:'public:other',url:'https://attacker.test',name:'changed'}})).statusCode,200);
  assert.equal(h.calls[0].url,`${URL}/internal/v1/users/${OWNER}/images/${img.id}`);
});
test('Archive Worker failure or invalid confirmation never reveals secrets and keeps local bytes',async t=>{
  const h=setup(t);const img=await upload(h.studio);
  for(const mode of ['network','401','500','302','wrong-id','wrong-size','ok200']){h.setMode(mode);const res=await h.invoke(img.id);assert.equal(res.statusCode,502,mode);assert.ok(!JSON.stringify(res.data).includes(TOKEN));assert.deepEqual(fs.readFileSync(h.studio.media('shared',img.id).file),PNG);}
  h.setMode('ok');assert.equal((await h.invoke(img.id)).statusCode,200);
});
test('Archive supports PNG JPEG WebP; oversize, missing, incorrect MIME refused; video accepted',async t=>{
  const h=setup(t);
  for(const [buf,mime] of [[PNG,'image/png'],[JPEG,'image/jpeg'],[WEBP,'image/webp']]){const img=await upload(h.studio,buf);assert.equal((await h.invoke(img.id)).statusCode,200);assert.equal(h.calls.at(-1).init.headers['Content-Type'],mime);}
  const img=await upload(h.studio);const file=h.studio.media('shared',img.id).file;fs.truncateSync(file,50*1024*1024+1);assert.equal((await h.invoke(img.id)).statusCode,413);fs.writeFileSync(file,JPEG);assert.equal((await h.invoke(img.id)).statusCode,415);fs.unlinkSync(file);assert.equal((await h.invoke(img.id)).statusCode,404);
  const mp4=Buffer.concat([Buffer.from([0,0,0,24]),Buffer.from('ftypmp42'),Buffer.alloc(32)]);const video=await h.studio.upload('shared',{name:'video.mp4',slot:'target',data:mp4.toString('base64')});assert.equal((await h.invoke(video.id)).statusCode,200);assert.equal(h.calls.length,4);assert.equal(h.calls.at(-1).init.headers['Content-Type'],'video/mp4');
});
test('Archive missing configuration or insecure/credential-bearing URL fails closed; Studio remains usable',async t=>{
  for(const opts of [{imageVaultToken:''},{imageVaultUrl:''},{imageVaultUrl:'http://vault.test'},{imageVaultUrl:'https://user:pass@vault.test'},{imageVaultUrl:'https://vault.test/?token=hidden'}]){const h=setup(t,opts);const img=await upload(h.studio);assert.equal((await h.invoke(img.id)).statusCode,503);assert.equal(h.calls.length,0);assert.ok(h.studio.media('shared',img.id));}
});
// Optional integration against a checked-out Image Vault Worker, no production secret needed.
// IMAGE_VAULT_WORKER_FILE=/absolute/path/to/image-save/src/index.js node --test test/image-vault.test.mjs
const workerFile=process.env.IMAGE_VAULT_WORKER_FILE;
test('Worker integration: viewer login, gallery list, exact file readback, repeated PUT and wrong token',{skip:!workerFile},async t=>{
  const {default:worker,VaultQuota,VaultAuth}=await import(workerFile);
  const env={IMAGE_BUCKET:memoryBucket(),VAULT_SERVICE_TOKEN:TOKEN,VAULT_VIEW_PASSWORD:'test-password',VAULT_SESSION_SECRET:'test-session-secret'};
  if(VaultQuota){const quota=new VaultQuota({},env);env.VAULT_QUOTA={idFromName:x=>x,get:()=>quota};}
  if(VaultAuth){const instances=new Map();env.VAULT_AUTH={idFromName:x=>x,get(id){if(!instances.has(id)){const values=new Map();const storage={get:async k=>values.get(k),put:async(k,v)=>values.set(k,structuredClone(v)),delete:async k=>values.delete(k),deleteAll:async()=>values.clear(),setAlarm:async()=>{},deleteAlarm:async()=>{}};instances.set(id,new VaultAuth({storage},env));}return instances.get(id);}};}
  // R2 and the Cloudflare Images binding are local fixtures. Both HTTP routers are real.
  env.IMAGES = {input(){return {transform(){return {async output(){
    return {response:()=>new Response(WEBP)};
  }};}};}};
  const wfetch=(url,init)=>worker.fetch(new Request(url,init),env);
  const h=setup(t,{fetchImpl:(url,init)=>url.startsWith(URL)?wfetch(url,init):json({data:[{b64_json:PNG.toString('base64')}]})});
  const login=await wfetch(`${URL}/api/login`,{method:'POST',body:JSON.stringify({password:env.VAULT_VIEW_PASSWORD})});assert.equal(login.status,200);const cookie=login.headers.get('set-cookie').split(';')[0];const headers={cookie};
  const up=await upload(h.studio),result=await generated(h.studio);
  for(const img of [up,result]){assert.equal((await h.invoke(img.id)).statusCode,200);await new Promise(r=>setTimeout(r,3));assert.equal((await h.invoke(img.id)).statusCode,200);}
  const gallery=await wfetch(`${URL}/api/images`,{headers});assert.equal(gallery.status,200);const items=(await gallery.json()).items;assert.equal(items.length,2);assert.deepEqual(new Set(items.map(i=>i.id)),new Set([up.id,result.id]));
  for(const img of items){const file=await wfetch(`${URL}/api/images/${img.id}/file`,{headers});assert.equal(file.status,200);assert.deepEqual(Buffer.from(await file.arrayBuffer()),PNG);}
  const preview = await h.studio.vaultThumbnail('shared', up.id);
  assert.deepEqual(preview, WEBP);
  const bad=setup(t,{imageVaultToken:'wrong',fetchImpl:wfetch});const img=await upload(bad.studio);assert.equal((await bad.invoke(img.id)).statusCode,502);assert.ok(bad.studio.media('shared',img.id));
});

 test('507 leaves local media intact; successful status persists across restart',async t=>{
  const h=setup(t);const up=await upload(h.studio);h.setMode('507');const failed=await h.invoke(up.id);assert.equal(failed.statusCode,507);assert.match(failed.data.error,/Cloud เต็ม/);assert.deepEqual(fs.readFileSync(h.studio.media('shared',up.id).file),PNG);assert.deepEqual(h.studio.archiveStatus('shared'),{});
  h.setMode('ok');assert.equal((await h.invoke(up.id)).statusCode,200);
  const reopened=createStudio({dataDir:h.dir});assert.ok(reopened.archiveStatus('shared')[up.id].archivedAt);assert.deepEqual(fs.readFileSync(reopened.media('shared',up.id).file),PNG);
 });
 test('quota/list/import service routes require admin, use fixed owner and import exact bytes',async t=>{
  const id=crypto.randomUUID();const calls=[];const h=setup(t,{fetchImpl:async(url,init)=>{
    calls.push(url);assert.equal(init.redirect,'error');assert.equal(init.headers.Authorization,`Bearer ${TOKEN}`);
    if(url.endsWith('/storage'))return json({usedBytes:100,limitBytes:9990000000,remainingBytes:9989999900});
    if(url.includes('?'))return json({items:[{id,mime:'image/png',name:'test.png',sizeBytes:PNG.length}],cursor:null});
    assert.equal(url,`${URL}/internal/v1/users/${OWNER}/images/${id}/file`);return new Response(PNG,{headers:{'content-type':'image/png'}});
  }});
  async function route(key,admin=true){const res={statusCode:200,set(){return this;},status(n){this.statusCode=n;return this;},json(j){this.data=j;return this;}};await h.routes.get(key)({admin,login:'shared',params:{id},query:{}},res);return res;}
  for(const key of ['get /api/studio/vault/storage','get /api/studio/vault/items','post /api/studio/vault/:id/import'])assert.equal((await route(key,false)).statusCode,403);
  assert.equal(calls.length,0);assert.equal((await route('get /api/studio/vault/storage')).data.limitBytes,9990000000);assert.equal((await route('get /api/studio/vault/items')).data.items[0].id,id);
  const imported=await route('post /api/studio/vault/:id/import');assert.equal(imported.statusCode,200);assert.notEqual(imported.data.id,id);assert.deepEqual(fs.readFileSync(h.studio.media('shared',imported.data.id).file),PNG);
 });


test('Vault rejects oversized JSON and malformed cloud items, preserves local media',async t=>{
  const h=setup(t,{fetchImpl:async()=>new Response('x'.repeat(17000),{status:201})});
  const up=await upload(h.studio);const result=await h.invoke(up.id);
  assert.equal(result.statusCode,502);assert.deepEqual(fs.readFileSync(h.studio.media('shared',up.id).file),PNG);
  const id=crypto.randomUUID();const malformed=setup(t,{fetchImpl:async()=>json({items:[null,{id,mime:'image/png',sizeBytes:-1},{id,mime:'image/png',sizeBytes:PNG.length}],cursor:null})});
  const rows=await malformed.studio.vaultList('shared');assert.equal(rows.items.length,1);
});
test('Private Studio media responses are no-store and same-origin',async t=>{
  const h=setup(t),up=await upload(h.studio);let headers={},file;
  const res={set(v){headers={...headers,...v};return this;},sendFile(p){file=p;return this;},status(){return this;},json(){return this;}};
  await h.routes.get('get /api/studio/media/:id')({login:'shared',params:{id:up.id},query:{}},res);
  assert.match(headers['Cache-Control'],/no-store/);assert.equal(headers['Cross-Origin-Resource-Policy'],'same-origin');assert.ok(file);
});

test('Studio thumbnail route checks admin and validates bounded WebP responses', async t => {
  const id = crypto.randomUUID(), path = `${URL}/internal/v1/users/${OWNER}/images/${id}/thumbnail`;
  let payload = WEBP, calls = 0;
  const h = setup(t, {fetchImpl: async (url, options) => {
    calls++;
    assert.equal(url, path);
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer '+TOKEN);
    return new Response(payload, {headers:{'content-type':'image/webp'}});
  }});
  const route = h.routes.get('get /api/studio/vault/:id/thumbnail');
  async function invoke(admin) {
    const res = {statusCode:200, set(headers){this.headers = headers; return this;},
      status(code){this.statusCode = code; return this;}, type(mime){this.mime = mime; return this;},
      send(data){this.data = data;}, json(data){this.data = data;}};
    await route({login:'shared',admin,params:{id}},res);
    return res;
  }
  assert.equal((await invoke(false)).statusCode,403);
  assert.equal(calls,0);
  const preview = await invoke(true);
  assert.deepEqual(preview.data,WEBP);
  assert.equal(preview.mime,'image/webp');
  assert.equal(preview.headers['Cache-Control'],'private, no-store');
  for (payload of [PNG,Buffer.alloc(512*1024+1)]) assert.equal((await invoke(true)).statusCode,502);
});

test('Private binding resumes an interrupted large video, seeks and reuses an authorized target',{skip:!workerFile},async t=>{
  const {studioRequest,VaultQuota}=await import(workerFile);
  const env={IMAGE_BUCKET:memoryBucket(),VAULT_SERVICE_TOKEN:TOKEN};
  const quota=new VaultQuota({},env);
  env.VAULT_QUOTA={idFromName:x=>x,get:()=>quota};
  const parts=[], progress=[];
  let interrupt=true, reads=0;
  const imageVaultService={async fetch(url,init) {
    const request=new Request(url,init);
    assert.equal(request.headers.get('authorization'),null);
    const index=new globalThis.URL(url).searchParams.get('index');
    if (url.endsWith('/file')) reads++;
    if (index!=null) {
      parts.push(+index);
      if (index==='1' && interrupt) { interrupt=false; throw Error('offline'); }
    }
    return studioRequest(request,env);
  }};
  const {studio}=setup(t,{imageVaultService,imageVaultToken:'',imageVaultUrl:''});
  const album=await studio.createAlbum('shared','งานตัวอย่าง');
  const header=Buffer.concat([Buffer.from([0,0,0,24]),Buffer.from('ftypmp42'),Buffer.alloc(32)]);
  const {id}=await studio.upload('shared',{slot:'target',name:'large.mp4',data:header.toString('base64')});
  const size=50*1024*1024+1;
  fs.truncateSync(studio.media('shared',id).file,size);
  await assert.rejects(studio.archive('shared',id,album.id),{status:502});
  assert.equal((await studio.vaultList('shared')).items.length,0);
  const saved=await studio.archive('shared',id,album.id,undefined,(n,total)=>progress.push(n/total));
  assert.equal(saved.sizeBytes,size);
  assert.deepEqual(parts,[0,1,1,2,3]);
  assert.equal(progress.at(-1),1);
  assert.equal((await studio.vaultList('shared','',album.id)).items[0].id,id);
  const preview=await studio.vaultPreview('shared',id,'bytes=4-11');
  assert.equal(preview.status,206);
  assert.equal(await preview.text(),'ftypmp42');
  assert.equal((await studio.vaultPreview('shared',id,'bytes='+size+'-')).status,416);
  await assert.rejects(studio.vaultImport('shared',id,'face'),{status:415});
  await assert.rejects(studio.vaultImport('another',id,'target'),{status:502});
  const chosen=await studio.vaultImport('shared',id,'target');
  assert.equal(chosen.size,size);
  const before=reads;
  assert.deepEqual(await studio.vaultImport('shared',id,'target'),chosen);
  assert.equal(reads,before);
  assert.equal(fs.statSync(studio.media('shared',chosen.id).file).size,size);
});

test('Chat fetches verified Vault bytes only for an image-capable model. Invalid or aborted imports never publish',async t=>{
  let reads=0;
  const id=crypto.randomUUID();
  const {studio}=setup(t,{fetchImpl:async (url,init)=>{
    reads++;
    assert.equal(url,URL+'/internal/v1/users/'+OWNER+'/images/'+id+'/file');
    return new Response(PNG,{headers:{'content-type':'image/png','content-length':String(PNG.length)}});
  }});
  const messages=[{role:'user',images:[{vaultId:id,mime:'image/jpeg'}]}];
  await assert.rejects(studio.vaultChatImages('shared',messages,null,{model:'text-only'}),{status:400});
  assert.equal(reads,0);
  await studio.vaultChatImages('shared',messages,null,{model:'gpt-4o'});
  assert.deepEqual(messages[0].images,[{mime:'image/png',data:PNG.toString('base64')}]);
  await assert.rejects(studio.vaultImport('shared','https://invalid.test/','face'),{status:400});
  await assert.rejects(studio.vaultImport('shared',id,'face',AbortSignal.abort()));
  assert.equal(reads,2);
});

test('Opt-in archive failure preserves generation and supports manual retry',async t=>{
  const h=setup(t);
  h.setMode('network');
  const started=await h.studio.generate('shared',{kind:'image',model:'gpt-image-1',prompt:'test',vaultSave:{enabled:true}});
  for (let n=0;n<100;n++) {
    const job=h.studio.list('shared').find(i=>i.id===started.id);
    if (job.status==='running' || job.vaultSaving) { await new Promise(r=>setTimeout(r,10)); continue; }
    assert.equal(job.status,'done');
    const [output]=job.outputs;
    assert.ok(output.vaultError);
    h.setMode('ok');
    await h.studio.archive('shared',output.id);
    assert.ok(output.vault?.archivedAt);
    assert.ok(!output.vaultError);
    assert.deepEqual(fs.readFileSync(h.studio.media('shared',output.id).file),PNG);
    return;
  }
  assert.fail('generation timeout');
});

test('Vault references reach Qwen edits, Veo first/last frames and FaceFusion in the selected order',async t=>{
  const video=Buffer.concat([Buffer.from([0,0,0,24]),Buffer.from('ftypmp42'),Buffer.alloc(32)]);
  const fixtures=new Map([['image/png',PNG],['image/jpeg',JPEG],['video/mp4',video]].map(pair=>[crypto.randomUUID(),pair]));
  const origin='https://provider.example.test', submitted=[];
  const imageVaultService={async fetch(url) {
    const [mime,bytes]=fixtures.get(url.split('/').at(-2));
    return new Response(bytes,{headers:{'content-type':mime,'content-length':String(bytes.length)}});
  }};
  const {studio}=setup(t,{imageVaultService,pollMs:1,
    resolveProvider:p=>({type:p.type,model:p.model,key:'fixture',base:origin}),
    fetchImpl:async(url,init)=>{
      assert.ok(url.startsWith(origin+'/'));
      if (init.method==='POST') submitted.push(init.body);
      if (url.endsWith('/images/edits')) return json({data:[{b64_json:PNG.toString('base64')}]});
      if (url.endsWith(':predictLongRunning')) return json({name:'op',done:true,response:{videos:[{uri:origin+'/clip'}]}});
      if (url.endsWith('/clip') || url.endsWith('/v1/swap')) return new Response(video,{headers:{'content-type':'video/mp4','content-length':String(video.length)}});
      throw Error('unexpected request');
    }
  });
  const [first,last,clip]=fixtures.keys();
  const a=await studio.vaultImport('shared',first,'reference');
  const b=await studio.vaultImport('shared',last,'reference');
  const c=await studio.vaultImport('shared',clip,'target');
  const submit=async (type,body)=>{
    const job=await studio.generate('shared',{prompt:'test',provider:{type},...body});
    for (let n=0;n<100;n++) {
      const row=studio.list('shared').find(i=>i.id===job.id);
      if (row.status==='running') { await new Promise(r=>setTimeout(r,10)); continue; }
      assert.equal(row.status,'done',row.error);
      return row;
    }
    assert.fail('generation timeout');
  };
  const edit={kind:'image',model:'qwen-rapid-aio-nsfw-v23'};
  await assert.rejects(submit('openai',{...edit,refIds:[a.id,b.id]}),{status:400});
  await submit('openai',{...edit,refIds:[a.id]});
  assert.deepEqual(Buffer.from(await submitted[0].get('image').arrayBuffer()),PNG);
  const frames={kind:'video',refIds:[a.id,b.id],seconds:5};
  await assert.rejects(submit('gemini',{...frames,model:'veo-3.0-fast-generate-001'}),{status:400});
  const result=await submit('gemini',{...frames,model:'veo-3.1-generate-preview'});
  const {instances:[instance],parameters}=JSON.parse(submitted[1]);
  assert.equal(instance.image.bytesBase64Encoded,PNG.toString('base64'));
  assert.equal(instance.lastFrame.bytesBase64Encoded,JPEG.toString('base64'));
  assert.equal(parameters.durationSeconds,8);
  assert.equal(result.seconds,8);
  await submit('facefusion',{kind:'swap',model:'inswapper_128',faceId:a.id,targetId:c.id,consent:true});
  assert.deepEqual(Buffer.from(await submitted[2].get('source_face').arrayBuffer()),PNG);
  assert.deepEqual(Buffer.from(await submitted[2].get('target_media').arrayBuffer()),video);
});

test('Picker limits use catalog capabilities and adapter-specific media types',async()=>{
  const {vaultInputs}=await import('../public/studio-utils.mjs');
  assert.equal(vaultInputs({kind:'chat'}).max,0);
  assert.ok(vaultInputs({kind:'chat',draft:true}).max>0);
  assert.equal(vaultInputs({kind:'chat',draft:true,model:'text-only'}).max,0);
  assert.equal(vaultInputs({kind:'chat',model:'qwen4-prompt'}).max,0);
  assert.equal(vaultInputs({kind:'chat',model:'custom',meta:{vision:false}}).max,0);
  assert.ok(vaultInputs({kind:'chat',model:'custom-unknown'}).max>0);
  assert.ok(vaultInputs({kind:'chat',model:'qwen3.5-27b'}).max>0);
  assert.ok(vaultInputs({kind:'chat',model:'custom',meta:{supports_image_input:true}}).max>0);
  for (const kind of ['image','video','swap']) assert.ok(vaultInputs({kind,model:'custom-unknown',provider:{type:'openai'}}).max>0);
  assert.equal(vaultInputs({kind:'chat',draft:true,meta:{vision:false}}).max,0);
  assert.equal(vaultInputs({kind:'chat',draft:true,meta:{input_modalities:['text']}}).max,0);
  assert.equal(vaultInputs({kind:'chat',draft:true,provider:{type:'facefusion'}}).max,0);
  assert.equal(vaultInputs({kind:'chat',model:'gpt-4o',meta:{input_modalities:['text']}}).max,0);
  assert.equal(vaultInputs({kind:'chat',model:'custom',meta:{input_modalities:['text','image'],max_images:3},used:1}).max,2);
  assert.equal(vaultInputs({kind:'video',model:'veo-3.1',provider:{type:'gemini'}}).max,2);
  assert.equal(vaultInputs({kind:'image',model:'imagen-4'}).max,0);
  assert.equal(vaultInputs({kind:'image',provider:{gpuEndpoint:true}}).max,1);
  assert.equal(vaultInputs({kind:'video',meta:{supports_image_input:false}}).max,0);
  assert.equal(vaultInputs({kind:'swap',slot:'face',provider:{type:'facefusion'}}).types.includes('video/mp4'),false);
  assert.equal(vaultInputs({kind:'swap',slot:'target',provider:{type:'facefusion'}}).types.includes('video/mp4'),true);
  const hyper = vaultInputs({kind:'swap',slot:'target',provider:{type:'facefusion',baseUrl:'https://pod123-8001.proxy.runpod.net/v1'}});
  assert.equal(hyper.types.includes('video/mp4'),false);
  assert.equal(hyper.maxBytes,8*1024*1024);
  assert.equal(vaultInputs({kind:'swap',slot:'target',provider:{type:'replicate'}}).types.includes('video/mp4'),false);
});

test('Automatic archive runs once for a successful private job, off by default',async t=>{
  const h=setup(t);
  await generated(h.studio);
  assert.equal(h.calls.length,0);
  const started=await h.studio.generate('shared',{kind:'image',model:'gpt-image-1',prompt:'auto archive',vaultSave:{enabled:true}});
  for (let n=0;n<100;n++) {
    const row=h.studio.list('shared').find(i=>i.id===started.id);
    if (row.status==='running' || row.vaultSaving) { await new Promise(r=>setTimeout(r,10)); continue; }
    assert.equal(row.status,'done');
    assert.ok(row.outputs[0].vault.archivedAt);
    assert.equal(h.calls.length,1);
    assert.deepEqual(h.calls[0].init.body,PNG);
    return;
  }
  assert.fail('archive timeout');
});

test('Vault reads retry transient failure once, honor long Retry-After and never replay denied requests or mutations',async t=>{
  let calls=0,status=503;
  const {studio}=setup(t,{imageVaultService:{async fetch(){
    calls++;
    if(status===503 && calls===2)return json({items:[],cursor:null});
    return new Response(null,{status,headers:status===429?{'retry-after':'30'}:{}});
  }}});
  assert.deepEqual((await studio.vaultList('shared')).items,[]);
  assert.equal(calls,2);
  for(status of [401,403,404,409,429,504]){
    calls=0;
    await assert.rejects(studio.vaultList('shared'),e=>{
      if(status===429)assert.equal(e.retryAfter,'30');
      return e.status===([401,403].includes(status)?502:status);
    });
    assert.equal(calls,status===504?2:1);
  }
  calls=0;status=503;
  await assert.rejects(studio.createAlbum('shared','fixture'),{status:503});
  assert.equal(calls,1);
});

test('RunPod Bridge receives exact original Vault reference once during a simulated GPU job',async t=>{
  const id=crypto.randomUUID(),model='qwen-rapid-aio-nsfw-v23';
  let submissions=0;
  const {studio}=setup(t,{pollMs:1,
    imageVaultService:{async fetch(url){
      assert.equal(url, 'https://image-vault.internal/internal/v1/users/'+OWNER+'/images/'+id+'/file');
      return new Response(PNG,{headers:{'content-type':'image/png','content-length':String(PNG.length)}});
    }},
    resolveProvider:()=>({type:'openai',base:'https://fixture.example.test/v1',key:'test',model,gpuEndpoint:true}),
    fetchImpl:async(url,init)=>{
      if(url.endsWith('/capabilities'))return json({object:'bridge.capabilities',protocol:'ai-code-chat.image-jobs.v1',image_jobs:{version:1}});
      if(url.endsWith('/images/jobs')){
        submissions++;
        assert.ok(new Headers(init.headers).get('idempotency-key'));
        assert.deepEqual(Buffer.from(await init.body.get('image').arrayBuffer()),PNG);
        return json({id:'fixture-job',status:'processing'},202);
      }
      if(url.endsWith('/fixture-job'))return json({id:'fixture-job',status:'completed'});
      if(url.endsWith('/result'))return json({data:[{b64_json:JPEG.toString('base64')}]});
      throw Error('unexpected fixture call');
    }
  });
  const ref=await studio.vaultImport('shared',id);
  const job=await studio.generate('shared',{kind:'image',provider:{type:'openai',gpuEndpoint:true},model,prompt:'fixture',requestId:crypto.randomUUID(),refIds:[ref.id]});
  for(let n=0;n<100;n++){
    const row=studio.list('shared').find(item=>item.id===job.id);
    if(row.status!=='running'){assert.equal(row.status,'done',row.error);assert.equal(submissions,1);return;}
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.fail('fixture did not complete');
});

test('Private binding lists and imports from every fixture album across catalog and membership cursors',{skip:!workerFile},async t=>{
  const {studioRequest}=await import(workerFile);
  const bucket=memoryBucket(),env={IMAGE_BUCKET:bucket,VAULT_SERVICE_TOKEN:TOKEN};
  const {studio}=setup(t,{imageVaultService:{fetch:(url,init)=>studioRequest(new Request(url,init),env)}});
  const expected=new Map(),root='users/'+OWNER+'/';
  for(let i=0;i<101;i++){
    const album=crypto.randomUUID(),ids=[];
    await bucket.put(root+'album-index/'+album+'.json','{}',{customMetadata:{name:'test-'+i}});
    for(let n=0;n<(i===0?21:1);n++){
      const id=crypto.randomUUID(),key=root+'images/'+id+'.png';
      await bucket.put(key,PNG,{customMetadata:{mime:'image/png'},httpMetadata:{contentType:'image/png'}});
      await bucket.put(root+'indexes/'+id+'.json',JSON.stringify({key}));
      await bucket.put(root+'album-members/'+album+'/'+id+'.json','{}',{customMetadata:{key}});
      ids.push(id);
    }
    expected.set(album,ids.sort());
  }
  let cursor=null;
  do{
    const page=await studio.vaultAlbums('shared',cursor);
    for(const album of page.items){
      const ids=[];
      let next;
      do{
        const files=await studio.vaultList('shared',next,album.id);
        ids.push(...files.items.map(row=>row.id));
        next=files.cursor;
      }while(next);
      assert.deepEqual(ids.sort(),expected.get(album.id));
      const ref=await studio.vaultImport('shared',ids.at(-1));
      assert.deepEqual(fs.readFileSync(studio.media('shared',ref.id).file),PNG);
      expected.delete(album.id);
    }
    cursor=page.cursor;
  }while(cursor);
  assert.equal(expected.size,0);
});

test('Vault identifies known missing bindings and hides untrusted upstream details',async t=>{
  for(const [error,match] of [
    ['R2 bucket binding is missing',/IMAGE_BUCKET/],
    ['Storage quota binding is missing; writes disabled',/VAULT_QUOTA/],
    ['internal URL with sensitive info',/ไม่พร้อมใช้งานชั่วคราว/]
  ]){
    const {studio}=setup(t,{imageVaultService:{fetch:async()=>Response.json({error},{status:503})}});
    await assert.rejects(studio.createAlbum('shared','fixture'), e=>e.status===503 && match.test(e.message) && !e.message.includes('sensitive'));
  }
});
