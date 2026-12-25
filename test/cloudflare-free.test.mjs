import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { readFile } from 'node:fs/promises';
import { createFreeWorker, pgOptions, classifyDatabaseError } from '../cloudflare/free-worker.mjs';
import { workerConfigurationError } from '../src/runtime/worker-runtime.mjs';

const env={ADMIN_PASSWORD:'a-long-unique-test-password',SESSION_SECRET:'s'.repeat(48),DATABASE_URL:'postgresql://user:pass@public.example/db?sslmode=require'};
const origin='https://app.example';
const request=(path,method='GET',body,cookie='',extra={})=>new Request(origin+path,{method,headers:{origin,'content-type':'application/json',cookie,...extra},body:body===undefined?undefined:JSON.stringify(body)});

test('free deployment has assets and no container bindings; TLS cannot be disabled by URL',async()=>{
 const config=JSON.parse(await readFile(new URL('../wrangler.lite.jsonc',import.meta.url),'utf8'));
 assert.equal(config.main,'cloudflare/free-worker.mjs');
 assert.equal(config.assets.binding,'ASSETS');
 assert.equal(config.containers,undefined);
 assert.equal(config.durable_objects,undefined);
 const options=pgOptions('postgresql://u:p@example.com/db?sslmode=disable&sslrootcert=evil');
 assert.equal(options.ssl.rejectUnauthorized,true);
 assert.equal(options.enableChannelBinding,false);
 assert.ok(config.compatibility_flags.includes('nodejs_compat'));
 assert.ok(config.compatibility_flags.includes('fetch_redirect_error'));
 assert.ok(config.previews&&typeof config.previews==='object','Lite also needs an explicit previews block');
 assert.equal(new URL(options.connectionString).search,'');
 assert.throws(()=>pgOptions('https://example.com'));
});
test('Studio runs on a SQLite-backed Durable Object in production and previews',async()=>{
 const config=JSON.parse(await readFile(new URL('../wrangler.jsonc',import.meta.url),'utf8'));
 for(const env of [config,config.previews]){
  const binding=env.durable_objects.bindings.find(b=>b.name==='STUDIO_SESSIONS');
  assert.equal(binding.class_name,'StudioSession');
  assert.ok(config.migrations.some(m=>m.new_sqlite_classes?.includes(binding.class_name)));
 }
});
test('original Worker preview declares its runtime variables without production secrets',async()=>{
 const config=JSON.parse(await readFile(new URL('../wrangler.jsonc',import.meta.url),'utf8'));
 const vars=config.previews?.vars;
 assert.ok(vars,'wrangler preview requires an explicit previews block');
 for(const name of Object.keys(config.vars))assert.ok(Object.hasOwn(vars,name),'Preview must explicitly declare '+name);
 assert.equal(vars.CLOUDFLARE_WORKER,'1');
 assert.equal(vars.STORAGE_DRIVER,'postgres');
 assert.equal(vars.LOCAL_RUN_ENABLED,'0');
 assert.equal(vars.ALLOW_PRIVATE_URLS,'0');
 for(const [name,value] of Object.entries(vars)){
  assert.equal(typeof value,'string',name);
  assert.ok(value&&!value.includes('<REPLACE_ME>'),name+' needs a usable preview value');
 }
 for(const name of ['ADMIN_PASSWORD','SESSION_SECRET','DATABASE_URL','DATA_KEY'])assert.equal(vars[name],undefined,name+' must be a separately configured Preview secret');
});
test('original Worker validates runtime bindings without leaking secrets or allowing file fallback',()=>{
 const valid={...env,CLOUDFLARE_WORKER:'1',STORAGE_DRIVER:'postgres',LOCAL_RUN_ENABLED:'0'};
 assert.equal(workerConfigurationError(valid),null);
 for(const name of ['DATABASE_URL','SESSION_SECRET','ADMIN_PASSWORD','CLOUDFLARE_WORKER','STORAGE_DRIVER','LOCAL_RUN_ENABLED']){
  const invalid={...valid};delete invalid[name];
  assert.ok(workerConfigurationError(invalid).includes(name));
 }
 for(const invalid of [{DATABASE_URL:'https://secret.example/credential'}, {SESSION_SECRET:' '.repeat(40)}, {ADMIN_PASSWORD:'x'.repeat(257)}, {STORAGE_DRIVER:'file'}, {LOCAL_RUN_ENABLED:'1'}]){
  const error=workerConfigurationError({...valid,...invalid});
  assert.ok(error);assert.doesNotMatch(error,/secret\.example|credential|postgresql:\/\//);
 }
});
test('auth and config fail closed before accessing database',async()=>{
 const worker=createFreeWorker({withDb:()=>{throw Error('unexpected DB');}});
 assert.equal((await worker.fetch(request('/api/settings'),env)).status,401);
 assert.equal((await worker.fetch(request('/api/me'),{})).status,503);
 assert.equal((await worker.fetch(request('/api/auth/admin/login','POST',{password:env.ADMIN_PASSWORD},'',{origin:'https://evil.example'}),env)).status,403);
 assert.equal((await worker.fetch(request('/api/settings','GET',undefined,'cf_free_sid=broken'),env)).status,401);
 assert.equal((await worker.fetch(request('/api/meta/version'),{})).status,200);
});
test('database diagnostic labels distinguish auth, TLS, socket, channel binding and permissions',()=>{
 const cases=[
  [{code:'28P01',message:'secret pg password'},'DB_AUTH'],
  [{code:'42501'},'DB_PERMISSION'],
  [{code:'3D000'},'DB_NAME'],
  [{message:'SASL: Mechanism SCRAM-SHA-256-PLUS requires a certificate'},'DB_CHANNEL_BINDING'],
  [{code:'ERR_TLS_CERT_ALTNAME_INVALID'},'DB_TLS'],
  [{code:'ENOTFOUND'},'DB_NETWORK'],
  [{code:'ETIMEDOUT'},'DB_TIMEOUT'],
  [{code:'53300'},'DB_LIMIT']
 ];
 for(const [error,code] of cases){const result=classifyDatabaseError(error,'connect');assert.equal(result.code,code);assert.doesNotMatch(result.message,/secret pg password/);}
});
test('database failures do not expose credentials',async()=>{
 const worker=createFreeWorker({withDb:async()=>{throw Error(env.DATABASE_URL);}});
 const res=await worker.fetch(request('/api/auth/admin/login','POST',{password:env.ADMIN_PASSWORD}),env);
 assert.equal(res.status,503);
 assert.doesNotMatch(await res.text(),/postgresql:\/\//);
});
test('PostgreSQL integration: password login, encrypted keys, model catalog, chat history, rate limiting', {skip:!process.env.CF_FREE_TEST_DATABASE_URL,timeout:60000},async()=>{
 const withDb=async(_env,fn)=>{const db=new pg.Client({connectionString:process.env.CF_FREE_TEST_DATABASE_URL,ssl:false});try{await db.connect();return await fn(db);}finally{await db.end();}};
 const calls=[];
 const providerFetch=async(url,options)=>{
   calls.push({url,options});
   assert.equal(options.headers.authorization,'Bearer nvapi-test-example-key');
   assert.equal(options.redirect,'error');
   if(url.endsWith('/models'))return Response.json({data:[{id:'nvidia/nemotron-super'},{id:'nvidia/nv-embed'}]});
   assert.match(url,/^https:\/\/integrate\.api\.nvidia\.com\/v1\/chat\/completions$/);
   const body=JSON.parse(options.body);assert.equal(body.model,'nvidia/nemotron-super');
   return Response.json({choices:[{message:{content:'ตัวอย่างคำตอบ AI'}}]});
 };
 const worker=createFreeWorker({withDb,providerFetch});
 const call=(path,method='GET',body,cookie='',extra={})=>worker.fetch(request(path,method,body,cookie,extra),env);
 assert.equal((await call('/api/auth/admin/login','POST',{password:'wrong'})).status,401);
 const login=await call('/api/auth/admin/login','POST',{password:env.ADMIN_PASSWORD});
 assert.equal(login.status,200,await login.clone().text());
 const cookie=login.headers.get('set-cookie').split(';')[0];assert.match(login.headers.get('set-cookie'),/HttpOnly; Secure; SameSite=Strict/);
 assert.equal((await call('/api/settings','GET',undefined,cookie+'x')).status,401);
 const saved=await call('/api/providers','POST',{preset:'nvidia',key:'Bearer nvapi-test-example-key'},cookie);
 assert.equal(saved.status,201,await saved.clone().text());
 const p=await saved.json();assert.equal(p.model,'');assert.equal(p.hasKey,true);assert.equal(calls.length,0);assert.equal(p.key,undefined);
 const catalog=await call('/api/providers/'+p.id+'/models','POST',{},cookie);
 assert.equal(catalog.status,200,await catalog.clone().text());assert.deepEqual((await catalog.json()).models,['nvidia/nemotron-super']);assert.equal(calls.length,1);
 assert.equal((await call('/api/providers/'+p.id,'PATCH',{model:'not-in-catalog'},cookie)).status,400);
 assert.equal((await call('/api/providers/'+p.id,'PATCH',{model:'nvidia/nemotron-super'},cookie)).status,200);
 const st=await call('/api/settings','GET',undefined,cookie);assert.equal(st.status,200);assert.doesNotMatch(await st.text(),/nvapi-test-example-key/);
 const raw=await withDb(env,db=>db.query('select data from cf_free_providers where id=$1',[p.id]));assert.doesNotMatch(raw.rows[0].data,/nvapi-test-example-key/);
 const chat=await call('/api/chat','POST',{providerId:p.id,message:'สวัสดี'},cookie);
 assert.equal(chat.status,200,await chat.clone().text());const c=await chat.json();assert.equal(c.messages[1].content,'ตัวอย่างคำตอบ AI');
 const restored=await call('/api/chats/'+c.id,'GET',undefined,cookie);assert.deepEqual(await restored.json(),c);
 const second=await call('/api/chat','POST',{providerId:p.id,chatId:c.id,message:'ต่อ'},cookie);assert.equal(second.status,200);assert.equal((await second.json()).messages.length,4);
 const list=await call('/api/chats','GET',undefined,cookie);assert.equal((await list.json())[0].id,c.id);
 assert.equal((await call('/api/local/import','POST',{},cookie)).status,501);
 assert.equal((await call('/api/chats/'+c.id,'DELETE',undefined,cookie)).status,200);
 assert.equal((await call('/api/providers/'+p.id,'DELETE',undefined,cookie)).status,200);
 assert.equal((await call('/api/chats/'+c.id,'GET',undefined,cookie)).status,404);
 for(let i=0;i<10;i++){const res=await call('/api/auth/admin/login','POST',{password:'wrong'},'',{'cf-connecting-ip':'203.0.113.5'});assert.equal(res.status,401);}
 assert.equal((await call('/api/auth/admin/login','POST',{password:'wrong'},'',{'cf-connecting-ip':'203.0.113.5'})).status,429);
});
