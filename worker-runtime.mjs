// Shared adapters. Node/AWS execution is unchanged unless CLOUDFLARE_WORKER=1.
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { existingUpload, uploadResult } from './studio-upload.mjs';
export const isWorker = process.env.CLOUDFLARE_WORKER === '1' || globalThis.navigator?.userAgent === 'Cloudflare-Workers';
const requests = new AsyncLocalStorage();
const current = () => {
  const scope = requests.getStore();
  if (!scope) throw new Error('Worker request scope unavailable');
  return scope;
};
export class MediaStorageError extends Error {
  constructor(message,status=503){super(message);this.status=status;}
}
const storageError = (message, status) => new MediaStorageError(message,status);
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
  return Object.assign(storageError('เชื่อม/บันทึก PostgreSQL ไม่สำเร็จ ('+type+')'),{code:type,retryable:['DB_TIMEOUT','DB_CONNECTION'].includes(type)});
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
// A connection may be a transaction-pooled PostgreSQL endpoint. A session lock
// can outlive client.end() there. Queue writers briefly and release on transaction
// end, even if the invocation disappears. Keep the original key for rolling deploys.
async function beginMediaWrite(client,owner){
  await client.query('begin');
  await client.query("set local lock_timeout = '2500ms'");
  try {
    await client.query('select pg_advisory_xact_lock(7426032,hashtext($1))',[owner]);
  } catch(error) {
    if(error.code!=='55P03')throw error;
    console.warn('STUDIO_MEDIA_BUSY');
    throw Object.assign(storageError('Studio กำลังบันทึกข้อมูลอีกคำขอ กรุณารอสักครู่แล้วลองอีกครั้ง',409),{code:'STUDIO_MEDIA_BUSY'});
  }
}
let mediaSchemaReady=false;
async function mediaClient(){
  const client=await connect(current().env.DATABASE_URL);
  try{
    if(!mediaSchemaReady){
      await client.query('begin');
      await client.query('select pg_advisory_xact_lock(7426033)');
      await client.query('create table if not exists cf_original_media_files(owner text not null, path text not null, data bytea not null, primary key(owner,path))');
      await client.query('commit');
      mediaSchemaReady=true;
    }
    return client;
  }catch(error){await client.end().catch(()=>{});throw safeDbError(error);}
}

async function studioSnapshot(client,login,owner,key){
    const {rows}=await client.query('select path,octet_length(data) as size,case when path=$2 then data end as metadata from cf_original_media_files where owner=$1 limit $3',[owner,key,MAX_FILES+1]);
    const sizes=new Map(rows.map(r=>[r.path,r.size]));
    const used=rows.reduce((n,r)=>n+r.size,0);
    if(used>MAX_BYTES||rows.length>MAX_FILES)throw storageError('คลัง Studio เกินขนาดที่ Worker รองรับ ข้อมูลเดิมยังอยู่ครบ',413);
    const raw=rows.find(r=>r.path===key)?.metadata;
    let state;
    try{
      state=raw ? JSON.parse(raw.toString('utf8')) : {ownerLogin:login,items:[],uploads:[]};
      if((state.ownerLogin && state.ownerLogin!==login)||!Array.isArray(state.uploads)||!Array.isArray(state.items))throw new Error();
    }catch{throw storageError('อ่านสถานะ Studio ไม่ได้ จึงไม่ได้บันทึกภาพ',503);}
    return {state,sizes,used:used-(sizes.get(key)||0),files:rows.length-Number(sizes.has(key))};
}

async function insertUpload(client,owner,key,snapshot,record,path,bytes){
  const {state,files,used}=snapshot;
  state.uploads.push(record);
  const metadata=Buffer.from(JSON.stringify(state));
  if(files+2>MAX_FILES||used+bytes.length+metadata.length>MAX_BYTES){
    throw Object.assign(storageError('พื้นที่ Studio บน Worker ไม่พอ (รวมสูงสุด 24 MiB หรือ 512 ไฟล์) ข้อมูลเดิมยังอยู่ครบ',413),{code:'STUDIO_STORAGE_LIMIT'});
  }
  await client.query('insert into cf_original_media_files(owner,path,data) values($1,$2,$3)',[owner,path,bytes]);
  await client.query('insert into cf_original_media_files(owner,path,data) values($1,$2,$3) on conflict(owner,path) do update set data=excluded.data',[owner,key,metadata]);
}

// A private device upload only appends one file and updates state.json. Never
// materialize or sweep the rest of the owner's Studio/Manga library here.
export async function workerStudioUpload(login,record,extension,bytes){
  const owner=hash(String(login)).slice(0,32),prefix='studio/'+owner+'/',key=prefix+'state.json';
  const shared=mediaSchemaReady && current().database;
  const client=shared ? await shared : await mediaClient();
  try{
    await beginMediaWrite(client,owner);
    const snapshot=await studioSnapshot(client,login,owner,key);
    const previous=existingUpload(snapshot.state,record);
    const saved=previous || {...record,id:crypto.randomUUID(),createdAt:Date.now()};
    const path=prefix+saved.id+'.'+extension;
    if(previous){
      if(snapshot.sizes.get(path)!==record.size)throw storageError('ไม่พบไฟล์อัปโหลดเดิมครบถ้วน กรุณาเลือกไฟล์ใหม่',409);
    }else{
      await insertUpload(client,owner,key,snapshot,saved,path,bytes);
    }
    await client.query('commit');
    return uploadResult(saved);
  }catch(error){
    await client.query('rollback').catch(()=>{});
    throw safeDbError(error);
  }finally{if(!shared)await client.end().catch(()=>{});}
}

// Inspect only the owner's Studio state and file lengths. Never hydrate, sweep
// or checkpoint a partial tree. Recheck under the writer lock after the download
// so concurrent imports of the same revision converge on a single local ID.
export async function workerVaultImport(login,source,extension,download,verify,signal){
  const owner=hash(String(login)).slice(0,32),prefix='studio/'+owner+'/',key=prefix+'state.json';
  async function snapshot(client){
    const data=await studioSnapshot(client,login,owner,key);
    const {state,sizes}=data;
    const previous=state.uploads.findLast(row=>row.vaultSource===source && row.vaultRevision && !row.isPublic && !row.isPublicUpload &&
      extension[row.mime] && sizes.get(prefix+row.id+'.'+extension[row.mime])===row.size);
    return {...data,previous};
  }
  let client;
  try{
    // API auth normally already opened a request-local connection.
    const db=current().database && await current().database;
    if(!db || !mediaSchemaReady)client=await mediaClient();
    const {previous}=await snapshot(client||db);
    if(client){await client.end();client=null;}
    if(previous && await verify(previous))return uploadResult(previous);
    const {bytes,mime,size,revision}=await download();
    signal?.throwIfAborted();
    client=await mediaClient();
    await beginMediaWrite(client,owner);
    const data=await snapshot(client),currentCopy=data.previous;
    signal?.throwIfAborted();
    if(revision && currentCopy?.vaultRevision===revision && currentCopy.mime===mime && currentCopy.size===size){
      await client.query('commit');
      return uploadResult(currentCopy);
    }
    const id=crypto.randomUUID(),name='cloud-'+source+'.'+extension[mime];
    const saved={id,mime,size,name};
    await insertUpload(client,owner,key,data,{...saved,createdAt:Date.now(),vaultSource:source,vaultRevision:revision},prefix+id+'.'+extension[mime],bytes);
    signal?.throwIfAborted();
    await client.query('commit');
    return saved;
  }catch(error){
    if(client)await client.query('rollback').catch(()=>{});
    if(signal?.aborted)throw storageError('ยกเลิกการนำเข้าภาพแล้ว',499);
    throw safeDbError(error);
  }finally{await client?.end().catch(()=>{});}
}

export async function prepareMedia(login,readId,{listing=false}={}){
  if(!isWorker)return;
  const scope=current(),owner=hash(String(login)).slice(0,32);
  if(scope.media){if(scope.media.owner!==owner)throw storageError('ไม่อนุญาตให้เปิดคลังของผู้ใช้อื่น',403);return;}
  const client=await mediaClient();
  const session={client,owner,baseline:new Map()};
  scope.media=session;
  try{
    // A preview needs only the owner's metadata and one file. Read both in the same
    // snapshot so concurrent thumbnails never acquire a writer's lock or persist a partial tree.
    let rows;
    // An established private library with no pending recovery can be listed
    // from one snapshot. Initialization and GPU polling still use the writer.
    if(listing){
      const stateRows=(await client.query('select path,data from cf_original_media_files where owner=$1 and path=$2 and octet_length(data)<=$3',
        [owner,'studio/'+owner+'/state.json',MAX_BYTES])).rows;
      if(stateRows.length){
        const state=JSON.parse(stateRows[0].data.toString('utf8'));
        if(state.threads?.length && !state.items.some(i=>i.status==='running'||i.isPublic) && !state.uploads.some(u=>u.isPublicUpload)){
          session.readOnly=true;
          rows=stateRows;
        }
      }
    }
    if (readId && /^[0-9a-f-]{36}$/.test(readId)) {
      session.readOnly=true;
      const prefix='studio/'+owner+'/';
      rows=(await client.query('select path,data from cf_original_media_files where owner=$1 and (path=$2 or path like $3) and octet_length(data)<=$4',
        [owner,prefix+'state.json',prefix+readId+'.%',MAX_BYTES])).rows;
    } else if(!rows) {
      await beginMediaWrite(client,owner);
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
export async function checkpointMedia(final=false){
  if(!isWorker)return;
  const session=current().media;
  if(!session?.ready || session.readOnly)return;
  const {owner}=session,rows=readTree(owner);
  const next=new Map();
  for(const [rel,row] of rows)next.set(rel,hash(row.data));
  // The writer transaction owns the guard through the entire invocation.
  // Intermediate GPU checkpoints must be durable before calling the provider;
  // commit those on a separate request-owned connection without dropping the guard.
  let client=session.client;
  if(!final){
    try{await session.client.query('select 1');}catch(error){throw safeDbError(error);}
    client=session.checkpointClient ||= await connect(current().env.DATABASE_URL);
  }
  try{
    if(!final)await client.query('begin');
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
        await checkpointMedia(true);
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
      const details = error instanceof MediaStorageError ? {code:error.code, retryable:error.retryable} : {};
      return Response.json({error:Number.isInteger(error?.status)?error.message:'Worker Backend ไม่พร้อม ตรวจ DATABASE_URL และ Observability',...details},{status:Number.isInteger(error?.status)&&error.status>=400&&error.status<600?error.status:503,headers:{'Cache-Control':'no-store'}});
    }finally{
      if(scope.media){
        await scope.media.checkpointClient?.end().catch(()=>{});
        await scope.media.client.end().catch(()=>{});
      }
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
