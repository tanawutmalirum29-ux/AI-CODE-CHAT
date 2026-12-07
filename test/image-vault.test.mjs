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
  const entries = new Map();
  return {
    entries,
    async put(key, value, opts = {}) {
      const bytes = typeof value === 'string' ? Buffer.from(value) : Buffer.from(value);
      if (opts.sha256) assert.deepEqual(crypto.createHash('sha256').update(bytes).digest(),Buffer.from(opts.sha256));
      entries.set(key,{key,bytes,size:bytes.length,uploaded:new Date(),customMetadata:opts.customMetadata,httpMetadata:opts.httpMetadata,httpEtag:'"test"',writeHttpMetadata(headers){headers.set('content-type',opts.httpMetadata.contentType);}});
    },
    async head(key) { return entries.get(key) || null; },
    async get(key) { const o=entries.get(key);return o?{...o,body:o.bytes,json:async()=>JSON.parse(o.bytes.toString())}:null; },
    async list({prefix="",limit=1000}) { return {objects:[...entries.values()].filter(o=>o.key.startsWith(prefix)).sort((a,b)=>a.key.localeCompare(b.key)).slice(0,limit),truncated:false}; },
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
  h.routes.get('get /api/studio/media/:id')({login:'shared',params:{id:up.id},query:{}},res);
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
