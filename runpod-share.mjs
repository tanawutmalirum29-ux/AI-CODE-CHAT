// A separate pool for volunteered inference. No settings, private jobs, tools or upstream credentials.
import {duoModes,needsFocus,validFocusInput} from './duo-focus-input.mjs';
import {createHash, randomUUID} from 'node:crypto';
import express from 'express';
import {shareProfiles, shareKinds} from './public/share-profiles.mjs';
import {checkSharePrompt} from './share-prompt-policy.mjs';

const MiB = 1024 * 1024;
const base = '/api/runpod/share';
const hash = value => createHash('sha256').update(value).digest('hex');
function fail(status, message) {
  throw Object.assign(new Error(message), {shareStatus:status});
}
function checkedInput(body) {
  if (body?.allowExternal !== true) fail(400,'ต้องอนุญาตให้ส่งงานนี้ให้เครื่องภายนอก');
  const {kind, prompt, images = [], profile = ''} = body;
  const turn=body.maliTurn===true, reference=body.useReference===true;
  const custom=body.mode!==undefined || body.review!==undefined;
  if (custom && (!turn || !duoModes.includes(body.mode) || typeof body.review!=='boolean'))
    fail(400,'ตรวจโหมดของมะลิและการตรวจภาพ');
  if (!validFocusInput(body,reference)) fail(400,'ตรวจภาพครอป Mask และคำยืนยันก่อนส่งงาน');
  if (turn && (profile!=='duo' || kind!=='image'))
    fail(400,'โหมดภาพของมะลิต้องใช้ชุด duo');
  if (reference && !turn && (profile!=='image' || kind!=='image')) fail(400,'ภาพอ้างอิงต้องใช้พู่กัน');
  if (kind==='image' && body.image!==undefined) fail(400,'ตรวจรูปแบบภาพอ้างอิง');
  if (!shareKinds.has(kind) || (profile !== '' && !shareProfiles.has(profile)) ||
      typeof prompt !== 'string' || prompt.length > 6000 || !Array.isArray(images) ||
      images.length !== (kind === 'swap' ? 2 : kind === 'vision' || reference ? 1 : 0))
    fail(400,'ตรวจประเภทงาน ข้อความ และจำนวนภาพ');
  if (kind === 'swap' && body.faceConsent !== true) fail(400,'ต้องได้รับอนุญาตจากบุคคลในภาพ');
  if (kind !== 'swap' && !checkSharePrompt(prompt).allowed) fail(400,'ตรวจข้อความสำหรับงานที่แบ่งปัน');
  for (const image of images) {
    if (typeof image !== 'string' || image.length > 1400000 || !/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(image))
      fail(400,'ใช้ภาพ JPEG ขนาดไม่เกิน 1 MB');
  }
  return {kind, profile, prompt:kind === 'swap' ? '' : prompt.trim(), images, faceConsent:kind === 'swap',
    ...(body.mode==='inpaint' && {mask:body.mask,fictionalAdultOnly:true}),
    ...(custom && {mode:body.mode,review:body.review}), ...(turn ? {maliTurn:true} : {}), ...(reference ? {useReference:true} : {})};
}

const chatStages=new Set(['queued','loading','loaded','processing','waiting_first','generating','continuing','stalled','recovering','ready','releasing','resizing']);
const paintStages=new Set(['queued','planning','expanding','releasing','loading_model','encoding','processing','decoding','saving','reviewing']);
function paintResult(bytes,turn) {
  // The header is from an untrusted peer. Never pass arbitrary fields through.
  const end=bytes.subarray(0,32769).indexOf(10);
  if(end<1) return;
  try {
    const {expanded,report,reply}=JSON.parse(bytes.toString('utf8',0,end));
    if(reply!==undefined) {
      if(turn && end+1===bytes.length && expanded===undefined && report===undefined &&
         typeof reply==='string' && reply.trim() && reply.length<=6000) return {meta:{reply}};
      return;
    }
    if(typeof expanded!=='string' || !expanded.trim() || expanded.length>8400 ||
       (report!==null && (typeof report!=='string' || !report.trim() || report.length>6000))) return;
    return {meta:{expanded,report},image:bytes.subarray(end+1)};
  } catch {}
}

function resultType(kind, bytes) {
  if (['chat','code','vision'].includes(kind)) {
    if (!bytes.length || bytes.length > 128*1024) return;
    try { if (new TextDecoder('utf-8',{fatal:true}).decode(bytes).trim()) return 'text/plain'; } catch {}
  } else if (kind === 'video') {
    if (bytes.length > 12 && bytes.toString('hex',4,8) === '66747970') return 'video/mp4';
    if (bytes.toString('hex',0,4) === '1a45dfa3') return 'video/webm';
  } else {
    if (bytes.toString('hex',0,8) === '89504e470d0a1a0a') return 'image/png';
    if (bytes.toString('hex',0,3) === 'ffd8ff') return 'image/jpeg';
    if (bytes.toString('hex',0,4)==='52494646' && bytes.toString('hex',8,12)==='57454250') return 'image/webp';
  }
}

// One in-memory instance in Node or one dedicated StudioSession Durable Object across all Cloudflare PoPs.
// Workers initiate every connection. Only one delivery per job, including after a lost HTTP response.
export function createSharePool({now = Date.now, longPoll = 22000} = {}) {
  const peers = new Map(), jobs = new Map(), blocked = new Map(), joins = new Map();
  const uploads = new Set();
  let sequence = 0;
  function finish(job, status) {
    const peer = peers.get(job.owner);
    if (peer?.job === job.id) peer.job = null;
    job.input = null;
    job.status = status;
    job.expires = now()+300000;
  }
  function drop(peer, reason) {
    if (peer.job) finish(jobs.get(peer.job), 'failed');
    peers.delete(peer.key);
    peer.wake?.({action:reason});
  }
  function clean() {
    const time = now();
    for (const [key,until] of blocked) if (time >= until) blocked.delete(key);
    for (const [key,item] of joins) if (time >= item.until) joins.delete(key);
    for (const peer of peers.values()) if (time - peer.seen >= 60000) drop(peer,'expired');
    for (const job of jobs.values()) {
      if (time < job.expires) continue;
      if (job.status==='pending' || job.status==='running') finish(job,'failed');
      else jobs.delete(job.id);
    }
  }
  const inputSize=input=>input.images.reduce((n,x)=>n+x.length,input.mask?.length || 0);
  function buffered() {
    let n=0;
    for (const job of jobs.values()) n += job.bytes?.length || (job.input ? inputSize(job.input) : 0);
    return n;
  }
  function peerFor(key) {
    clean();
    if (blocked.has(key)) fail(403,'หยุดแชร์แล้ว');
    const peer = peers.get(key);
    if (!peer) fail(410,'หมดเวลาเชื่อมต่อ');
    return peer;
  }
  function active(key,id) {
    const peer = peerFor(key), job = jobs.get(id);
    if (!job || !id || peer.job !== id || job.owner !== key || job.status !== 'running')
      fail(409,'งานหมดอายุหรือไม่ตรงกับผู้รับ');
    return job;
  }
  function take(peer) {
    const job = jobs.get(peer.job);
    if (!job || job.status !== 'pending') fail(409,'ยังประมวลผลงานอยู่');
    const input = job.input;
    job.input = null;
    job.status = 'running';
    job.expires = now()+30*60000;
    return {action:'run', id:job.id, ...input};
  }
  return {
    worker(key, ip, body, signal) {
      if (body?.action === 'join') {
        clean();
        if (blocked.has(key)) fail(403,'หยุดแชร์แล้ว');
        if (body.consent !== true || !shareProfiles.has(body.profile)) fail(400,'ต้องเลือกแชร์ชุดที่รองรับ');
        const old=peers.get(key);
        if (old) {
          if (old.profile !== body.profile) fail(409,'ชุดไม่ตรงกัน');
          return {action:'joined', id:old.id};
        }
        if (peers.size >= 64 || joins.size >= 512) fail(503,'คิวเชื่อมต่อเต็ม');
        const rate=joins.get(ip) || {count:0,until:now()+60000};
        if (++rate.count > 12) fail(429,'รอก่อนเชื่อมต่อใหม่');
        joins.set(ip,rate);
        const id=randomUUID();
        peers.set(key,{key,id,profile:body.profile,chatJobs:body.chatJobs===true,paintOptions:body.profile==='duo' && body.paintOptions===true,maliTurn:body.profile==='duo' && body.maliTurn===true,
          duoFocus:body.profile==='duo' && body.duoFocus===true,
          imageEdit:body.profile==='image' && body.imageEdit===true,seen:now(),order:0,job:null});
        return {action:'joined',id};
      }
      const peer = peerFor(key);
      if (body?.action === 'leave') { drop(peer,'stop'); return {action:'stop'}; }
      if (body?.action === 'beat' || body?.action === 'fail') {
        const job = active(key,body.id);
        peer.seen = now();
        if (job.cancelRequested && body.action==='beat') return {action:'cancel'};
        if ((job.paint && paintStages.has(body.stage)) || (job.chat && chatStages.has(body.stage))) job.stage=body.stage;
        if (body.action==='fail') finish(job,job.cancelRequested && body.cancelled===true?'cancelled':'failed');
        return {action:'ok'};
      }
      if (body?.action !== 'poll') fail(400,'คำขอไม่ถูกต้อง');
      if (peer.wake || signal?.aborted) fail(409,'มีคำขอค้างอยู่');
      peer.seen = now();
      if (peer.job) return take(peer);
      return new Promise(resolve=>{
        const timer=setTimeout(()=>wake({action:'wait'}),longPoll);
        const cancel=()=>wake({action:'wait'});
        function wake(value) {
          clearTimeout(timer);
          signal?.removeEventListener('abort',cancel);
          delete peer.wake;
          resolve(value);
        }
        peer.wake=wake;
        signal?.addEventListener('abort',cancel,{once:true});
      });
    },
    startUpload(key,id) {
      const job=active(key,id);
      if (uploads.has(id)) fail(409,'กำลังส่งผลลัพธ์อยู่');
      if (uploads.size>=3) fail(429,'มีการอัปโหลดพร้อมกันมากเกินไป');
      uploads.add(id);
      return {text:['chat','code','vision'].includes(job.kind),release:()=>uploads.delete(id)};
    },
    result(key,id,bytes) {
      const job=active(key,id);
      if (job.paint && Buffer.isBuffer(bytes)) {
        const result=paintResult(bytes,job.maliTurn);
        bytes=result?.image;
        job.meta=result?.meta;
        if(job.meta?.reply) {
          finish(job,'done');
          return {action:'ok'};
        }
      }
      const type=Buffer.isBuffer(bytes) && resultType(job.kind,bytes);
      if (!type || bytes.length > 8*MiB || buffered()+bytes.length > 20*MiB) {
        finish(job,'failed');
        fail(422,'รูปแบบหรือขนาดผลลัพธ์ไม่ถูกต้อง');
      }
      job.type=type;
      job.bytes=bytes;
      finish(job,'done');
      return {action:'ok'};
    },
    list() {
      clean();
      return [...peers.values()].map(({id,profile,job,seen,maliTurn,paintOptions,duoFocus,imageEdit})=>({
        id,profile,busy:!!job,ago:Math.floor((now()-seen)/1000),
        ...(duoFocus && {duoFocus}),...(paintOptions && {paintOptions}),...(maliTurn && {maliTurn}),...(imageEdit && {imageEdit})
      }));
    },
    revoke(id) {
      clean();
      const peer=[...peers.values()].find(p=>p.id===id);
      if (!peer) fail(404,'ไม่พบเครื่องนี้');
      if (blocked.size>=512) blocked.delete(blocked.keys().next().value);
      blocked.set(peer.key,now()+3600000);
      drop(peer,'stop');
    },
    submit(body) {
      clean();
      const input=checkedInput(body);
      if (jobs.size>=64 || buffered()+inputSize(input)>20*MiB)
        fail(429,'มีงานสะสมมากเกินไป ลองใหม่ภายหลัง');
      const peer=[...peers.values()].filter(p=>!p.job && (!input.profile || p.profile===input.profile)
        && (!input.maliTurn || p.maliTurn) && (!input.mode || p.paintOptions)
        && (!needsFocus(input.mode) || p.duoFocus)
        && (!input.useReference || input.maliTurn || p.imageEdit)
        && shareProfiles.get(p.profile).slice(1).includes(input.kind)).sort((a,b)=>a.order-b.order)[0];
      if (!peer && input.maliTurn) fail(409,'ไม่มีเครื่องว่างที่รองรับโหมดภาพของมะลิ ตรวจคิวหรืออัปเดตชุด duo บน Pod');
      if (!peer && input.useReference) fail(409,'ยังไม่มีพู่กันที่ว่างและรับภาพแนบได้ ใช้ QR จับคู่ Pod หรือเปิดชุด image รุ่นล่าสุด');
      if (!peer) fail(409,'ไม่มีเครื่องว่างที่รองรับงานนี้');
      const id=randomUUID();
      peer.order=++sequence;
      peer.job=id;
      jobs.set(id,{id,owner:peer.key,chat:['chat','code','vision'].includes(input.kind),paint:peer.profile==='duo' && input.kind==='image',maliTurn:input.maliTurn,
        kind:input.kind,input,status:'pending',expires:now()+45000});
      if (peer.wake) peer.wake(take(peer));
      return {id,peer:peer.id,profile:peer.profile};
    },
    cancel(id) {
      clean();
      const job=jobs.get(id);
      if(!job) fail(404,'ไม่พบงาน');
      if(job.status==='running' && !(job.chat ? peers.get(job.owner)?.chatJobs : peers.get(job.owner)?.paintOptions))
        fail(409,'Pod รุ่นนี้ไม่รองรับการหยุดงาน');
      if(job.status==='pending') finish(job,'cancelled');
      else if(job.status==='running') {
        job.cancelRequested=true;
        job.stage='cleanup_pending';
      }
      return {status:job.status};
    },
    read(id) {
      clean();
      const job=jobs.get(id);
      if (!job) fail(404,'งานหมดอายุหรือการเชื่อมต่อถูกรีเซ็ต');
      return {status:job.status,bytes:job.bytes,type:job.type,
        ...(job.chat && job.stage ? {stage:job.stage} : {}),
        ...(job.paint ? {stage:job.stage,...(job.status==='done' && job.meta)} : {})};
    }
  };
}

function handle(fn) {
  return async (req,res)=>{
    try { await fn(req,res); }
    catch(e) { if (!res.headersSent) res.status(e.shareStatus || 503).json({error:e.shareStatus ? e.message : 'บริการแชร์ไม่พร้อม'}); }
  };
}

export function registerShareWorker(app,pool) {
  function authorize(req,res,next) {
    const auth=req.get('authorization') || '';
    if (req.get('origin') || req.get('cookie') || !/^Bearer [A-Za-z0-9_-]{43}$/.test(auth)) return res.sendStatus(401);
    req.shareKey=hash(auth);
    next();
  }
  app.post(base+'/worker',authorize,express.json({limit:'1kb',inflate:false}),handle(async(req,res)=>{
    const aborted=new AbortController();
    res.once('close',()=>aborted.abort());
    res.json(await pool().worker(req.shareKey,hash(req.ip || 'unknown'),req.body,aborted.signal));
  }));
  const raw=limit=>express.raw({type:'application/octet-stream',limit,inflate:false});
  const textBody=raw('128kb'), mediaBody=raw('8mb');
  app.post(base+'/worker/result/:id',authorize,(req,res,next)=>{
    try {
      const upload=pool().startUpload(req.shareKey,req.params.id);
      res.once('close',upload.release);
      res.once('finish',upload.release);
      (upload.text ? textBody : mediaBody)(req,res,next);
    } catch(e) { return res.sendStatus(e.shareStatus || 503); }
  },handle((req,res)=>{
    res.json(pool().result(req.shareKey,req.params.id,req.body));
  }));
  app.use(base,express.json({limit:'3mb',inflate:false}),(err,req,res,_next)=>{
    res.status(err.status===413?413:400).json({error:'ตรวจรูปแบบและขนาดข้อมูล'});
  });
}

// Register only after the normal session middleware. Shared workers can never call this API.
export function registerShareAdmin(app,pool) {
  app.use(base,(req,res,next)=>req.admin===true ? next() : res.sendStatus(403));
  app.get(base,handle((_req,res)=>res.json({workers:pool().list()})));
  app.delete(base+'/workers/:id',handle((req,res)=>{
    pool().revoke(req.params.id);
    res.json({ok:true});
  }));
  app.post(base+'/jobs',handle((req,res)=>res.status(202).json(pool().submit(req.body))));
  app.delete(base+'/jobs/:id',handle((req,res)=>res.json(pool().cancel(req.params.id))));
  app.get(base+'/jobs/:id',handle((req,res)=>{
    const {bytes,type,...info}=pool().read(req.params.id);
    res.set('Cache-Control','private, no-store');
    if (!bytes || req.query.info==='1') return res.json(info);
    res.set({'Content-Type':type,'Content-Security-Policy':"default-src 'none'; sandbox"}).end(bytes);
  }));
}
