import pg from 'pg';
import crypto from 'node:crypto';
import { createDataCrypto } from '../src/runtime/data-crypto.js';
import { passwordMatches } from '../src/runtime/password-auth.js';
import { normalizeNvidiaKey, isNvidiaKey, rankNvidiaModels } from '../src/providers/provider-utils.js';

const PRESETS = Object.freeze({
  nvidia: { name:'NVIDIA NIM', base:'https://integrate.api.nvidia.com/v1', type:'openai' },
  kob: { name:'Kob AI', base:'https://kob-ai.dev/v1', type:'openai' },
  openai: { name:'OpenAI', base:'https://api.openai.com/v1', type:'openai' },
  openrouter: { name:'OpenRouter', base:'https://openrouter.ai/api/v1', type:'openai' },
  deepseek: { name:'DeepSeek', base:'https://api.deepseek.com/v1', type:'openai' },
  groq: { name:'Groq', base:'https://api.groq.com/openai/v1', type:'openai' },
  mistral: { name:'Mistral', base:'https://api.mistral.ai/v1', type:'openai' },
  xai: { name:'xAI', base:'https://api.x.ai/v1', type:'openai' },
  anthropic: { name:'Claude', base:'https://api.anthropic.com/v1', type:'anthropic' },
  gemini: { name:'Gemini', base:'https://generativelanguage.googleapis.com/v1beta', type:'gemini' },
  huggingface: { name:'Hugging Face', base:'https://router.huggingface.co/v1', type:'openai' }
});
const own = (obj,key) => Object.hasOwn(obj,key);
const uid = value => typeof value==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const fail = (status,message) => Object.assign(new Error(message),{status});
const reply = (data,status=200,headers={}) => Response.json(data,{status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...headers}});
const hmac = (secret,value) => crypto.createHmac('sha256',secret).update(value).digest('base64url');
const equal = (a,b) => typeof a==='string' && typeof b==='string' && a.length===b.length && crypto.timingSafeEqual(Buffer.from(a),Buffer.from(b));
const cookieName='cf_free_sid';
const cookie=(token,age)=>cookieName+'='+token+'; Path=/; Max-Age='+age+'; HttpOnly; Secure; SameSite=Strict';
const sessionVersion=env=>hmac(env.SESSION_SECRET,'cf-free-password-v1:'+env.ADMIN_PASSWORD);
function issueSession(env) {
  const payload=Buffer.from(JSON.stringify({v:sessionVersion(env),exp:Date.now()+28800000})).toString('base64url');
  return payload+'.'+hmac(env.SESSION_SECRET,payload);
}
function signedIn(request,env) {
  try {
    const token=(request.headers.get('cookie')||'').split(';').map(s=>s.trim()).find(s=>s.startsWith(cookieName+'='))?.slice(cookieName.length+1)||'';
    if(token.length>1024)return false;
    const [payload,sig,extra]=token.split('.');
    if(extra!==undefined||!payload||!equal(sig,hmac(env.SESSION_SECRET,payload)))return false;
    const data=JSON.parse(Buffer.from(payload,'base64url').toString('utf8'));
    return Number.isSafeInteger(data.exp)&&data.exp>Date.now()&&equal(data.v,sessionVersion(env));
  }catch{return false;}
}
function checkConfig(env){
  if(typeof env.ADMIN_PASSWORD!=='string'||!env.ADMIN_PASSWORD.trim()||env.ADMIN_PASSWORD.length>256||typeof env.SESSION_SECRET!=='string'||env.SESSION_SECRET.trim().length<32||!env.DATABASE_URL)throw fail(503,'ตั้ง ADMIN_PASSWORD, SESSION_SECRET และ DATABASE_URL ใน Worker Secrets ก่อน');
}
export function pgOptions(value){
  let url;
  try{url=new URL(value);}catch{throw fail(503,'DATABASE_URL ไม่ใช่ PostgreSQL connection string');}
  if(!['postgres:','postgresql:'].includes(url.protocol)||!url.hostname||!url.username||!url.password||url.pathname.length<2)throw fail(503,'DATABASE_URL ไม่สมบูรณ์');
  // Workers pg-cloudflare sockets do not implement getPeerCertificate(), which SCRAM-SHA-256-PLUS requires.
  // Use ordinary SCRAM-SHA-256 over certificate-verified TLS; never disable TLS verification.
  // Do not let URL query parameters override certificate verification.
  url.search='';url.hash='';
  return {connectionString:url.toString(),ssl:{rejectUnauthorized:true},enableChannelBinding:false,connectionTimeoutMillis:12000,query_timeout:15000};
}
export function classifyDatabaseError(error,stage='query'){
  // Classify internally; never serialize raw messages, details, SQL or connection strings.
  const code=String(error?.code||'').toUpperCase(), msg=String(error?.message||'');
  if(code==='28P01'||code==='28000'||/password authentication failed|authentication failed|invalid password/i.test(msg))return {code:'DB_AUTH',message:'ฐานข้อมูลปฏิเสธชื่อผู้ใช้หรือรหัสผ่าน ตรวจ URL จากหน้า Connect ของฐานข้อมูล'};
  if(code==='3D000')return {code:'DB_NAME',message:'ไม่พบชื่อฐานข้อมูลใน DATABASE_URL ตรวจชื่อ database ในหน้า Connect'};
  if(code==='42501'||/permission denied|insufficient privilege/i.test(msg))return {code:'DB_PERMISSION',message:'บัญชีฐานข้อมูลไม่มีสิทธิ์สร้างหรืออ่านเขียนตาราง ใช้ connection string ของ role เจ้าของฐานข้อมูล'};
  if(code==='42P01')return {code:'DB_SCHEMA',message:'ยังไม่พบตารางของระบบ กรุณาออกจากระบบและล็อกอินใหม่เพื่อสร้างตาราง'};
  if(/channel binding|SCRAM-SHA-256-PLUS|getPeerCertificate|SASL.*certificate/i.test(msg))return {code:'DB_CHANNEL_BINDING',message:'ไดรเวอร์ฐานข้อมูลไม่รองรับ channel binding ตรวจ endpoint และใช้ PostgreSQL URL ที่รองรับ SCRAM-SHA-256 ผ่าน TLS'};
  if(/CERT|TLS|SSL/.test(code)||/certificate|TLS handshake|SSL connection|startTls/i.test(msg))return {code:'DB_TLS',message:'ตรวจสอบ TLS certificate ของฐานข้อมูลไม่ผ่าน ใช้ URL สาธารณะที่มีใบรับรองถูกต้อง'};
  if(['ENOTFOUND','EAI_AGAIN','EHOSTUNREACH','ENETUNREACH','ECONNREFUSED','ECONNRESET','EPIPE'].includes(code)||/socket|network|connection refused|connection terminated|cannot connect|DNS|address.*prohibited|TCP/i.test(msg))return {code:'DB_NETWORK',message:'Worker เชื่อมฐานข้อมูลไม่ได้ ตรวจ host, port, การอนุญาตการเชื่อมต่อภายนอก และสถานะฐานข้อมูล'};
  if(['ETIMEDOUT','57014'].includes(code)||/timed? ?out|timeout/i.test(msg))return {code:'DB_TIMEOUT',message:'ฐานข้อมูลตอบช้าเกินกำหนด ตรวจว่า database เปิดใช้งานอยู่และลองอีกครั้ง'};
  if(['53300','53400','57P03','53100','53200'].includes(code)||/quota|too many connections|compute.*suspend/i.test(msg))return {code:'DB_LIMIT',message:'ฐานข้อมูลยังไม่พร้อมหรือเกินโควตา ตรวจสถานะและการใช้งานในหน้าผู้ให้บริการ'};
  return {code:stage==='connect'?'DB_CONNECT':'DB_QUERY',message:stage==='connect'?'เชื่อม PostgreSQL ไม่สำเร็จ ตรวจ DATABASE_URL และสถานะฐานข้อมูล':'ทำรายการในฐานข้อมูลไม่สำเร็จ ตรวจสิทธิ์และโควตาฐานข้อมูล'};
}
function databaseFailure(error,stage){
  if(Number.isInteger(error?.status)&&error.status>=400&&error.status<=599)return error;
  const detail=classifyDatabaseError(error,stage);
  // Only allowlisted error labels and stage go into Cloudflare logs.
  console.warn('PostgreSQL '+detail.code+' ('+stage+')');
  return Object.assign(fail(503,detail.message),{publicCode:detail.code});
}
async function withPostgres(env,fn){
  const options=pgOptions(env.DATABASE_URL);
  let db,stage='connect';
  // Connections belong to this invocation only. No cross-request sockets or global pool.
  try{db=new pg.Client(options);await db.connect();stage='query';return await fn(db);}
  catch(error){throw databaseFailure(error,stage);}
  finally{if(db)await db.end().catch(()=>{});}
}
async function initialize(db){
  await db.query('begin');
  try{
    await db.query('select pg_advisory_xact_lock(7426019)');
    await db.query('create table if not exists cf_free_providers(id text primary key, data text not null, updated bigint not null); create table if not exists cf_free_chats(id text primary key, title text not null, data text not null, updated bigint not null); create table if not exists cf_free_login_limits(id text primary key, bucket bigint not null, attempts integer not null)');
    await db.query('commit');
  }catch(e){await db.query('rollback').catch(()=>{});throw e;}
}
async function loginAllowed(db,request,env){
  const bucket=Math.floor(Date.now()/60000),ip=hmac(env.SESSION_SECRET,'login-ip:'+ (request.headers.get('cf-connecting-ip')||'unknown'));
  for(const [id,max] of [['global',60],[ip,10]]){
    const r=await db.query('insert into cf_free_login_limits(id,bucket,attempts) values($1,$2,1) on conflict(id) do update set attempts=case when cf_free_login_limits.bucket=excluded.bucket then cf_free_login_limits.attempts+1 else 1 end,bucket=excluded.bucket returning attempts',[id,bucket]);
    if(Number(r.rows[0].attempts)>max)return false;
  }
  return true;
}
async function readJson(request,max=65536){
  const length=Number(request.headers.get('content-length'));
  if(length>max)throw fail(413,'ข้อมูลใหญ่เกินขนาดที่รองรับ');
  if(!request.body)throw fail(400,'ไม่พบข้อมูล JSON');
  const reader=request.body.getReader(),decoder=new TextDecoder();let total=0,text='';
  try{
    while(true){const {value,done}=await reader.read();if(done)break;total+=value.byteLength;if(total>max){await reader.cancel();throw fail(413,'ข้อมูลใหญ่เกินขนาดที่รองรับ');}text+=decoder.decode(value,{stream:true});}
    text+=decoder.decode();
    try{const data=JSON.parse(text);if(!data||typeof data!=='object'||Array.isArray(data))throw Error();return data;}catch{throw fail(400,'JSON ไม่ถูกต้อง');}
  }finally{reader.releaseLock();}
}
function safeProvider(p){return {id:p.id,preset:p.preset,name:PRESETS[p.preset]?.name||'Provider',model:p.model||'',models:p.models||[],hasKey:!!p.key};}
function codec(env){return createDataCrypto({sessionSecret:env.SESSION_SECRET.trim(),dataKey:env.DATA_KEY||''});}
function unpack(env,row){try{return JSON.parse(codec(env).unseal(row.data));}catch{throw fail(503,'ถอดรหัสข้อมูลไม่ได้ ตรวจสอบ SESSION_SECRET / DATA_KEY เดิม');}}
async function getProvider(db,env,id){
  if(!uid(id))throw fail(400,'Provider ID ไม่ถูกต้อง');
  const row=(await db.query('select data from cf_free_providers where id=$1',[id])).rows[0];
  if(!row)throw fail(404,'ไม่พบ Provider');
  return {row,p:unpack(env,row)};
}
function headersFor(p){
  const spec=PRESETS[p.preset];
  if(!spec)throw fail(400,'Provider ไม่รองรับ');
  if(spec.type==='anthropic')return {'x-api-key':p.key,'anthropic-version':'2023-06-01','content-type':'application/json'};
  if(spec.type==='gemini')return {'x-goog-api-key':p.key,'content-type':'application/json'};
  return {authorization:'Bearer '+p.key,'content-type':'application/json'};
}
async function callProvider(providerFetch,p,route,body){
  const spec=PRESETS[p.preset];
  if(!spec)throw fail(400,'Provider ไม่รองรับ');
  let response;
  try{response=await providerFetch(spec.base+route,{method:body?'POST':'GET',headers:headersFor(p),body:body?JSON.stringify(body):undefined,redirect:'error',signal:AbortSignal.timeout(120000)});}
  catch{throw fail(502,'เชื่อมต่อ AI Provider ไม่สำเร็จ หรือหมดเวลารอ');}
  if(!response.ok){await response.body?.cancel().catch(()=>{});throw fail(502,'AI Provider ตอบ HTTP '+response.status+' — ตรวจสอบคีย์ สิทธิ์โมเดล และเครดิต');}
  try{return await readJson(response,2*1024*1024);}catch{throw fail(502,'ข้อมูลตอบกลับจาก AI Provider ไม่ถูกต้องหรือมีขนาดใหญ่เกินไป');}
}
async function listModels(providerFetch,p){
  const spec=PRESETS[p.preset];
  const data=await callProvider(providerFetch,p,spec.type==='gemini'?'/models?pageSize=1000':spec.type==='anthropic'?'/models?limit=1000':'/models');
  const rows=spec.type==='gemini'?(data.models||[]).filter(x=>Array.isArray(x.supportedGenerationMethods)&&x.supportedGenerationMethods.includes('generateContent')):data.data||[];
  let models=[...new Set(rows.map(x=>String(x.id||x.name||'').replace(/^models\//,'')).filter(x=>x.length>0&&x.length<=160&&/^[a-zA-Z0-9._:/@-]+$/.test(x)))].slice(0,1000);
  if(p.preset==='nvidia')models=rankNvidiaModels(models);
  else models=models.filter(x=>!/embed|moderation|whisper|tts|rerank|dall-e|image-generation|imagen|veo/i.test(x));
  if(!models.length)throw fail(422,'ไม่พบโมเดลแชทในรายการของคีย์นี้');
  return models;
}
async function complete(providerFetch,p,messages,system){
  const spec=PRESETS[p.preset];let data;
  if(spec.type==='gemini'){
    data=await callProvider(providerFetch,p,'/models/'+encodeURIComponent(p.model)+':generateContent',{contents:messages.map(m=>({role:m.role==='assistant'?'model':'user',parts:[{text:m.content}]})),...(system?{systemInstruction:{parts:[{text:system}]}}:{}),generationConfig:{maxOutputTokens:4096}});
    return (data.candidates?.[0]?.content?.parts||[]).filter(x=>!x.thought).map(x=>x.text||'').join('');
  }
  if(spec.type==='anthropic'){
    data=await callProvider(providerFetch,p,'/messages',{model:p.model,max_tokens:4096,...(system?{system}:{}),messages});
    return (data.content||[]).filter(x=>x.type==='text').map(x=>x.text||'').join('');
  }
  data=await callProvider(providerFetch,p,'/chat/completions',{model:p.model,messages:system?[{role:'system',content:system},...messages]:messages,max_tokens:4096,stream:false});
  return typeof data.choices?.[0]?.message?.content==='string'?data.choices[0].message.content:'';
}
export function createFreeWorker({withDb=withPostgres,providerFetch=fetch}={}){
  return {async fetch(request,env){
    const url=new URL(request.url),path=url.pathname,method=request.method;
    if(!path.startsWith('/api/')){
      if(['/admin','/admin/','/admin/coding','/admin/coding/'].includes(path))return env.ASSETS.fetch(new Request(new URL('/',url),request));
      if(path.startsWith('/admin/'))return new Response('Cloudflare Free: Studio / Manga / Workspace ยังไม่รองรับ',{status:501});
      return env.ASSETS.fetch(request);
    }
    try{
      if(path==='/api/meta/version'&&method==='GET')return reply({mode:'cloudflare-free',storage:'postgresql',features:['chat','coding-text','models','password-login']});
      checkConfig(env);
      const origin=request.headers.get('origin');
      if(request.headers.get('sec-fetch-site')==='cross-site'||(origin&&origin!==url.origin)||(!['GET','HEAD'].includes(method)&&origin!==url.origin))throw fail(403,'คำขอข้ามเว็บไซต์ถูกปฏิเสธ');
      if(path==='/api/me'&&method==='GET')return reply({loggedIn:signedIn(request,env),configured:true,totpRequired:false});
      if(['/api/auth/admin/login','/api/auth/password'].includes(path)&&method==='POST'){
        const b=await readJson(request,4096);
        const result=await withDb(env,async db=>{
          await initialize(db);
          if(!await loginAllowed(db,request,env))return 'rate';
          if(!passwordMatches(b.password,env.ADMIN_PASSWORD))return 'invalid';
          await db.query('delete from cf_free_login_limits where bucket<$1',[Math.floor(Date.now()/60000)-1440]);
          return 'ok';
        });
        if(result==='rate')return reply({error:'ลองรหัสผ่านถี่เกินไป กรุณารอ 1 นาที'},429,{'Retry-After':'60'});
        if(result==='invalid')return reply({error:'รหัสผ่านไม่ถูกต้อง'},401);
        return reply({ok:true},200,{'Set-Cookie':cookie(issueSession(env),28800)});
      }
      if(path==='/api/auth/logout'&&method==='POST')return reply({ok:true},200,{'Set-Cookie':cookie('',0)});
      if(!signedIn(request,env))throw fail(401,'กรุณาเข้าสู่ระบบ');
      if(path==='/api/settings'&&method==='GET'){
        return await withDb(env,async db=>reply({providers:(await db.query('select data from cf_free_providers order by updated desc limit 50')).rows.map(r=>safeProvider(unpack(env,r))),presets:Object.entries(PRESETS).map(([id,p])=>({id,name:p.name}))}));
      }
      if(path==='/api/providers'&&method==='POST'){
        const b=await readJson(request,8192),preset=b.preset;
        if(typeof preset!=='string'||!own(PRESETS,preset))throw fail(400,'เลือก Provider ที่รองรับ');
        const key=typeof b.key==='string'?normalizeNvidiaKey(b.key):'';
        if(key.length<8||key.length>4096||/\s/.test(key)||(preset==='nvidia'&&!isNvidiaKey(key)))throw fail(400,'API Key ไม่ถูกต้อง');
        const p={id:crypto.randomUUID(),preset,key,model:'',models:[]};
        await withDb(env,async db=>{
          await db.query('begin');
          try{await db.query('select pg_advisory_xact_lock(7426020)');
            if(Number((await db.query('select count(*) from cf_free_providers')).rows[0].count)>=50)throw fail(409,'บันทึกได้สูงสุด 50 Providers');
            await db.query('insert into cf_free_providers(id,data,updated) values($1,$2,$3)',[p.id,codec(env).seal(JSON.stringify(p)),Date.now()]);
            await db.query('commit');
          }catch(e){await db.query('rollback').catch(()=>{});throw e;}
        });
        return reply(safeProvider(p),201);
      }
      const providerRoute=/^\/api\/providers\/([^/]+)(\/models)?$/.exec(path);
      if(providerRoute){
        const [,id,modelsPath]=providerRoute;
        if(!modelsPath&&method==='DELETE'){
          if(!uid(id))throw fail(400,'Provider ID ไม่ถูกต้อง');
          await withDb(env,db=>db.query('delete from cf_free_providers where id=$1',[id]));return reply({ok:true});
        }
        if((modelsPath&&method==='POST')||(!modelsPath&&method==='PATCH')){
          const {row,p}=await withDb(env,db=>getProvider(db,env,id));
          if(modelsPath){p.models=await listModels(providerFetch,p);if(!p.models.includes(p.model))p.model='';}
          else{const b=await readJson(request,4096);if(!p.models.includes(b.model))throw fail(400,'เลือกโมเดลจากรายการที่โหลดก่อน');p.model=b.model;}
          const result=await withDb(env,db=>db.query('update cf_free_providers set data=$1,updated=$2 where id=$3 and data=$4',[codec(env).seal(JSON.stringify(p)),Date.now(),id,row.data]));
          if(result.rowCount!==1)throw fail(409,'Provider ถูกแก้ไขพร้อมกัน กรุณาโหลดใหม่');
          return reply(safeProvider(p));
        }
      }
      if(path==='/api/chats'&&method==='GET')return await withDb(env,async db=>reply((await db.query('select id,title,updated from cf_free_chats order by updated desc limit 100')).rows));
      const chatRoute=/^\/api\/chats\/([^/]+)$/.exec(path);
      if(chatRoute&&uid(chatRoute[1])){
        const id=chatRoute[1];
        if(method==='GET')return await withDb(env,async db=>{const row=(await db.query('select data from cf_free_chats where id=$1',[id])).rows[0];if(!row)throw fail(404,'ไม่พบแชท');return reply(unpack(env,row));});
        if(method==='DELETE'){await withDb(env,db=>db.query('delete from cf_free_chats where id=$1',[id]));return reply({ok:true});}
      }
      if(path==='/api/chat'&&method==='POST'){
        const b=await readJson(request),message=typeof b.message==='string'?b.message.trim():'',system=typeof b.system==='string'?b.system.slice(0,4000):'';
        if(!message||message.length>16000)throw fail(400,'ข้อความต้องมี 1–16000 ตัวอักษร');
        if(b.chatId&&!uid(b.chatId))throw fail(400,'Chat ID ไม่ถูกต้อง');
        const {p,old}=await withDb(env,async db=>({p:(await getProvider(db,env,b.providerId)).p,old:b.chatId?(await db.query('select data from cf_free_chats where id=$1',[b.chatId])).rows[0]:null}));
        if(b.chatId&&!old)throw fail(404,'ไม่พบแชท');
        if(!p.model||!p.models.includes(p.model))throw fail(400,'โหลดและเลือกโมเดลก่อนส่งข้อความ');
        const chat=old?unpack(env,old):{id:crypto.randomUUID(),title:message.slice(0,80),messages:[]};
        if(chat.messages.length>=100||JSON.stringify(chat.messages).length>250000)throw fail(409,'แชทนี้เต็มแล้ว กรุณาเริ่มแชทใหม่');
        const input=[...chat.messages,{role:'user',content:message}];
        const context=[];let size=0;
        for(let i=input.length-1;i>=0&&context.length<40;i--){size+=input[i].content.length;if(size>60000)break;context.unshift(input[i]);}
        while(context[0]?.role==='assistant')context.shift();
        const output=await complete(providerFetch,p,context,system);
        if(!output)throw fail(502,'โมเดลไม่ส่งข้อความตอบกลับ');
        if(output.length>100000)throw fail(502,'คำตอบยาวเกินขนาดที่รองรับ');
        chat.messages=[...input,{role:'assistant',content:output}];chat.updated=Date.now();
        const encrypted=codec(env).seal(JSON.stringify(chat));
        const result=await withDb(env,db=>old?db.query('update cf_free_chats set data=$1,updated=$2 where id=$3 and data=$4',[encrypted,chat.updated,chat.id,old.data]):db.query('insert into cf_free_chats(id,title,data,updated) values($1,$2,$3,$4)',[chat.id,chat.title,encrypted,chat.updated]));
        if(result.rowCount!==1)throw fail(409,'แชทเปลี่ยนระหว่างประมวลผล กรุณาโหลดใหม่ ไม่ส่งซ้ำอัตโนมัติ');
        return reply(chat);
      }
      return reply({error:'API นี้ยังไม่รองรับ Cloudflare Free'},501);
    }catch(error){
      // Never return raw database errors, connection strings, or provider response bodies.
      if(Number.isInteger(error?.status)&&error.status>=400&&error.status<=599)return reply({error:error.message,...(error.publicCode?{code:error.publicCode}:{})},error.status);
      const detail=classifyDatabaseError(error);
      console.warn('PostgreSQL '+detail.code+' (request)');
      return reply({error:detail.message,code:detail.code},503);
    }
  }};
}
export default createFreeWorker();
