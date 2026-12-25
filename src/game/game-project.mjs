import { randomUUID } from 'node:crypto';
import { validId, validateStory, shotsOf } from '../../public/game-story.mjs';
import { normalizeGithubRepository, normalizeGithubBranch } from '../agent/github-agent.mjs';
import { conflict, digest } from './game-store.mjs';
import { redactSensitiveText } from '../runtime/data-crypto.js';

export const roles=['director','writer','coding','fallback','continuity','prompt','image','video'];
export const permissions=['read','edit','image','video','upload','push','pr','merge'];
export const forbidden = message => Object.assign(Error(message),{status:403});
export const active = g => g.jobs.find(j=>j.key && !j.finished);
export const current = (asset,version=asset?.selected) => asset?.versions.find(v=>v.version===version);
export const usage = (g,id) => shotsOf(g.story).filter(s=>s.assets.includes(id));
export const snapshotOf = g => ({story:g.story,plans:g.plans});
export function newGame(pid) {
  return {pid,schema:1,revision:0,mode:'plan',permissions:{read:true,edit:true},models:{},
    story:null,plans:[],assets:{},jobs:[],events:[],history:[],target:null,git:{},paused:false};
}
export function event(g,actor,action,detail={}) {
  if (detail.commit && g.target && /^[a-f0-9]{40}$/.test(detail.commit))
    detail.url='https://github.com/'+g.target.repository+'/commit/'+detail.commit;
  g.events.push({at:Date.now(),actor,action,revision:g.revision,...detail});
}
export function requirePermission(g,key) {
  if (!g?.permissions[key]) throw forbidden('ไม่ได้รับสิทธิ์ '+key);
}
export function publicGame(g) {
  const {history,lease,machine,publication,...data}=g;
  return {...data,history:history.map(({revision,at})=>({revision,at})),publishing:!!(publication?.until>Date.now()),publishingFiles:publication?.paths,
    jobs:g.jobs.map(({remote,key,...j})=>({...j,remoteId:remote?.id,stage:remote?.remoteStatus,
      submitted:remote?.submissionStartedAt,lastContact:remote?.lastContactAt}))};
}

export function assetPath(path,kind) {
  if (typeof path!=='string' || !/^assets\/(?:[\w-]+\/)*[\w-]+\.[a-z0-9]+$/.test(path) ||
      !({image:['png'],video:['mp4','webm'],audio:['mp3','wav','ogg'],music:['mp3','wav','ogg']})[kind]?.includes?.(path.split('.').pop()))
    throw Error('พาธหรือชนิดไฟล์ไม่ถูกต้อง ใช้ assets/folder/name.ext');
  return path;
}
function checkPlans(g) {
  const plans=new Map(), paths=new Set();
  for (const p of g.plans) {
    if (!validId(p.id) || plans.has(p.id) || !['image','video','music','audio'].includes(p.kind)) throw Error('ตรวจ Asset ID และชนิด '+p.id);
    assetPath(p.path,p.kind);
    if (paths.has(p.path.toLowerCase())) throw conflict('ชื่อไฟล์ซ้ำ '+p.path);
    if (!Array.isArray(p.refs) || !p.refs.every(validId) || typeof p.prompt!=='string') throw Error('ตรวจ prompt และ refs ของ '+p.id);
    if (p.refVersions && Object.entries(p.refVersions).some(([id,n])=>!p.refs.includes(id)||!Number.isSafeInteger(n)||n<1))
      throw Error('ตรวจเวอร์ชันต้นแบบ '+p.id);
    if (g.assets[p.id]?.versions.some(v=>v.mime && !p.path.endsWith('.'+(v.mime==='audio/mpeg'?'mp3':v.mime.split('/')[1]))))
      throw conflict('นามสกุลไม่ตรงกับไฟล์ที่มีอยู่');
    if (g.assets[p.id] && g.assets[p.id].kind!==p.kind) throw conflict('ห้ามเปลี่ยนประเภท Asset เดิม');
    paths.add(p.path.toLowerCase()); plans.set(p.id,p);
  }
  const done=new Set(), stack=new Set();
  function visit(id) {
    if (done.has(id)) return;
    if (stack.has(id)) throw Error('งานรอวนกัน '+id);
    const plan=plans.get(id);
    if (!plan) throw Error('ไม่พบแผน '+id);
    stack.add(id);
    for (const ref of plan.refs) visit(ref);
    stack.delete(id); done.add(id);
  }
  for (const id of plans.keys()) visit(id);
  for (const shot of shotsOf(g.story)) for (const id of shot.assets) {
    visit(id);
    if (shot.versions?.[id] && !current(g.assets[id],shot.versions[id])) throw Error('ไม่พบเวอร์ชัน '+id);
  }
}
export function signature(g,id) {
  const plan=g.plans.find(p=>p.id===id);
  const refs=plan?.refs.map(ref=>[ref,plan.refVersions?.[ref]??g.assets[ref]?.selected]);
  return digest(JSON.stringify([plan,usage(g,id),g.assets[id]?.selected,refs,continuity(g,plan)]));
}
// Do not leak details across branches. A shared background never gets a
// character prompt. Only an explicitly linked predecessor supplies continuity.
export function continuity(g,plan) {
  if (!plan) return [];
  const shots=usage(g,plan.id);
  const first=shots.find(s=>s.id===plan.shot)||shots[0];
  if (!first) return [g.story.style];
  const scene=g.story.chapters.flatMap(c=>c.scenes).find(s=>s.shots.includes(first));
  const prev=shotsOf(g.story).find(s=>s.id===plan.previousShot &&
    (s.next===first.id || s.choices.some(c=>c.to===first.id) ||
     (!s.next && !s.ending && !s.choices.length && scene.shots.includes(s) && scene.shots.indexOf(s)+1===scene.shots.indexOf(first))));
  const character=g.story.characters.find(c=>c.id===first.character);
  const location=g.story.locations.find(c=>c.id===first.location);
  const info=[g.story.style,first.time,first.light,first.camera,first.atmosphere,plan.motion,plan.continuity];
  if (plan.role!=='character' && location) info.push(JSON.stringify(location));
  if (plan.role!=='background') {
    if (character) info.push(JSON.stringify(character));
    info.push(first.emotion);
  }
  if (prev) info.push('Previous shot: '+[prev.time,prev.light,prev.emotion,prev.event].filter(Boolean).join(', '));
  return info.filter(Boolean);
}
function enqueue(g,p,missingOnly=false) {
  if (!['image','video'].includes(p.kind)) return;
  g.jobs.push({id:randomUUID(),asset:p.id,kind:p.kind,revision:g.revision,plan:structuredClone(p),
    missingOnly,created:Date.now(),status:g.mode==='auto'?'Ready':'Draft'});
}
export function settleWaiting(g) {
  for (const j of g.jobs) {
    if (j.finished || j.key) continue;
    if (j.missingOnly && current(g.assets[j.asset])?.approved) {
      j.status='Cancelled'; j.finished=Date.now();j.reason='ใช้เวอร์ชันที่อนุมัติแล้ว';
      continue;
    }
    if (j.status==='Paused') continue;
    const waiting=j.plan.refs.filter(id=>!current(g.assets[id],j.plan.refVersions?.[id] ?? g.assets[id]?.selected)?.approved);
    j.waiting=waiting;
    j.status=g.mode==='plan' || (g.mode==='review'&&!j.approved) ? 'Draft' :
      waiting.length ? 'Waiting for Dependency' : 'Ready';
  }
}
function configure(g,a) {
  if (!['auto','review','plan'].includes(a.mode)) throw Error('เลือกโหมดการทำงาน');
  const target=a.target?.repository ? {
    repository:normalizeGithubRepository(a.target.repository),
    branch:normalizeGithubBranch(a.target.branch),
    base:normalizeGithubBranch(a.target.base||'main')
  } : null;
  if (target?.repository.toLowerCase()==='tanawutmalirum29-ux/ai-code-chat') throw Error('แยก Repository เกมออกจากตัวแอป');
  if (JSON.stringify(target)!==JSON.stringify(g.target)) {
    if (g.publication?.until>Date.now() || active(g) || g.jobs.some(j=>!j.finished && g.target)) throw conflict('หยุดและยกเลิกงานเดิมก่อนเปลี่ยน GitHub');
    g.target=target; g.git={};g.dirty=!!g.story;
  }
  g.mode=a.mode;
  g.permissions=Object.fromEntries(permissions.map(k=>[k,a.permissions?.[k]===true]));
  const models={};
  for (const role of roles) {
    const m=a.models?.[role];
    if (m?.providerId && m.model) models[role]={providerId:String(m.providerId).slice(0,80),model:String(m.model).slice(0,160),...(m.endpoint?{endpoint:m.endpoint}:{})};
  }
  if (active(g) && JSON.stringify(models[active(g).kind])!==JSON.stringify(g.models[active(g).kind])) throw conflict('รอเครื่องเดิมคืนงานก่อนเปลี่ยน Provider');
  for (const j of g.jobs) if (!j.finished && !j.key) {
    if (g.models[j.kind] && JSON.stringify(models[j.kind])!==JSON.stringify(g.models[j.kind])) {
      j.approved=false;
      j.status='Paused';j.reason='เปลี่ยนเครื่องหรือโมเดล ตรวจแผนแล้วกดทำต่อ';
    }
  }
  g.models=models;
  if (!g.autoPublish && a.autoPublish && g.story) g.dirty=true;
  g.autoPublish=a.autoPublish===true;
  g.autoPr=a.autoPr===true;
}
function replace(g,{story,plans},produce) {
  if (g.story) g.history.push(structuredClone({revision:g.revision-1,at:Date.now(),...snapshotOf(g)}));
  g.story=validateStory(story);
  g.plans=plans;
  checkPlans(g);
  for (const j of g.jobs) if (!j.finished && !j.key && JSON.stringify(j.plan)!==JSON.stringify(plans.find(p=>p.id===j.asset))) {
    const latest=plans.find(p=>p.id===j.asset);
    if (latest && JSON.stringify({...j.plan,path:latest.path})===JSON.stringify(latest)) {
      j.plan.path=latest.path;
      continue;
    }
    j.status='Cancelled'; j.finished=Date.now(); j.reason='มีแผนเวอร์ชันใหม่';
  }
  if (produce) for (const p of plans) {
    if (!current(g.assets[p.id]) && !g.jobs.some(j=>!j.finished && j.asset===p.id)) enqueue(g,p,true);
  }
  g.dirty=true;
}

export function command(g,a,actor='user') {
  if (a.revision!==g.revision) throw conflict('ข้อมูลเปลี่ยนแล้ว โปรดโหลดเวอร์ชันล่าสุดก่อนแก้');
  if (actor!=='user') {
    requirePermission(g,'read'); requirePermission(g,'edit');
    if (g.paused) throw forbidden('โปรเจกต์พักอยู่');
    if (!['save','generate','rename'].includes(a.op)) throw forbidden('เครื่องมือไม่มีสิทธิ์นี้');
  }
  const plan=g.plans.find(p=>p.id===a.asset), asset=plan && g.assets[a.asset];
  const job=g.jobs.find(j=>j.id===a.job);
  g.revision++;
  switch(a.op) {
    case 'configure': configure(g,a); break;
    case 'save':
      if (redactSensitiveText(JSON.stringify([a.story,a.plans]))!==JSON.stringify([a.story,a.plans]) ||
          /"(?:api[_-]?key|authorization|token|password|secret|access_token|private_key)"\s*:/i.test(JSON.stringify([a.story,a.plans]))) throw Error('พบข้อมูลลับในเกม');
      replace(g,a,a.produce===true); break;
    case 'restore': {
      const snap=g.history.find(h=>h.revision===a.from);
      if (!snap) throw Error('ไม่พบ Snapshot');
      replace(g,structuredClone(snap),false); break;
    }
    case 'rename': {
      if (!plan) throw Error('ไม่พบแผน');
      const next=structuredClone(snapshotOf(g));
      next.plans.find(p=>p.id===a.asset).path=a.path;
      replace(g,next,false); break;
    }
    case 'generate':
      if (!['image','video'].includes(plan?.kind)) throw Error('รองรับแผนสร้างภาพและวิดีโอ');
      if (!plan || !Number.isSafeInteger(a.count) || a.count<1 || a.count>100) throw Error('ระบุแผนและจำนวนเวอร์ชัน 1–100 ต่อคำขอ');
      for(let i=0;i<a.count;i++) enqueue(g,plan);
      break;
    case 'pause': g.paused=a.value===true; break;
    case 'job':
      if (!job || job.finished) throw Error('ไม่พบงานที่แก้ไขได้');
      if (a.action==='cancel') {
        job.cancel=true;
        if (!job.key) {job.status='Cancelled';job.finished=Date.now();}
      } else if (job.key) throw conflict('เครื่องรับงานนี้แล้ว');
      else if (a.action==='approve') { job.approved=true;job.status='Ready'; }
      else if (a.action==='pause') job.status='Paused';
      else if (a.action==='resume') {job.status='Ready';delete job.reason;}
      else if (a.action==='first') {g.jobs.splice(g.jobs.indexOf(job),1);g.jobs.unshift(job);}
      else throw Error('คำสั่งงานไม่ถูกต้อง');
      break;
    case 'retry':
      if (!g.plans.some(p=>p.id===job?.asset)) throw conflict('ไม่พบแผนของงานนี้');
      if (!job?.finished || !['Failed','Cancelled'].includes(job.status)) throw conflict('ยังไม่ได้ยืนยันว่า GPU หยุดงานแล้ว');
      enqueue(g,g.plans.find(p=>p.id===job.asset)); break;
    case 'lock':
      if (!asset) throw Error('ไม่พบ Asset');
      asset.locked=a.value===true; break;
    case 'select': {
      const v=current(asset,a.version);
      if (!v || asset.locked) throw conflict('ไม่พบเวอร์ชัน หรือ Asset ถูกล็อก');
      if (v.mime?.startsWith('video/') && v.playback!=='decoded') throw conflict('ตรวจการเล่นวิดีโอก่อนเลือก');
      v.approved=true;
      const sourceJob=v.job && g.jobs.find(j=>j.id===v.job && j.version===v.version && j.asset===a.asset && j.finished);
      if (sourceJob) {sourceJob.status='Approved';sourceJob.approvedAt=Date.now();}
      if (a.shot) {
        const s=usage(g,a.asset).find(s=>s.id===a.shot);
        if (!s) throw Error('ช็อตไม่ได้ใช้ Asset นี้');
        (s.versions ||= {})[a.asset]=v.version;
      } else {
        asset.selected=v.version;
        for (const s of usage(g,a.asset)) if (s.versions) delete s.versions[a.asset];
      }
      g.dirty=true; break;
    }
    default: throw Error('คำสั่งไม่ถูกต้อง');
  }
  settleWaiting(g);
  event(g,actor,a.op,{asset:a.asset,version:a.version,job:a.job,actionDetail:a.action,from:a.from,path:a.path,shot:a.shot});
  return g;
}
