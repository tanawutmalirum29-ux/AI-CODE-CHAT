// The model only listens locally. No public tunnel or incoming connection is needed.
import { createServer } from 'node:http';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { Agent, EnvHttpProxyAgent } from 'undici';
import ipaddr from 'ipaddr.js';
import QRCode from 'qrcode';
import { bundledChat } from './mali.mjs';

process.umask(0o077);
const env = process.env;
const root = resolve(env.AICC_AI_HOME || homedir()+'/.aicc-ai');
mkdirSync(root,{recursive:true,mode:0o700});
const port = Number(env.AICC_AI_PORT || 3000);
const local = 'http://127.0.0.1:'+port;
const secret = () => randomBytes(32).toString('base64url');
const sha = value => createHash('sha256').update(value).digest();
const equal = (a,b) => timingSafeEqual(sha(a || ''),sha(b || ''));
const put = (file,data) => {
  writeFileSync(root+'/'+file+'.tmp',data,{mode:0o600,flush:true});
  renameSync(root+'/'+file+'.tmp',root+'/'+file);
};
if (!existsSync(root+'/server.key')) put('server.key',secret());
const master = readFileSync(root+'/server.key','utf8').trim();
if (!/^[\w-]{43}$/.test(master)) throw Error('Invalid server.key');
const auth = key => ({authorization:'Bearer '+key});
const deviceFor = origin => createHmac('sha256',master).update('aicc2:'+origin).digest('base64url');
const isPublic = address => ipaddr.parse(address).range() === 'unicast';
function endpoint(raw,site=false) {
  const url = new URL(raw);
  const loopback = url.hostname === '127.0.0.1';
  if (url.username || url.password || url.search || url.hash || site && url.pathname !== '/' ||
      !(url.protocol === 'https:' || loopback && url.protocol === 'http:') ||
      !loopback && (url.hostname.startsWith('[') || isIP(url.hostname) && !isPublic(url.hostname)))
    throw Error('ใช้ HTTPS หรือ HTTP ที่ 127.0.0.1 เท่านั้น');
  return url.href.replace(/\/+$/,'');
}
// Check the addresses used by the socket on every connection, including retries.
// Neither the site nor an upstream can supply a replacement endpoint via redirect.
const direct = new Agent({connect:{lookup(host,options,done) {
  lookup(host,options,(error,result,family)=>{
    if (error) return done(error);
    const addresses = Array.isArray(result) ? result.map(item=>item.address) : [result];
    if (!addresses.length || addresses.some(a=>!isPublic(a))) return done(Error('Non-public address'));
    done(null,result,family);
  });
}}});
const proxy = new EnvHttpProxyAgent();
const send = (url,options) => fetch(url,{...options, redirect:'error',
  dispatcher: (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy) ? proxy : direct});
const sites = env.AICC_SITE ? [endpoint(env.AICC_SITE,true)] :
  ['https://ai-code-chat-android.tanawutmalirum29.workers.dev','https://ai-code-chat.tanawutmalirum29.workers.dev'];
const stateFile = root+'/sites.json';
const sitesActive = new Map(existsSync(stateFile)
  ? Object.entries(JSON.parse(readFileSync(stateFile,'utf8'))).filter(([site,key])=>sites.includes(site) && /^[\w-]{43}$/.test(key)) : []);
const polls = new Map();
const saveSites = () => put('sites.json',JSON.stringify(Object.fromEntries(sitesActive)));
const upstream = endpoint(env.AICC_UPSTREAM || 'http://127.0.0.1:19190/v1');
const upstreamKey = env.AICC_UPSTREAM ? (env.AICC_UPSTREAM_KEY || '') : readFileSync(root+'/llama.key','utf8').trim();
const upstreamHeaders = upstreamKey ? auth(upstreamKey) : {};
const name = env.AICC_AI_NAME || (env.AICC_UPSTREAM ? 'AI Server' : 'มะลิ');
const file = root+'/AICC2.png';
let offer, timer;
function invalidate() {
  clearTimeout(timer);
  offer = null;
  if (existsSync(file)) unlinkSync(file);
}
async function renew() {
  const expiry = Math.floor(Date.now()/1000)+600;
  const code = 'AICC2:'+expiry+':'+secret();
  const png = await QRCode.toBuffer(code,{scale:12,margin:4,errorCorrectionLevel:'M'});
  const terminal = await QRCode.toString(code,{type:'terminal',small:true,errorCorrectionLevel:'M'});
  invalidate();
  put('AICC2.png',png);
  offer = {code, expiry};
  timer = setTimeout(invalidate,expiry*1000-Date.now());
  console.log('สแกน QR เชื่อมต่อ AI · ใช้ครั้งเดียวก่อน '+new Date(expiry*1000).toISOString());
  console.log(terminal+'\nQR PNG '+file+'\nสร้างใหม่ด้วย '+(existsSync(root+'/aicc-ai') ? root+'/aicc-ai' : 'node ai-server/server.mjs')+' --renew');
}
async function models() {
  const r = await send(upstream+'/models',{headers:upstreamHeaders,signal:AbortSignal.timeout(8000)});
  if (!r.ok) throw Error('GET /v1/models HTTP '+r.status);
  const body = await r.json();
  const data = (Array.isArray(body.data) ? body.data : []).slice(0,1000).flatMap(row=>{
    const id = row?.id;
    if (typeof id !== 'string' || !/^[\w./:+@-]{1,160}$/.test(id) || upstreamKey && id.includes(upstreamKey) ||
      row.kind && row.kind !== 'chat' || /(?:embedding|rerank|whisper|dall-e|^tts-|moderation)/i.test(id) ||
      env.AICC_CHAT_MODEL && id !== env.AICC_CHAT_MODEL) return [];
    const entry = {id,object:'model',kind:'chat',owned_by:'aicc'};
    for (const key of ['context_length','runtime_context_length','max_output_tokens','max_input_tokens','context_window']) {
      const n=row[key] ?? (key==='context_length' ? row.meta?.n_ctx_train : null);
      if (Number.isSafeInteger(n) && n>0) entry[key]=n;
    }
    return [entry];
  }).slice(0,200);
  if (!data.length) throw Error('ไม่พบโมเดลแชท');
  if (!env.AICC_UPSTREAM) {
    try {
      const props=await send('http://127.0.0.1:19190/props',{headers:upstreamHeaders,signal:AbortSignal.timeout(2000)});
      const runtime=(await props.json()).default_generation_settings?.n_ctx;
      if (props.ok && Number.isSafeInteger(runtime) && runtime>0) data[0].runtime_context_length=runtime;
    } catch { /* Older llama-server builds may not expose /props. */ }
  }
  return {object:'list',data};
}

async function serve(req,res) {
  res.setHeader('Cache-Control','private, no-store');
  res.setHeader('Content-Type','application/json');
  const json = (status,data) => {res.writeHead(status);res.end(JSON.stringify(data));};
  if (req.headers.host !== new URL(local).host || req.headers.origin) return json(403,{error:'Forbidden'});
  const authorization = req.headers.authorization || '';
  if (req.method === 'POST' && req.url === '/v1/pair') {
    const site = req.headers['x-aicc-site'];
    if (!sites.includes(site) || !offer || Date.now() >= offer.expiry*1000 ||
        !equal(authorization,'Pair '+offer.code)) return json(410,{error:'Expired or invalid'});
    // Consume synchronously before any network or disk wait. Restart also
    // invalidates pending offers while preserving already paired identities.
    invalidate();
    const key = secret();
    sitesActive.set(site,key);
    polls.get(site)?.abort();
    saveSites();
    return json(200,{key,device:deviceFor(site),name});
  }
  const admin = equal(authorization,'Bearer '+master);
  if (!admin && ![...sitesActive.values()].some(key=>equal(authorization,'Bearer '+key)))
    return json(401,{error:'Unauthorized'});
  if (req.method === 'POST' && req.url === '/v1/renew' && admin) {
    await renew();
    return json(200,{ok:true});
  }
  if (req.method === 'GET' && req.url === '/health') {
    const catalog = await models();
    return json(200,{status:'ok',models:catalog.data.length});
  }
  if (req.method === 'GET' && req.url === '/v1/models') return json(200,await models());
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return json(404,{error:'Not found'});
  const chunks = [];
  let size = 0;
  for await (const part of req) {
    if ((size+=part.length)>16*1024*1024) return json(413,{error:'Too large'});
    chunks.push(part);
  }
  const body = JSON.parse(Buffer.concat(chunks));
  if (!Array.isArray(body.messages) || !body.messages.length) return json(400,{error:'Invalid messages'});
  const catalog = (await models()).data;
  const {model,messages} = env.AICC_UPSTREAM ? body : bundledChat(body,catalog,name);
  if (!catalog.some(row=>row.id===model))
    return json(400,{error:'Unknown chat model or invalid messages'});
  // Never proxy arbitrary extensions (web hooks, remote URLs, file loaders)
  // or request headers from a queue message to the model host.
  const input = {messages,model,stream:body.stream===true};
  for (const key of ['tools','tool_choice','max_tokens','temperature','top_p','stop','stream_options'])
    if (body[key] !== undefined) input[key] = body[key];
  for (const message of input.messages) {
    if (typeof message?.content === 'string' || message?.content == null) continue;
    if (!Array.isArray(message.content) || message.content.some(p=>
      !(p?.type==='text' && typeof p.text==='string' ||
        p?.type==='image_url' && /^data:image\/(png|jpeg|webp);base64,[a-z\d+/=]+$/i.test(p.image_url?.url) ||
        p?.type==='video_url' && /^data:video\/(mp4|webm);base64,[a-z\d+/=]+$/i.test(p.video_url?.url))))
      return json(400,{error:'Remote media disabled'});
  }
  const ac = new AbortController();
  res.once('close',()=>ac.abort());
  const result = await send(upstream+'/chat/completions',{method:'POST',
    body:JSON.stringify(input), headers:{...upstreamHeaders,'content-type':'application/json'},signal:ac.signal});
  if (!result.ok || !result.body) {
    await result.body?.cancel();
    return json(502,{error:'AI provider HTTP '+result.status});
  }
  res.writeHead(200,{'content-type':input.stream?'text/event-stream':'application/json'});
  await pipeline(Readable.fromWeb(result.body),res);
}

const localCall = (path,opts={}) => fetch(local+path,{redirect:'error',...opts});
if (process.argv.includes('--renew')) {
  const result = await localCall('/v1/renew',{method:'POST',headers:auth(master)});
  if (!result.ok) throw Error('Renew failed');
  console.log('QR PNG '+file+' · QR ใหม่อยู่ใน Terminal ที่รัน AI Server');
  process.exit(0);
}
const server = createServer((req,res)=>serve(req,res).catch(()=>{
  if (res.headersSent) return res.destroy();
  res.writeHead(502); res.end('{"error":"AI Server unavailable"}');
}));
await new Promise((done,reject)=>server.once('error',reject).listen(port,'127.0.0.1',done));
const health = await localCall('/health',{headers:auth(master)});
if (!health.ok) throw Error('ตรวจ /v1/models ของโมเดลและสิทธิ์ upstream ก่อนเริ่มใหม่');
console.log(name+' · '+local+'/v1 · '+(await health.json()).models+' โมเดล');
console.log('เว็บที่อนุญาต '+sites.join(' / '));
await renew();

async function post(site,authorization,body,signal) {
  const response = await send(site+'/api/ai/worker',{method:'POST',
    headers:{authorization,'content-type':'application/json'},body:JSON.stringify(body),
    signal:signal ? AbortSignal.any([signal,AbortSignal.timeout(35000)]) : AbortSignal.timeout(35000)});
  if (!response.ok) { await response.body?.cancel(); throw Error('HTTP '+response.status); }
  return response.status === 204 ? null : response.json();
}
async function execute(site,authorization,job) {
  if (!/^[a-f0-9-]{36}$/.test(job.id)) return;
  let seq = 0;
  const reply = (chunk,done,error=false) => post(site,authorization,{action:'reply',id:job.id,seq:seq++,chunk,done,error});
  const ac = new AbortController();
  try {
    if (authorization.startsWith('Pair ')) {
      if (job.kind!=='pair' || !offer || !equal(job.payload?.code,offer.code)) throw Error();
      const r = await localCall('/v1/pair',{method:'POST',headers:{authorization:'Pair '+offer.code,'x-aicc-site':site}});
      if (!r.ok) throw Error();
      await reply(await r.text(),true);
      console.log('ยืนยัน QR กับ '+site+' แล้ว');
      return;
    }
    const headers = {authorization,'content-type':'application/json'};
    if (job.kind==='models') {
      const r = await localCall('/v1/models',{headers,signal:ac.signal});
      if (!r.ok) throw Error();
      await reply(await r.text(),true);
      return;
    }
    if (job.kind !== 'chat' || job.payload?.stream !== true) throw Error();
    const r = await localCall('/v1/chat/completions',{method:'POST',headers,body:JSON.stringify(job.payload),signal:ac.signal});
    if (!r.ok) throw Error();
    const decoder = new TextDecoder();
    let buffer = '', last = 0;
    for await (const chunk of r.body) {
      buffer += decoder.decode(chunk,{stream:true});
      while (buffer.length >= 24000 || buffer && Date.now()-last >= 350) {
        let cut = Math.min(24000,buffer.length);
        if (/[\uD800-\uDBFF]/.test(buffer[cut-1])) cut--;
        await reply(buffer.slice(0,cut),false);
        buffer = buffer.slice(cut);
        last = Date.now();
      }
    }
    await reply(buffer+decoder.decode(),true);
  } catch {
    await reply('',true,true).catch(()=>{});
  } finally { ac.abort(); }
}

async function run(site, pairing) {
  let failures = 0, busy = 0;
  for (;;) {
    if (pairing ? !offer : !sitesActive.has(site) || busy>=2) { await sleep(500); continue; }
    const authorization = pairing ? 'Pair '+sha(site+'\n'+offer.code).toString('base64url') : 'Bearer '+sitesActive.get(site);
    const pending = new AbortController();
    if (!pairing) polls.set(site,pending);
    try {
      const start = Date.now();
      const job = await post(site,authorization,{action:'poll'},pending.signal);
      if (pending.signal.aborted) continue;
      if (failures) console.log('กลับมาเชื่อมต่อเว็บได้แล้ว '+site);
      failures = 0;
      if (job?.kind === 'revoke' && authorization === 'Bearer '+sitesActive.get(site)) {
        sitesActive.delete(site);
        saveSites();
        console.log('ตัดการเชื่อมต่อ '+site+' แล้ว');
      } else if (job) {
        busy++;
        void execute(site,authorization,job).finally(()=>{busy--;});
      } else if (Date.now()-start < 2500) await sleep(pairing ? 2500 : 4000);
    } catch {
      if (pending.signal.aborted) continue;
      if (!failures) console.log('รอเว็บรองรับ AICC2 หรือเครือข่ายกลับมา '+site);
      await sleep(Math.min(10000,1500*2**Math.min(failures++,3)));
    } finally { if (!pairing) polls.delete(site); }
  }
}
for (const site of sites) { void run(site,true); void run(site,false); }
