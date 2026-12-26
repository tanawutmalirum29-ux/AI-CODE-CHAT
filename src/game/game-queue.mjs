import {randomUUID} from 'node:crypto';
import {decode} from 'fast-png';
import {createBridgeImageClient,bridgeImageCandidate,bridgeOwner,BRIDGE_IMAGE_PROTOCOL} from '../studio/bridge-image-jobs.js';
import {createHttp} from '../studio/studio.js';
import {normalizeCustomSize,sniffMedia,MEDIA_EXT,isLocalQwenModel,openaiVideoSize,openaiImageSize} from '../../public/studio-utils.mjs';
import {active,continuity,current,event,settleWaiting,signature,usage} from './game-project.mjs';
import {digest,conflict} from './game-store.mjs';
import {redactSensitiveText} from '../runtime/data-crypto.js';

function validVideo(bytes,mime) {
  if (mime==='video/webm') {
    return bytes.includes('webm') && ['18538067','1654ae6b','1f43b675'].every(tag=>bytes.includes(Buffer.from(tag,'hex')));
  }
  // ISO BMFF boxes cannot point beyond EOF. Require actual video samples
  // and a track description, then let the client verify codec playback.
  let offset=0,track=false,samples=false;
  while (offset+8<=bytes.length) {
    let length=bytes.readUInt32BE(offset),header=8;
    const kind=bytes.toString('ascii',offset+4,offset+8);
    if (length===1) {
      if (offset+16>bytes.length) return false;
      length=Number(bytes.readBigUInt64BE(offset+8));header=16;
    } else if (!length) length=bytes.length-offset;
    if (length<header || offset+length>bytes.length) return false;
    const box=bytes.subarray(offset+header,offset+length);
    if (kind==='moov' && box.includes('trak') && box.includes('vide') && box.includes('stsd')) track=true;
    if (kind==='mdat' && box.length) samples=true;
    offset+=length;
  }
  return offset===bytes.length && track && samples;
}

export function inspectMedia(bytes,plan) {
  const mime=sniffMedia(bytes);
  if (plan.kind==='music'||plan.kind==='audio') {
    const ext=plan.path.split('.').pop();
    const audio=bytes.length>44 && (bytes.toString('ascii',0,4)==='OggS' ? 'ogg' :
      bytes.toString('ascii',0,4)==='RIFF' && bytes.toString('ascii',8,12)==='WAVE' ? 'wav' :
      bytes.toString('ascii',0,3)==='ID3' || (bytes[0]===255 && (bytes[1]&224)===224) ? 'mp3':'');
    if (ext!==audio) throw Error('ชนิดเสียงไม่ตรงกับไฟล์');
    return {mime:audio==='mp3'?'audio/mpeg':'audio/'+audio,bytes:bytes.length};
  }
  if (!mime || !plan.path.endsWith('.'+MEDIA_EXT[mime])) throw Error('ผลลัพธ์ไม่ตรงกับชนิดไฟล์ที่วางแผน');
  if (plan.kind==='video') {
    if (!validVideo(bytes,mime)) throw Error('วิดีโอไม่สมบูรณ์');
    return {mime,bytes:bytes.length,playback:'pending'};
  }
  if (bytes.length<45 || bytes.readUInt32BE(16)*bytes.readUInt32BE(20)>16777216) throw Error('ขนาดภาพไม่ถูกต้อง');
  const {width,height,channels,data,depth}=decode(bytes,{checkCrc:true});
  if (!width || !height || !data.length || !bytes.includes('IEND')) throw Error('เปิด PNG ไม่สำเร็จ');
  const transparent=[2,4].includes(channels) && data.some((v,i)=>i%channels===channels-1 && v<(depth===16?65535:255));
  if (plan.transparent && !transparent) throw Error('ไม่พบพื้นหลังโปร่งใส');
  return {mime,bytes:bytes.length,width,height,transparent};
}

export async function assetBytes(store,l,p,v) {
  if (!v) throw Error('ไม่พบเวอร์ชัน');
  const bytes=await store.bytes(l,p,v.hash);
  if (digest(bytes)!==v.hash) throw Error('ไฟล์ไม่ตรงกับค่าแฮชที่บันทึก');
  return bytes;
}

export function bindVersion(g,plan,metadata,approved,job) {
  if (metadata.playback==='pending') approved=false;
  const id=plan.id;
  const asset=g.assets[id] ||= {id,kind:plan.kind,versions:[]};
  const version=asset.versions.reduce((n,v)=>Math.max(n,v.version),0)+1;
  asset.versions.push({...metadata,version,created:Date.now(),approved,job});
  if (approved && !asset.locked) {
    asset.selected=version;
    g.dirty=true;
  }
  settleWaiting(g);
  return version;
}

export function videoPlayback(g,a) {
  const asset=g.assets[a.asset],v=current(asset,a.version);
  if (!v || !v.mime.startsWith('video/') || v.hash!==a.hash || v.version!==a.version) throw conflict('ไฟล์วิดีโอเปลี่ยนแล้ว');
  if (v.playback==='decoded') return;
  const job=v.job && g.jobs.find(j=>j.id===v.job);
  if (a.decoded===true) {
    if (![a.width,a.height].every(n=>Number.isSafeInteger(n)&&n>0&&n<=65536)) throw Error('ตรวจขนาดวิดีโอ');
    Object.assign(v,{playback:'decoded',width:a.width,height:a.height});
    if (Number.isFinite(a.seconds) && a.seconds>0) v.seconds=a.seconds;
    if (job?.autoAfterDecode && !asset.locked && allowed(g,job) && job.signature===signature(g,job.asset)) {
      asset.selected=v.version;v.approved=true;g.dirty=true;job.status='Completed';settleWaiting(g);
    }
    if (job) delete job.reason;
  } else {
    v.playback='failed';
    if (job) job.reason='เปิดวิดีโอไม่ได้ ลองตรวจไฟล์เดิมอีกครั้งที่คลังสื่อ';
  }
  event(g,'browser','playback',{asset:a.asset,version:a.version,playback:v.playback});
  return g;
}

function localClient(provider,fetchImpl) {
  const http=createHttp({fetchImpl,secrets:()=>[provider.key]});
  const bridge=createBridgeImageClient(http);
  async function api(suffix,owner,body,raw=false) {
    const headers={authorization:'Bearer '+provider.key};
    if (owner) headers['X-Bridge-Owner']=owner;
    const res=await http.request(provider.base+suffix,{headers,...(body?{method:'POST',body}:{})},
      {what:'Local AI '+suffix,timeoutMs:raw?90000:25000});
    const bytes=await http.readCapped(res,raw?100*1024*1024:1024*1024);
    return raw?bytes:JSON.parse(bytes);
  }
  async function probe() {
    if (!bridgeImageCandidate(provider) || !provider.key || !await bridge.capabilities(provider))
      throw Error('ต้องใช้เครื่อง Local AI ที่เปิด Bridge image-jobs v1 พร้อมคีย์ของเจ้าของ');
    const {data}=await api('/models');
    const diagnostics=await api('/diagnostics').catch(()=>null);
    return {models:data.map(({id,kind,max_seconds})=>({id,kind,max_seconds})),queue:diagnostics?.queue,
      freeDisk:diagnostics?.disk?.workspaceFreeBytes,device:diagnostics?.comfy?.systemStats?.devices?.[0]};
  }
  return {bridge,api,probe,scrub:http.scrub};
}

async function videoStep(api,j,options,authorize,persist) {
  const state=j.remote;
  if (!state.id) {
    if (state.submissionStartedAt) throw Error('ยังไม่ทราบรหัสวิดีโอ หยุดส่งซ้ำ ตรวจเครื่องต้นทาง');
    const form=new FormData();
    const {seconds,seed,negative}=j.plan;
    const size=j.params.size;
    for (const [k,v] of Object.entries({model:j.model,prompt:options.prompt,seconds,size,seed,negative_prompt:negative}))
      if (v!=null && v!=='') form.set(k,String(v));
    const ref=options.refs[0];
    if (ref) form.set('input_reference',new Blob([ref.buffer],{type:ref.mime}),'source.png');
    state.submissionStartedAt=Date.now();
    await persist(); await authorize();
    const result=await api('/videos',state.owner,form);
    if (!/^[\w-]{1,128}$/.test(result.id || '')) throw Error('ไม่ได้รับรหัสวิดีโอ');
    state.id=result.id;
    await persist();
  }
  const url='/videos/'+state.id;
  const info=state.cancelRequested?await api(url+'/cancel',state.owner,new FormData()):await api(url,state.owner);
  if (info.id!==state.id) throw Error('รหัสงานวิดีโอไม่ตรงกัน');
  state.lastContactAt=Date.now();
  state.remoteStatus=info.cleanup_pending||info.stage==='cleanup_pending'?'cleanup_pending':info.status;
  j.progress={text:state.remoteStatus==='cleanup_pending'?'รอคืนทรัพยากร GPU':'วิดีโอ · '+String(info.stage||info.status).slice(0,64),
    progress:Number.isFinite(info.progress)?info.progress:null};
  await persist();
  if (state.remoteStatus==='cleanup_pending') return;
  if (['failed','cancelled'].includes(info.status)) throw Error('วิดีโอ '+info.status);
  if (info.status==='completed') return [await api(url+'/content',state.owner,null,true)];
}

function prepare(g,j,provider) {
  const plan=j.plan;
  if (!plan.prompt.trim()) throw Error('ยังไม่มีพรอมป์');
  const custom=normalizeCustomSize(plan.size,provider.maxPixels);
  if (plan.size && !custom) throw Error('ขนาดภาพไม่รองรับ');
  const size=custom || (plan.kind==='video'?openaiVideoSize(plan.aspect):openaiImageSize(plan.aspect,provider.model,provider.base));
  if (plan.seed!=null && (!Number.isInteger(plan.seed) || plan.seed<0 || plan.seed>4294967295)) throw Error('Seed ต้องเป็นจำนวนเต็ม 0–4294967295');
  if (plan.kind==='image' && size && size.split('x').some(x=>Number(x)%8)) throw Error('ขนาดภาพต้องหารด้วย 8 ลงตัว');
  if (plan.kind==='video') {
    if (plan.seconds!=null && (!Number.isInteger(plan.seconds)||plan.seconds<1)) throw Error('ใช้จำนวนวินาทีเต็มตั้งแต่ 1 ขึ้นไป');
    if (size && /^wan/i.test(provider.model)) {
      const [width,height]=size.split('x').map(Number);
      if (Math.min(width,height)<640 || Math.max(width,height)>1280 || width*height>1200000 || width%16 || height%16)
        throw Error('Wan ต้องการขนาดด้านละ 640–1280 หารด้วย 16 ลงตัว และรวมไม่เกิน 1,200,000 พิกเซล');
    }
  }
  if (plan.workflow && plan.workflow!=='auto') throw Error('Bridge นี้เลือก Workflow ตามโมเดลโดยอัตโนมัติ');
  if (plan.kind==='video' && (plan.refs.length>1 || plan.lastFrame || plan.fps))
    throw Error('Bridge นี้รองรับภาพเริ่มต้นหนึ่งภาพและ FPS ของโมเดลเท่านั้น');
  const refs=plan.refs.map(id=>{
    const v=current(g.assets[id],plan.refVersions?.[id] ?? g.assets[id]?.selected);
    if (!v?.approved || v.mime!=='image/png') throw Error('ยังไม่ได้อนุมัติภาพต้นแบบ '+id);
    return {id,version:v.version,hash:v.hash};
  });
  const shots=usage(g,plan.id);
  const context=[...continuity(g,plan),
    ...refs.slice(1).map(r=>g.plans.find(p=>p.id===r.id)?.prompt)].filter(Boolean);
  j.prompt=[plan.prompt,...context].join('\n');
  j.refs=refs.slice(0,provider.model==='qwen-image-edit-2511'?3:1);
  j.shots=shots.map(s=>s.id);
  j.model=provider.model;
  j.signature=signature(g,j.asset);
  j.params={size,seed:plan.seed,...(j.kind==='image'?{n:1}:{seconds:plan.seconds})};
  if (j.kind==='image' && isLocalQwenModel(provider.model)) {
    j.note='Qwen ใช้ sampler, steps, CFG และการแก้ภาพของ Workflow โดยไม่ส่ง negative หรือ denoise';
  } else Object.assign(j.params,{negative:plan.negative,denoise:plan.denoise,steps:plan.steps,cfg:plan.cfg});
  if (plan.model && plan.model!==provider.model) throw Error('โมเดลในแผนไม่ตรงกับเครื่องที่กำหนด');
  if (j.prompt.length>8000) throw Error('พรอมป์รวมข้อมูลความต่อเนื่องยาวเกิน 8,000 ตัวอักษร');
  j.settings={memoryMode:provider.memoryMode,performanceMode:provider.performanceMode,reserveGiB:provider.reserveGiB,allowVaeTiling:provider.allowVaeTiling,maxPixels:provider.maxPixels};
}
const allowed=(g,j)=>!g.paused && g.permissions[j.kind] && (g.mode==='auto'||(g.mode==='review'&&j.approved));
const machineOf=p=>digest(new URL(p.base).origin);
export function gameQueue({store,providerFor,namespace,fetchImpl=fetch,reviewOutputs=false,versionMetadata}) {
  async function probe(login,selection) {
    return localClient(await providerFor(login,selection),fetchImpl).probe();
  }
  async function step(l,p) {
    const read=()=>store.read(l,p), update=f=>store.update(l,p,f);
    const game=await read();
    if (!game || game.lease?.until>Date.now()) return;
    const ready=game.jobs.filter(j=>j.status==='Ready' && allowed(game,j));
    // A missing or offline provider must not prevent independent work on
    // another machine. Maintain the original order within each media type.
    const firstByKind=ready.filter((j,i)=>ready.findIndex(x=>x.kind===j.kind)===i);
    const next=active(game) || firstByKind.sort((a,b)=>(a.lastAttempt||0)-(b.lastAttempt||0))[0];
    if (!next) return;
    const selection=game.models[next.plan.modelRole||next.kind];
    let provider,client;
    try {
      provider=await providerFor(l,selection);
      if (selection?.endpoint && digest(provider.base)!==selection.endpoint) throw Error('ปลายทาง Local AI เปลี่ยน รอเครื่องเดิม');
      if (!bridgeImageCandidate(provider) || !provider.key) throw Error('เลือก Local AI ของเจ้าของก่อน');
      client=localClient(provider,fetchImpl);
      if (next.key) {
        if (machineOf(provider)!==game.machine || digest(provider.base)!==next.endpoint) throw Error('รอเครื่องเดิม ห้ามสลับปลายทางของงานค้าง');
      } else {
        const info=await client.probe();
        const model=info.models.find(m=>m.id===provider.model && m.kind===next.kind);
        if (!model) throw Error('ไม่พบโมเดล '+provider.model+' ในเครื่องนี้');
        if (model.max_seconds && next.plan.seconds>model.max_seconds) throw Error('วิดีโอยาวเกิน '+model.max_seconds+' วินาที');
        if (info.queue?.freeSlots===0 || info.queue?.waiting>0 || info.freeDisk===0) throw Error('รอเครื่องว่างหรือพื้นที่ดิสก์');
      }
    } catch(e) {
      const reason=redactSensitiveText(client?client.scrub(e.message):e.message).slice(0,320);
      if (next.reason!==reason || firstByKind.length>1) await update(g=>{
        const j=g?.jobs.find(x=>x.id===next.id);
        if (!j || j.finished || g.lease) return;
        j.lastAttempt=Date.now();j.reason=reason; return g;
      });
      return;
    }
    const token=randomUUID();
    let claimed;
    try {
      claimed=await update(g=>{
        const j=g?.jobs.find(x=>x.id===next.id);
        if (!j || j.finished || g.lease?.until>Date.now() || g.revision!==game.revision ||
            (active(g) && active(g).id!==j.id) || !!j.key!==!!next.key) return;
        if (!j.key) {
          if (j.status!=='Ready' || !allowed(g,j)) return;
          try {prepare(g,j,provider);} catch(e) {j.reason=e.message;j.status='Paused';return g;}
          j.key=randomUUID();
          j.remote={owner:bridgeOwner(l,namespace),key:j.key,protocol:BRIDGE_IMAGE_PROTOCOL};
          j.endpoint=digest(provider.base);
          delete j.reason;
          j.status='Queued'; g.machine=machineOf(provider);
          event(g,'queue','reserved',{job:j.id,asset:j.asset});
        }
        g.lease={token,until:Date.now()+240000};
        return g;
      });
    } catch(e) { if(e.status===409) return; throw e; }
    if (claimed?.lease?.token!==token) return;
    const job=active(claimed), remote=job.remote;
    remote.cancelRequested=job.cancel || !allowed(claimed,job) && !remote.id;
    const owned=(g,fn)=>{
      if (g?.lease?.token!==token) throw conflict('มีผู้ติดตามงานเดิมแล้ว');
      fn(active(g));return g;
    };
    const persist=async()=>{
      try {
        await update(g=>owned(g,j=>{
          j.remote=structuredClone(remote);j.progress=job.progress;
          if (remote.id) j.status='Generating';
          if (j.cancel) remote.cancelRequested=true;
        }));
      } catch(e) {throw Object.assign(e,{code:'STUDIO_PERSISTENCE_FAILED'});}
    };
    async function authorize() {
      const g=await read(), j=active(g);
      const liveProvider=await providerFor(l,g.models[j.plan.modelRole||j.kind]);
      const latest=await read();
      if (latest.lease?.token!==token || !allowed(latest,active(latest)) || active(latest).cancel ||
          digest(liveProvider.base)!==j.endpoint || liveProvider.key!==provider.key)
        throw Object.assign(Error('หยุดส่งตามสิทธิ์ล่าสุด'),{code:'GAME_STOPPED'});
    }
    let result,reason='',outcome;
    try {
      const refs=[];
      for (const r of job.refs) {
        const v=current(claimed.assets[r.id],r.version);
        refs.push({mime:v.mime,buffer:await assetBytes(store,l,p,v)});
      }
      const options={refs,prompt:job.prompt,params:job.params,aspect:job.plan.aspect,n:1,single:true};
      const outputs=job.kind==='video' ? await videoStep(client.api,job,options,authorize,persist) :
        await client.bridge.run({...provider,...job.settings,model:job.model},options,
          {state:remote,authorize,persist,pollOnce:true},(text,safe)=>{job.progress={text,...safe};});
      if (outputs) {
        let metadata;
        try {
          if (outputs.length!==1) throw Error('ต้องได้รับหนึ่งไฟล์ต่องาน');
          metadata=inspectMedia(outputs[0],job.plan);
          if (job.kind==='image' && job.params.size && job.params.size!==metadata.width+'x'+metadata.height)
            throw Error('ขนาดภาพไม่ตรงแผน ต้องการ '+job.params.size+' ได้ '+metadata.width+'x'+metadata.height);
        } catch(e) { throw Object.assign(e,{code:'GAME_INVALID_MEDIA'}); }
        result={...metadata,...versionMetadata?.(job.plan,job.refs[0]),hash:await store.saveBytes(l,p,outputs[0])};
      }
    } catch(e) {
      if (e.code!=='BRIDGE_JOB_PENDING') reason=redactSensitiveText(client.scrub(e.message)).slice(0,420);
      if (remote.remoteStatus==='cancelled' || e.code==='BRIDGE_CANCELLED') outcome='Cancelled';
      else if (remote.remoteStatus==='failed' || (remote.remoteStatus==='completed' && ['GAME_INVALID_MEDIA','BRIDGE_INVALID_MEDIA'].includes(e.code))) outcome='Failed';
      else if (!next.remote?.submissionStartedAt && (e.code==='GAME_STOPPED' || (!remote.id && e.responseReceived && [400,413,422].includes(e.status)))) outcome='Failed';
    }
    await update(g=>owned(g,j=>{
      j.remote=remote; j.progress=job.progress;
      j.reason=reason || remote.lastNetworkError || '';
      delete g.lease;
      if (!result && !outcome) {
        if (reason && !remote.submissionStartedAt && !remote.id) {
          j.status='Paused';delete j.key;delete j.remote;g.machine=null;
        }
        return;
      }
      if (result) {
        const approve=!reviewOutputs && !j.cancel && allowed(g,j) && !g.assets[j.asset]?.locked && signature(g,j.asset)===j.signature;
        j.version=bindVersion(g,j.plan,result,approve,j.id);
        if (result.playback==='pending') {
          j.autoAfterDecode=approve;j.reason='รอเบราว์เซอร์ตรวจเฟรมวิดีโอ';outcome='Review';
        } else outcome=approve?'Completed':'Review';
      }
      j.status=outcome;j.finished=Date.now();
      g.machine=null;
      settleWaiting(g);
      event(g,'queue',outcome,{job:j.id,remoteId:remote.id,asset:j.asset,version:j.version,reason:j.reason});
    }));
  }
  return {step,probe};
}
