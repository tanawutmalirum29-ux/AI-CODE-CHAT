import {randomUUID,randomInt} from 'node:crypto';
import {newGame,current,command,publicGame,settleWaiting} from '../game/game-project.mjs';
import {bindVersion,inspectMedia,videoPlayback} from '../game/game-queue.mjs';
import {conflict} from '../game/game-store.mjs';
import {normalizeMovie,selected,shots,views,outdated} from '../../public/movie-model.mjs';
import {redactSensitiveText} from '../runtime/data-crypto.js';

export function screenplay(data) {
  const film=normalizeMovie(data);
  const text=JSON.stringify(film);
  if (Buffer.byteLength(text)>4000000) throw Error('บทมีขนาดเกิน 4 MB');
  if (redactSensitiveText(text)!==text || /data:(image|audio|video)\//i.test(text)) throw Error('ห้ามใส่คีย์หรือข้อมูลไฟล์ในบท');
  return film;
}

export function createMovie(data) {
  const movie=screenplay(data);
  // Use the existing Bridge queue contract, with continuity rendered into
  // the movie prompt instead of a game story graph.
  return {...newGame(movie.id),movie,story:{chapters:[],style:''},mode:'auto',permissions:{image:true,video:true},
    revision:1,dirty:true,exports:[],hourly:0};
}
export function publicMovie(g) {
  const {movie,revision,assets,jobs,models,paused,dirty,exports,render,hourly,history,git}=publicGame(g);
  return {movie,revision,assets,models,paused,dirty,exports,hourly,history,commit:git.commit,
    render:render && {id:render.id,height:render.height,status:render.status,progress:render.progress,error:render.error},
    jobs:jobs.map(({id,asset,kind,status,reason,progress,created,finished,version,refs,remoteId,cancel})=>
      ({id,asset,kind,status,reason,progress,created,finished,version,refs,remoteId,cancel}))};
}
export function replaceMovie(g,data) {
  const movie=screenplay(data);
  if (movie.id!==g.pid) throw Error('ห้ามเปลี่ยนรหัสหนัง');
  if (JSON.stringify(movie)===JSON.stringify(g.movie)) return;
  g.history.push({movie:g.movie,revision:g.revision,at:Date.now()});
  g.history=g.history.slice(-10);
  g.movie=movie;
  g.dirty=true;
  // Preserve unrelated jobs. Stop only unsubmitted shots whose prompt,
  // timing, cast or references no longer match their queued plan.
  const plans=mediaPlans(g);
  for (const job of g.jobs) if (!job.finished && !job.key) {
    const plan=plans.get(job.asset);
    if (!plan || plan.prompt!==job.plan.prompt || plan.seconds!==job.plan.seconds) {
      Object.assign(job,{finished:Date.now(),status:'Cancelled',reason:'แก้ไขบทหรือเอาช็อตออก'});
    }
  }
}
const describe=record=>record?.prompt || [record?.name,record?.description,record?.appearance].filter(Boolean).join(' ');
export function mediaPlans(g) {
  const f=g.movie,plans=new Map();
  function add(id,kind,prompt,extra={}) {
    const ext={image:'png',video:'mp4',audio:'wav'}[kind];
    plans.set(id,{id,kind,prompt,aspect:'16:9',refs:[],path:'assets/'+id+'.'+ext,...extra});
  }
  for (const c of f.characters) for (const view of Object.keys(views)) {
    const pose={front:'front portrait',side:'side profile',body:'full body',face:'facial expressions'}[view];
    add(view+'-'+c.id,'image',[describe(c),pose,f.style].filter(Boolean).join(', '),{aspect:'3:4',
      refs:view==='front'?[]:['front-'+c.id]});
  }
  for (const item of [...f.locations,...f.costumes]) add('design-'+item.id,'image',[describe(item),f.style].filter(Boolean).join(', '));
  for (const s of shots(f)) {
    const people=s.characters.map(id=>f.characters.find(c=>c.id===id));
    const clothes=s.costumes.map(id=>f.costumes.find(c=>c.id===id));
    const place=f.locations.find(l=>l.id===s.location);
    const context=[f.style,...people.map(describe),...clothes.map(describe),describe(place),s.camera,s.movement,s.time,s.lighting,s.mood,s.continuity].filter(Boolean);
    const refs=['ref-'+s.id,...people.map(c=>'front-'+c.id),...clothes.map(c=>'design-'+c.id)];
    if (place) refs.push('design-'+place.id);
    refs.push(...people.flatMap(c=>['side','body','face'].map(view=>view+'-'+c.id)));
    add('ref-'+s.id,'image','');
    add('image-'+s.id,'image',s.imagePrompt.trim()?[s.imagePrompt,...context].join('\n'):'',{refs});
    add('video-'+s.id,'video',s.videoPrompt.trim()?[s.videoPrompt,...context].join('\n'):'',{
      refs:['image-'+s.id],seconds:Math.ceil(Math.max(s.seconds,...s.lines.map(l=>l.end)))});
    add('sound-'+s.id,'audio',s.soundPrompt);
    add('music-'+s.id,'audio','');
    for (const line of s.lines) add('voice-'+line.id,'audio',s.voicePrompt,{
      text:line.text,voiceId:f.characters.find(c=>c.id===line.character)?.voiceId||'',line});
  }
  return plans;
}
export function versionInfo(plan,ref) {
  const info={prompt:plan.prompt};
  if (plan.line) Object.assign(info,{text:plan.text,voiceId:plan.voiceId});
  if (ref) Object.assign(info,{source:ref.hash,sourceVersion:ref.version,reference:ref.id});
  return info;
}

export function enqueue(g,a) {
  const plans=mediaPlans(g);
  const batch=['image','video'].includes(a.batch);
  const targets=batch?shots(g.movie).map(s=>a.batch+'-'+s.id):[a.asset];
  const count=batch?1:a.count??1;
  if (!Number.isInteger(count)||count<1||count>4) throw Error('เลือก 1–4 เวอร์ชัน');
  let added=0;
  for (const id of targets) {
    const p=plans.get(id);
    if (!p || !['image','video'].includes(p.kind) || !p.prompt.trim()) {
      if (batch) continue;
      throw Error('ตรวจ Prompt และรหัสสื่อ');
    }
    if (!g.models[p.kind]) throw Error('ตั้งค่าโมเดล '+p.kind+' ก่อน');
    const asset=g.assets[id];
    if (g.jobs.some(j=>!j.finished && j.asset===id)) {
      if (batch) continue;
      throw conflict('มีงานนี้ในคิวแล้ว');
    }
    if (batch && asset?.versions.some(v=>p.kind==='image' || !outdated(g.assets,id.slice(6),v))) continue;
    const ref=!batch && a.reference ? a.reference : p.refs.find(r=>selected(g.assets,r));
    if (ref && !p.refs.includes(ref) && !(ref===id && p.kind==='image')) throw Error('ภาพอ้างอิงไม่ตรงกับช็อต');
    if (ref && !selected(g.assets,ref) || !ref && p.kind==='video') {
      if (batch) continue;
      throw Error('อนุมัติภาพต้นฉบับก่อนสร้างวิดีโอ');
    }
    const refs=p.refs.filter(r=>selected(g.assets,r));
    if (p.kind==='image' && ref && g.models.image.model==='qwen-image-2512' && !g.models.edit)
      throw Error('เลือกทิวา Edit สำหรับภาพอ้างอิงด้วย');
    if (p.kind==='image' && ref && g.models.edit) {
      p.modelRole='edit';
      p.refs=[...new Set([ref,...refs])].slice(0,3);
    } else p.refs=ref?[ref]:[];
    if (p.refs.length) p.refVersions=Object.fromEntries(p.refs.map(r=>[r,g.assets[r].selected]));
    if (p.kind==='video' && g.models.video.model==='wan-2.2-i2v-a14b' && p.seconds>6)
      throw Error('แบ่งช็อต '+id+' ให้ยาวไม่เกิน 6 วินาทีสำหรับเวหา');
    g.plans=g.plans.filter(plan=>plan.id!==id);
    g.plans.push(p);
    for (let i=0;i<count;i++) {
      g.jobs.push({id:randomUUID(),asset:id,kind:p.kind,plan:{...p,seed:randomInt(4294967296)},created:Date.now(),revision:g.revision,status:'Ready'});
      added++;
    }
  }
  if (!added) throw Error('ไม่มีช็อตที่พร้อมสร้างเพิ่ม ตรวจ Prompt ต้นฉบับ และคิว');
}

export function importMedia(g,key,bytes,ext,hash,seconds) {
  const plan=mediaPlans(g).get(key);
  if (!plan || !['png','mp4','mp3','wav','ogg'].includes(ext)) throw Error('ตรวจชนิดไฟล์และช็อต');
  if (plan.kind==='audio' && ['mp3','wav','ogg'].includes(ext)) plan.path='assets/'+key+'.'+ext;
  const info=inspectMedia(bytes,plan);
  const source=plan.kind==='video' && selected(g.assets,plan.refs[0]);
  if (plan.kind==='video' && !source) throw Error('อนุมัติภาพหลักก่อนนำเข้าวิดีโอ');
  const metadata={...info,hash,...versionInfo(plan,source && {...source,id:plan.refs[0]})};
  if (Number.isFinite(seconds) && seconds>0 && seconds<=86400) metadata.seconds=seconds;
  bindVersion(g,plan,metadata,false);
}

export function change(g,a) {
  if (a.op==='save') replaceMovie(g,a.movie);
  else if (a.op==='restore') {
    const snap=g.history.find(h=>h.revision===a.from);
    if (!snap) throw Error('ไม่พบฉบับเดิม');
    replaceMovie(g,snap.movie);
  } else if (a.op==='generate') enqueue(g,a);
  else if (['job','pause'].includes(a.op)) return command(g,a);
  else if (a.op==='approve') {
    const asset=g.assets[a.asset],v=current(asset,a.version);
    if (!mediaPlans(g).has(a.asset) || !v || !Number.isSafeInteger(a.version)) throw Error('ไม่พบเวอร์ชัน');
    if (asset.kind==='video') {
      if (v.playback!=='decoded') videoPlayback(g,{...a,decoded:true});
      if (outdated(g.assets,a.asset.slice(6),v)) throw conflict('วิดีโอใช้ภาพเก่า กรุณาเลือกภาพต้นฉบับเดิมหรือสร้างใหม่');
    }
    if (asset.kind==='audio' && Number.isFinite(a.seconds) && a.seconds>0 && a.seconds<=86400) v.seconds=a.seconds;
    if (a.asset.startsWith('image-') && asset.selected!==v.version) {
      delete g.checked;
      // Never submit a queued shot against a superseded source. An already
      // running clip keeps its original source and can be reviewed as stale.
      for (const j of g.jobs) if (!j.finished && !j.key && j.kind==='video' && j.plan.refs.includes(a.asset))
        Object.assign(j,{finished:Date.now(),status:'Cancelled',reason:'เปลี่ยนภาพต้นฉบับ'});
    }
    asset.selected=v.version;
    v.approved=true;
    const job=g.jobs.find(j=>j.id===v.job);
    if (job) job.status='Approved';
    g.dirty=true;
    settleWaiting(g);
  } else throw Error('ไม่รู้จักคำสั่ง');
  g.revision++;
  return g;
}
