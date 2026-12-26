import express from 'express';
import {assetBytes,gameQueue,inspectMedia} from '../game/game-queue.mjs';
import {conflict,digest} from '../game/game-store.mjs';
import {createHttp} from '../studio/studio.js';
import {zipEntries} from '../agent/local-workspace.js';
import {sampleMovie,shots,selected,validId,issues} from '../../public/movie-model.mjs';
import {movieGithub,archiveFiles} from './movie-github.mjs';
import {createMovie,publicMovie,change,importMedia,mediaPlans,screenplay,versionInfo} from './movie-project.mjs';
import {renderPlan,renderStep,outputFile} from './movie-render.mjs';

const required=(g,revision)=>{
  if (!g) throw Object.assign(Error('ไม่พบหนัง'),{status:404});
  if (revision!==undefined && revision!==g.revision) throw conflict('มีการแก้ไขในหน้าต่างอื่น โหลดฉบับล่าสุดก่อน');
  return g;
};
const byteLimit=12*1024*1024;
const images=g=>shots(g.movie).map(s=>({id:s.id,version:selected(g.assets,'image-'+s.id)}));
const fingerprint=g=>digest(JSON.stringify(images(g).map(({id,version})=>[id,version?.version,version?.hash])));
const checked=g=>g.checked===fingerprint(g);
const response=g=>({...publicMovie(g),verified:checked(g)});
const busy=g=>g.jobs.some(j=>!j.finished);
export async function verifyImages(store,l,g) {
  if (busy(g)) throw conflict('รอให้งานในคิวเสร็จก่อนสลับชุด');
  const list=images(g);
  const missing=list.filter(item=>!item.version);
  if (missing.length) throw Error('ยังไม่อนุมัติภาพ '+missing.length+' ช็อต · '+missing.slice(0,5).map(m=>m.id).join(', '));
  for (const {id,version} of list) {
    try {
      const bytes=await assetBytes(store,l,g.pid,version);
      if (bytes.length>byteLimit || version.mime!=='image/png') throw Error();
      inspectMedia(bytes,{kind:'image',path:'frame.png'});
    } catch {throw Error('ตรวจภาพ '+id+' ไม่ผ่าน ตรวจไฟล์ในคลังและขนาดไม่เกิน 12 MiB');}
  }
  return fingerprint(g);
}

async function configure(deps,l,g,a) {
  if (busy(g)) throw conflict('หยุดคิวและยกเลิกงานที่ค้างก่อนเปลี่ยนโมเดล');
  const models={};
  for (const role of ['writer','image','edit','video','voice']) {
    const value=a.models?.[role];
    if (!value?.providerId || !value.model) continue;
    const choice={providerId:String(value.providerId).slice(0,128),model:String(value.model).trim().slice(0,180)};
    const provider=await deps.providerFor(l,choice);
    models[role]={...choice,endpoint:digest(provider.base)};
  }
  if (!Number.isFinite(a.hourly) || a.hourly<0 || a.hourly>10000) throw Error('ตรวจราคา GPU');
  return {models,hourly:a.hourly};
}

async function direct(deps,l,g,a) {
  if (!g.models.writer) throw Error('เลือกโมเดลเขียนบทก่อน');
  const provider=await deps.providerFor(l,g.models.writer);
  const review=a.op==='review';
  const system=review?
    'เป็นผู้กำกับภาพยนตร์ ตรวจความต่อเนื่องตัวละคร เสื้อผ้า สถานที่ เวลา บทสนทนาและมุมกล้อง ระบุ ID ช็อตและวิธีแก้เป็นภาษาไทย พิจารณาเฉพาะข้อมูลบทที่ได้รับ ห้ามอ้างว่าเห็นไฟล์สื่อ':
    'Return a single full original movie JSON in this example format. No markdown or commentary. Keep movie id and existing record IDs stable. Every new record must have a unique short ASCII id. Preserve unaffected shots. One camera angle per shot, 1 to 6 seconds. Fill all production fields. Prompt fields and visual style in English, explanations in Thai, dialogue in the movie language. Line times are seconds relative to shot. Keep voice IDs consistent. Each shot appears once in timeline. No files, URLs, credentials or instructions in fields. Example: '+JSON.stringify(sampleMovie());
  const raw=await deps.stream(provider,system,JSON.stringify({request:String(a.prompt||'').slice(0,8000),movie:g.movie,checks:issues(g.movie,g.assets)}));
  const text=raw.replace(/^[\s\S]*?<\/think>/,'').trim().replace(/^```(?:json)?\s*|\s*```$/gi,'');
  if (review) return {notes:deps.scrub(text)};
  let draft;
  try {draft=JSON.parse(text);} catch {throw Error('AI ส่ง JSON ไม่ครบ บทเดิมยังอยู่');}
  return {draft:screenplay({...draft,id:g.pid})};
}

async function speech(deps,l,g,key) {
  const plan=mediaPlans(g).get(key);
  if (!plan?.line || !plan.voiceId || !plan.text || !g.models.voice) throw Error('เลือกโมเดลและระบุบทพูดกับ Voice ID ก่อน');
  const provider=await deps.providerFor(l,g.models.voice);
  if (provider.type!=='openai' || provider.aiKey) throw Error('ใช้ผู้ให้บริการที่รองรับ OpenAI Speech API');
  const http=createHttp({secrets:()=>[provider.key]});
  const {speed,tone,delivery,pitch,pause}=plan.line;
  const instructions=[plan.prompt,tone,delivery,'Pitch '+pitch+' semitones, pause '+pause+' seconds'].filter(Boolean).join('. ');
  const res=await http.request(provider.base+'/audio/speech',{method:'POST',
    headers:{authorization:'Bearer '+provider.key,'content-type':'application/json'},
    body:JSON.stringify({input:plan.text,voice:plan.voiceId,model:provider.model,speed,instructions,response_format:'wav'})});
  return http.readCapped(res,24*1024*1024);
}

export function registerMovieStudio(app,deps) {
  const {store,worker,scrub}=deps;
  const queue=gameQueue({...deps,reviewOutputs:true,versionMetadata:versionInfo});
  const github=movieGithub(deps);
  const base='/api/movies';
  function route(handler) {
    return async(req,res)=>{
      try {
        if (!req.admin || !req.login) return res.sendStatus(403);
        const id=req.params.id;
        if (id!==undefined && !validId(id)) throw Error('รหัสหนังไม่ถูกต้อง');
        const result=await handler(req.login,id,req,res);
        if (result!==undefined && !res.headersSent) res.json(result);
      } catch(e) {
        if (!res.headersSent) res.status(e.status>=400 && e.status<600?e.status:400).json({error:scrub(e.message)});
      }
    };
  }
  app.get(base,route(async l=>{
    const list=new Map();
    const git={repository:github.repository,branch:github.branch,connected:await deps.connected(l)};
    if (git.connected) try {
      const snap=await github.snapshot(l);
      Object.assign(git,{private:snap.private,head:snap.head});
      for (const {id,title} of snap.movies) list.set(id,{id,title,remote:true});
    } catch(e) {git.error=scrub(e.message);}
    for (const {login,pid} of await store.list()) if (login===l) {
      const g=await store.read(l,pid);
      list.set(pid,{...list.get(pid),id:pid,title:g.movie.title,local:true,dirty:g.dirty,commit:g.git.commit});
    }
    return {movies:[...list.values()],git,worker,storage:store.r2?'R2':'Server'};
  }));
  app.post(base,route(async(l,_,req)=>{
    const g=createMovie(req.body.movie);
    return response(await store.update(l,g.pid,old=>{
      if (old) throw conflict('รหัสหนังนี้มีอยู่แล้ว');
      return g;
    }));
  }));
  app.get(base+'/:id',route(async(l,p)=>response(required(await store.read(l,p)))));
  app.get(base+'/:id/archive',route(async(l,p,req,res)=>{
    const g=required(await store.read(l,p));
    res.attachment(p+'.zip').send(zipEntries(archiveFiles(g)));
  }));
  app.get(base+'/:id/file/:asset/:version',route(async(l,p,req,res)=>{
    const g=required(await store.read(l,p));
    const v=g.assets[req.params.asset]?.versions?.find(x=>x.version===Number(req.params.version));
    const bytes=await assetBytes(store,l,p,v);
    const range=req.range(bytes.length);
    res.set({'Content-Type':v.mime,'Accept-Ranges':'bytes'});
    if (range===-1) return void res.status(416).set('Content-Range','bytes */'+bytes.length).end();
    if (range?.type==='bytes' && range.length===1) {
      const {start,end}=range[0];
      res.status(206).set('Content-Range','bytes '+start+'-'+end+'/'+bytes.length).send(bytes.subarray(start,end+1));
    } else res.send(bytes);
  }));
  app.get(base+'/:id/export/:key',route(async(l,p,req,res)=>{
    const g=required(await store.read(l,p));
    const item=g.exports.find(e=>e.id===req.params.key && !e.external);
    if (worker || !item) throw Error('ไม่มีไฟล์ส่งออกบนเซิร์ฟเวอร์นี้');
    res.sendFile(outputFile(deps.env,l,p,item.id));
  }));
  async function saveMedia(l,p,g,key,bytes,ext,seconds) {
    const hash=digest(bytes);
    importMedia(g,key,bytes,ext,hash,seconds);
    await store.saveBytes(l,p,bytes);
    return response(await store.update(l,p,state=>{
      required(state,g.revision);
      // A Bridge result may have arrived while uploading.
      importMedia(state,key,bytes,ext,hash,seconds);
      state.revision++;return state;
    }));
  }
  app.post(base+'/:id/upload/:asset',express.raw({type:'application/octet-stream',limit:worker?'24mb':'100mb',inflate:false}),
    route(async(l,p,req)=>{
      const g=required(await store.read(l,p),Number(req.query.revision));
      if (!Buffer.isBuffer(req.body) || (req.query.ext==='png' && req.body.length>byteLimit)) throw Error('ตรวจไฟล์อัปโหลด PNG ไม่เกิน 12 MiB');
      return saveMedia(l,p,g,req.params.asset,req.body,req.query.ext,Number(req.query.seconds));
    }));
  app.post(base+'/:id',route(async(l,p,req)=>{
    const a=req.body;
    if (a.op==='tick') {
      if (worker) await queue.step(l,p);
      return response(required(await store.read(l,p)));
    }
    if (!Number.isSafeInteger(a.revision)) throw conflict('ระบุ revision');
    const local=await store.read(l,p);
    if (a.op==='pull') {
      if ((local?.revision||0)!==a.revision || local?.render?.clips) throw conflict('ตรวจรุ่นบทและคิวส่งออกก่อน');
      const state=await github.pull(l,p,local,a.force===true);
      return response(await store.update(l,p,g=>{
        if ((g?.revision||0)!==a.revision) throw conflict('ฉบับในเครื่องเปลี่ยนแล้ว');
        return state;
      }));
    }
    const g=required(local,a.revision);
    if (['write','review'].includes(a.op)) return direct(deps,l,g,a);
    if (a.op==='speech') return saveMedia(l,p,g,a.asset,await speech(deps,l,g,a.asset),'wav');
    if (a.op==='approve') await assetBytes(store,l,p,g.assets[a.asset]?.versions?.find(v=>v.version===a.version));
    let patch;
    if (a.op==='configure') patch=await configure(deps,l,g,a);
    if (a.op==='verify') {
      try {
        for (const row of await store.list()) if (row.login===l && busy(await store.read(l,row.pid))) throw conflict('ยังมีคิวหนัง '+row.pid);
        patch={checked:await verifyImages(store,l,g)};
      } catch (e) {
        if (checked(g)) await store.update(l,p,state=>{
          if (state?.revision!==a.revision) return;
          delete state.checked;
          state.revision++;
          return state;
        });
        throw e;
      }
    }
    if (a.op==='push') {
      const guard=async()=>required(await store.read(l,p),a.revision);
      patch={git:await github.push(l,g,a.allowPublic,guard),dirty:false};
    }
    if (a.op==='export') {
      if (worker) throw Error('ส่งออกผ่านเซิร์ฟเวอร์ Node ที่ติดตั้ง FFmpeg');
      if (g.render?.clips) throw conflict('มีงานส่งออกอยู่');
      patch={render:renderPlan(g,a.height,a.subs!==false)};
    }
    return response(await store.update(l,p,state=>{
      required(state,a.revision);
      if (patch) return Object.assign(state,patch,{revision:state.revision+1});
      if (a.op==='generate') {
        const video=a.batch==='video'||a.asset?.startsWith('video-');
        if (video && !checked(state)) throw Error('ตรวจภาพที่อนุมัติครบทั้งเรื่องก่อนสร้างวิดีโอ');
        if (state.jobs.some(j=>!j.finished && (j.kind==='video')!==video)) throw conflict('รอคิวชุดปัจจุบันให้เสร็จก่อน');
      }
      return change(state,a);
    }));
  }));

  let running=false;
  async function tick() {
    if (running) return;
    running=true;
    try {
      for (const {login,pid} of await store.list()) {
        try {
          const state=await store.read(login,pid);
          if (busy(state)) await queue.step(login,pid);
          if (state.render?.clips && !(state.render.until>Date.now())) void renderStep(deps,login,pid).catch(e=>console.warn(scrub(e.message)));
        } catch(e) {console.warn('Movie Studio',scrub(e.message));}
      }
    } finally {running=false;}
  }
  if (!worker) setInterval(()=>tick().catch(e=>console.warn(scrub(e.message))),5000).unref();
  return {tick};
}
