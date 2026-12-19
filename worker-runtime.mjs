// Shared adapters. Node/AWS execution is unchanged unless CLOUDFLARE_WORKER=1.
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
export const isWorker = process.env.CLOUDFLARE_WORKER === '1' || globalThis.navigator?.userAgent === 'Cloudflare-Workers';
const requests = new AsyncLocalStorage();
const current = () => {
  const scope = requests.getStore();
  if (!scope) throw new Error('Worker request scope unavailable');
  return scope;
};
const storageError = (message, status=503) => Object.assign(new Error(message),{status});
export function scopedCollection(factory) {
  if(!isWorker)return factory();
  const key=Symbol();
  return new Proxy({}, {get(_target,property){
    const scope=current();
    if(!scope.collections.has(key))scope.collections.set(key,factory());
    const collection=scope.collections.get(key),value=collection[property];
    return typeof value==='function'?value.bind(collection):value;
  }});
}
export const scopedMap=()=>scopedCollection(()=>new Map());
export const scopedSet=()=>scopedCollection(()=>new Set());

export function workerPgOptions(raw) {
  let url;
  try{url=new URL(raw);}catch{throw storageError('DATABASE_URL ไม่ใช่ PostgreSQL URL');}
  if(!['postgres:','postgresql:'].includes(url.protocol)||!url.hostname||!url.username||!url.password||url.pathname.length<2)throw storageError('DATABASE_URL ไม่สมบูรณ์');
  // Only local CI with its explicit opt-in may use plaintext on loopback.
  const local=process.env.CF_LOCAL_TEST==='1'&&['127.0.0.1','localhost'].includes(url.hostname)&&url.searchParams.get('sslmode')==='disable';
  url.search='';url.hash='';
  return {connectionString:url.toString(),ssl:local?false:{rejectUnauthorized:true},enableChannelBinding:false,connectionTimeoutMillis:15000,query_timeout:30000};
}
// Return names only; never include secret contents or connection URLs.
export function workerConfigurationError(env) {
  const invalid = [];
  if (typeof env?.DATABASE_URL !== 'string' || !env.DATABASE_URL.trim()) invalid.push('DATABASE_URL');
  else { try { workerPgOptions(env.DATABASE_URL); } catch { invalid.push('DATABASE_URL'); } }
  if (typeof env?.SESSION_SECRET !== 'string' || env.SESSION_SECRET.trim().length < 32) invalid.push('SESSION_SECRET');
  if (typeof env?.ADMIN_PASSWORD !== 'string' || !env.ADMIN_PASSWORD.trim() || env.ADMIN_PASSWORD.length > 256) invalid.push('ADMIN_PASSWORD');
  if (env?.CLOUDFLARE_WORKER !== '1') invalid.push('CLOUDFLARE_WORKER');
  if (env?.STORAGE_DRIVER !== 'postgres') invalid.push('STORAGE_DRIVER');
  if (env?.LOCAL_RUN_ENABLED !== '0') invalid.push('LOCAL_RUN_ENABLED');
  return invalid.length ? 'ตรวจการตั้งค่า Worker: ' + invalid.join(', ') : null;
}
function safeDbError(error){
  if(Number.isInteger(error?.status))return error;
  const code=String(error?.code||''),message=String(error?.message||'');
  const type=code==='28P01'||code==='28000'?'DB_AUTH':code==='42501'?'DB_PERMISSION':code==='3D000'?'DB_NAME':/TLS|SSL|CERT|certificate/i.test(code+' '+message)?'DB_TLS':/timeout|timed out/i.test(message)?'DB_TIMEOUT':'DB_CONNECTION';
  console.warn('Cloudflare PostgreSQL '+type);
  return storageError('เชื่อม/บันทึก PostgreSQL ไม่สำเร็จ ('+type+')');
}
async function connect(url) {
  const {default:pg}=await import('pg');
  const client=new pg.Client(workerPgOptions(url));
  try{await client.connect();return client;}catch(e){await client.end().catch(()=>{});throw safeDbError(e);}
}
export function workerPool(url,schema){
  let initialized=false; // no sockets or pending promises shared across invocations
  async function open(){
    const client=await connect(url);
    try{
      if(!initialized){
        await client.query('begin');
        await client.query('select pg_advisory_xact_lock(7426031)');
        await client.query(schema);
        await client.query('commit');
        initialized=true;
      }
      return client;
    }catch(error){await client.query('rollback').catch(()=>{});await client.end().catch(()=>{});throw safeDbError(error);}
  }
  return {
    async query(sql,params){
      const scope=current();
      // Reuse only a connection that belongs to this invocation.
      if(!scope.database)scope.database=open();
      const client=await scope.database;
      try{return await client.query(sql,params);}catch(error){throw safeDbError(error);}
    },
    async connect(){
      const client=await open();
      return {query:async(sql,params)=>{try{return await client.query(sql,params);}catch(error){throw safeDbError(error);}},release:()=>client.end()};
    }
  };
}
// Preserve original Studio/Manga disk interfaces using bounded request-local
// copies of durable files. Only authenticated owner paths are ever hydrated.
const ROOT='/tmp/ai-code-chat',MAX_BYTES=24*1024*1024,MAX_FILES=512;
const allowedPath=/^(?:studio|manga)\/[a-f0-9]{32}\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/;
const hash=data=>crypto.createHash('sha256').update(data).digest('hex');
function checkedRelative(owner,rel){
  if(typeof rel!=='string'||rel.length>512||!allowedPath.test(rel)||rel.split('/').some(x=>x==='.'||x==='..')||rel.split('/')[1]!==owner)throw storageError('พาธข้อมูล Studio ไม่ถูกต้อง');
  return rel;
}
function readTree(owner){
  const rows=new Map();let bytes=0;
  function walk(dir){
    if(!fs.existsSync(dir))return;
    for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
      const name=path.join(dir,entry.name);
      if(entry.isDirectory()){walk(name);continue;}
      if(!entry.isFile())throw storageError('ไม่รองรับไฟล์ชนิดนี้ใน Studio');
      const rel=checkedRelative(owner,path.relative(ROOT,name));
      const stat=fs.statSync(name);bytes+=stat.size;
      if(bytes>MAX_BYTES||rows.size>=MAX_FILES)throw storageError('คลัง Studio เกินขนาดที่ Worker Free รองรับ; ข้อมูลเดิมไม่ถูกลบ',413);
      rows.set(rel,{data:fs.readFileSync(name)});
    }
  }
  for(const dir of ['studio','manga'])walk(path.join(ROOT,dir,owner));
  return rows;
}
export async function prepareMedia(login,readId){
  if(!isWorker)return;
  const scope=current(),owner=hash(String(login)).slice(0,32);
  if(scope.media){if(scope.media.owner!==owner)throw storageError('ไม่อนุญาตให้เปิดคลังของผู้ใช้อื่น',403);return;}
  const client=await connect(scope.env.DATABASE_URL);
  const session={client,owner,baseline:new Map()};
  scope.media=session;
  try{
    await client.query('begin');
    await client.query('select pg_advisory_xact_lock(7426033)');
    await client.query('create table if not exists cf_original_media_files(owner text not null, path text not null, data bytea not null, primary key(owner,path))');
    await client.query('commit');
    // A preview needs only the owner's metadata and one file. Read both in the same
    // snapshot so concurrent thumbnails never acquire a writer's lock or persist a partial tree.
    let rows;
    if (readId && /^[0-9a-f-]{36}$/.test(readId)) {
      session.readOnly=true;
      const prefix='studio/'+owner+'/';
      rows=(await client.query('select path,data from cf_original_media_files where owner=$1 and (path=$2 or path like $3) and octet_length(data)<=$4',
        [owner,prefix+'state.json',prefix+readId+'.%',MAX_BYTES])).rows;
    } else {
      const lock=await client.query('select pg_try_advisory_lock(7426032,hashtext($1)) as ok',[owner]);
      if(!lock.rows[0]?.ok)throw storageError('คลังภาพกำลังประมวลผลงานเดิม กรุณาลองอีกครั้ง',409);
      const usage=(await client.query('select count(*)::int as files, coalesce(sum(octet_length(data)),0)::bigint as bytes from cf_original_media_files where owner=$1',[owner])).rows[0];
      if(Number(usage.files)>MAX_FILES||Number(usage.bytes)>MAX_BYTES)throw storageError('คลังภาพมีขนาดเกินขีดจำกัด Worker Free; ไม่ได้แก้ไขข้อมูลเดิม',413);
      rows=(await client.query('select path,data from cf_original_media_files where owner=$1',[owner])).rows;
    }
    for(const row of rows){
      const rel=checkedRelative(owner,row.path),dest=path.join(ROOT,rel),data=Buffer.from(row.data);
      fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,data);
      session.baseline.set(rel,hash(data));
    }
    session.ready=true;
  }catch(error){scope.media=undefined;await client.end().catch(()=>{});throw safeDbError(error);}
}
export function afterMediaResponse(fn){(current().completions ||= []).push(fn);}
export async function checkpointMedia(){
  if(!isWorker)return;
  const session=current().media;
  if(!session?.ready || session.readOnly)return;
  const {client,owner}=session,rows=readTree(owner);
  const next=new Map();
  for(const [rel,row] of rows)next.set(rel,hash(row.data));
  try{
    await client.query('begin');
    for(const rel of session.baseline.keys())if(!next.has(rel))await client.query('delete from cf_original_media_files where owner=$1 and path=$2',[owner,rel]);
    for(const [rel,row] of rows)if(session.baseline.get(rel)!==next.get(rel))await client.query('insert into cf_original_media_files(owner,path,data) values($1,$2,$3) on conflict(owner,path) do update set data=excluded.data',[owner,rel,row.data]);
    await client.query('commit');session.baseline=next;
  }catch(error){await client.query('rollback').catch(()=>{});throw safeDbError(error);}
}
export async function workerRequest(run,env=process.env){
  const scope={collections:new Map(),env};
  return requests.run(scope,async()=>{
    let response,streaming=false;
    try{
      response=await run();
      if(scope.media?.ready){
        // Original Studio/Manga handlers finish before we commit file changes.
        // Buffer only these bounded responses; coding NDJSON stays streaming.
        const bytes=await response.arrayBuffer();
        if(response.status<400)for(const fn of scope.completions||[])await fn();
        await checkpointMedia();
        return new Response(bytes.byteLength?bytes:null,{status:response.status,statusText:response.statusText,headers:response.headers});
      }
      // Stream response and close request-owned SQL connection only on end/cancel.
      if(response.body){
        const reader=response.body.getReader();
        const cleanup=async()=>{if(scope.database){const db=await scope.database.catch(()=>null);await db?.end().catch(()=>{});scope.database=undefined;}};
        const body=new ReadableStream({async pull(controller){try{const r=await reader.read();if(r.done){controller.close();await cleanup();}else controller.enqueue(r.value);}catch(e){controller.error(e);await cleanup();}},async cancel(reason){try{await reader.cancel(reason);}finally{await cleanup();}}});
        streaming=true;
        return new Response(body,{status:response.status,statusText:response.statusText,headers:response.headers});
      }
      return response;
    }catch(error){
      console.warn('Cloudflare original backend request failed');
      return Response.json({error:Number.isInteger(error?.status)?error.message:'Worker Backend ไม่พร้อม ตรวจ DATABASE_URL และ Observability'},{status:Number.isInteger(error?.status)&&error.status>=400&&error.status<600?error.status:503,headers:{'Cache-Control':'no-store'}});
    }finally{
      if(scope.media){await scope.media.client.end().catch(()=>{});}
      if(scope.database&&!streaming){const db=await scope.database.catch(()=>null);await db?.end().catch(()=>{});scope.database=undefined;}
    }
  });
}
export async function durableLoginThrottle(url,ip){
  const client=await connect(url);
  try{
    await client.query('create table if not exists cf_original_login_limits(id text primary key,bucket bigint not null,attempts integer not null)');
    const bucket=Math.floor(Date.now()/60000);
    for(const [id,limit] of [['global',40],[ip,10]]){
      const r=await client.query('insert into cf_original_login_limits(id,bucket,attempts) values($1,$2,1) on conflict(id) do update set attempts=case when cf_original_login_limits.bucket=excluded.bucket then cf_original_login_limits.attempts+1 else 1 end,bucket=excluded.bucket returning attempts',[id,bucket]);
      if(Number(r.rows[0].attempts)>limit)return false;
    }
    return true;
  }catch(error){throw safeDbError(error);}finally{await client.end().catch(()=>{});}
}
