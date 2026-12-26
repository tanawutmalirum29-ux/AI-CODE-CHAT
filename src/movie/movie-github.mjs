import {createHash} from 'node:crypto';
import {normalizeGithubBranch,normalizeGithubRepository} from '../agent/github-agent.mjs';
import {changesFor} from '../game/game-github.mjs';
import {conflict} from '../game/game-store.mjs';
import {validId} from '../../public/movie-model.mjs';
import {createMovie,replaceMovie,mediaPlans} from './movie-project.mjs';
import {redactSensitiveText} from '../runtime/data-crypto.js';

const json=value=>JSON.stringify(value,null,2)+'\n';
const file=(path,content)=>({path,bytes:Buffer.from(typeof content==='string'?content:json(content))});
const sections={
  characters:'characters/index.json',locations:'locations/index.json',costumes:'costumes/index.json',
  episodes:'episodes/index.json',timeline:'timeline/index.json',story:'story.md',assets:'assets/index.json',exports:'exports/index.json'
};
const config={schema:1,media:'external',aspect:'16:9'};
const keys=['version','hash','mime','bytes','created','prompt','source','sourceVersion','reference','voiceId','text','seconds','width','height'];
const pick=(row,names)=>Object.fromEntries(names.filter(k=>Object.hasOwn(row,k)).map(k=>[k,row[k]]));
function manifest(g) {
  const plans=mediaPlans(g);
  return Object.fromEntries(Object.entries(g.assets).filter(([id,a])=>plans.has(id)&&a.selected)
    .map(([id,a])=>[id,{selected:a.selected,versions:a.versions.filter(v=>v.approved).map(v=>pick(v,keys))}]));
}
export function projectFiles(g) {
  const root='movies/'+g.pid+'/';
  const data={...g.movie,assets:manifest(g),exports:g.exports.map(e=>pick(e,['id','height','bytes','hash','created','seconds']))};
  const files=Object.entries(sections).map(([k,path])=>file(root+path,data[k]));
  for (const k of Object.keys(sections)) delete data[k];
  files.push(file(root+'movie.json',{schema:1,...data}));
  return files;
}
const entry=g=>({id:g.pid,title:g.movie.title});
export const archiveFiles=g=>[file('studio.json',config),file('movies.json',[entry(g)]),...projectFiles(g)];
const validHash=h=>typeof h==='string' && /^[a-f0-9]{64}$/.test(h);

// Repository metadata is untrusted. It cannot grant approvals to local drafts,
// set providers, start jobs, inject a URL, or point outside this film's store.
function restoreManifest(g,assets) {
  const plans=mediaPlans(g);
  for (const [id,item] of Object.entries(assets)) {
    const plan=plans.get(id);
    if (!plan || !Array.isArray(item.versions)) throw Error('ตรวจทะเบียนสื่อ '+id);
    const asset=g.assets[id]??={id,kind:plan.kind,versions:[]};
    const allowed={image:['image/png'],video:['video/mp4'],audio:['audio/wav','audio/mpeg','audio/ogg']}[plan.kind];
    const seen=new Set();
    for (const raw of item.versions) {
      const v=pick(raw,keys);
      if (!validHash(v.hash) || !allowed.includes(v.mime) || !Number.isSafeInteger(v.version) || v.version<1 || seen.has(v.version) ||
          (v.source && !validHash(v.source)) || Object.values(v).some(x=>typeof x!=='string' && !Number.isFinite(x)))
        throw Error('ทะเบียนสื่อไม่ถูกต้อง');
      seen.add(v.version);
      const old=asset.versions.find(o=>o.version===v.version);
      if (old && (!old.approved || old.hash!==v.hash)) throw conflict('เวอร์ชันสื่อชนกับฉบับในเครื่อง '+id);
      if (!old) asset.versions.push({...v,approved:true});
    }
    if (!seen.has(item.selected)) throw Error('ไม่พบสื่อหลัก '+id);
    asset.selected=item.selected;
  }
}

export function movieGithub({clientFor,env}) {
  const repository=normalizeGithubRepository(env.MOVIE_REPOSITORY||'tanawutmalirum29-ux/movie');
  const branch=normalizeGithubBranch(env.MOVIE_BRANCH||'main');
  if (repository.toLowerCase()==='tanawutmalirum29-ux/ai-code-chat') throw Error('แยกคลังหนังออกจากโค้ดเว็บ');
  async function snapshot(login,guard) {
    const client=await clientFor(login,guard);
    const repo=await client.repository(repository);
    if (repo.full_name.toLowerCase()!==repository.toLowerCase() || repo.archived || repo.disabled) throw Error('ตรวจสอบคลังหนัง');
    const tree=await client.tree(repository,{ref:branch,recursive:true,limit:2000});
    if (tree.truncated || tree.hasMore) throw Error('โหลดรายการไฟล์ GitHub ได้ไม่ครบ');
    const byPath=new Map(tree.entries.map(e=>[e.path,e]));
    async function read(path) {
      const e=byPath.get(path);
      if (!e || e.mode!=='100644' || e.type!=='blob' || e.size>5500000) throw Error('ตรวจไฟล์ '+path);
      const {data}=await client.request('GET','/repos/'+repository+'/git/blobs/'+e.sha);
      const bytes=Buffer.from(data.content,'base64');
      if (createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex')!==e.sha) throw Error('Git blob ไม่ตรง '+path);
      const text=bytes.toString('utf8');
      if (redactSensitiveText(text)!==text || client.redact(text)!==text) throw Error('พบข้อมูลลับใน '+path);
      return path.endsWith('.md')?text:JSON.parse(text);
    }
    const movies=byPath.has('movies.json')?await read('movies.json'):[];
    const ids=new Set();
    if (!Array.isArray(movies)) throw Error('ตรวจ movies.json');
    for (const item of movies) {
      if (!validId(item.id) || typeof item.title!=='string' || ids.has(item.id.toLowerCase())) throw Error('รหัสหนังซ้ำหรือไม่ถูกต้อง');
      ids.add(item.id.toLowerCase());
    }
    if (byPath.has('studio.json') && (await read('studio.json')).schema!==1) throw Error('รุ่น studio.json ไม่รองรับ');
    return {client,read,byPath,movies,head:tree.sha,entries:tree.entries,private:repo.private};
  }
  async function pull(login,id,local,force) {
    const snap=await snapshot(login);
    if (!snap.movies.some(m=>m.id===id)) throw Error('ไม่พบหนังเรื่องนี้บน GitHub');
    if (local?.dirty && !force) throw conflict('มีฉบับแก้ไขในเซิร์ฟเวอร์');
    if (local?.jobs.some(j=>!j.finished)) throw conflict('รอคิวเดิมเสร็จก่อนดึงบท');
    const root='movies/'+id+'/';
    const data=await snap.read(root+'movie.json');
    if (data.id!==id || data.schema!==1) throw Error('รหัสหรือรุ่นหนังไม่ตรง');
    for (const [key,path] of Object.entries(sections)) data[key]=await snap.read(root+path);
    const state=local||createMovie(data);
    replaceMovie(state,data);
    restoreManifest(state,data.assets);
    if (!Array.isArray(data.exports)) throw Error('ตรวจทะเบียนส่งออก');
    for (const row of data.exports) {
      if (!validId(row.id) || !validHash(row.hash) || ![row.height,row.seconds,row.bytes,row.created].every(Number.isFinite)) throw Error('ตรวจทะเบียนส่งออก');
      if (!state.exports.some(e=>e.id===row.id)) state.exports.push({...pick(row,['id','height','seconds','bytes','created','hash']),external:true});
    }
    const files=Object.fromEntries(projectFiles(state).map(f=>[f.path,snap.byPath.get(f.path).sha]));
    state.git={repository,branch,commit:snap.head,files};
    state.dirty=false;
    state.revision++;
    return state;
  }
  async function push(login,g,allowPublic,guard) {
    const snap=await snapshot(login,guard);
    if (!snap.private && allowPublic!==true) throw Object.assign(Error('คลังสาธารณะ ยืนยันก่อนเผยแพร่บทและ Prompt'),{status:403});
    const sameTarget=g.git.repository===repository && g.git.branch===branch;
    const previous=sameTarget?g.git.files:{};
    for (const [path,sha] of Object.entries(previous)) if (snap.byPath.get(path)?.sha!==sha) throw conflict('GitHub เปลี่ยนแล้ว ตรวจฉบับล่าสุดก่อนบันทึก '+path);
    const films=snap.movies;
    const old=films.find(m=>m.id===g.pid);
    if (!old && (films.some(m=>m.id.toLowerCase()===g.pid.toLowerCase()) || Object.keys(previous).length)) throw conflict('ตรวจรหัสหนังใน movies.json');
    if (old && !Object.keys(previous).length) throw conflict('โหลดฉบับเดิมใน GitHub ก่อนแก้ไข');
    if (old) Object.assign(old,entry(g)); else films.push(entry(g));
    const files=projectFiles(g);
    const {desired,changes}=changesFor(snap,files,previous);
    const shared=[file('movies.json',films)];
    if (!snap.byPath.has('studio.json')) shared.push(file('studio.json',config));
    changes.push(...changesFor(snap,shared,{'movies.json':snap.byPath.get('movies.json')?.sha}).changes);
    for (const f of files) {
      const text=f.bytes.toString();
      if (snap.client.redact(text)!==text || redactSensitiveText(text)!==text) throw Error('พบข้อมูลลับในบท');
    }
    const result=changes.length?await snap.client.commitFiles(repository,{branch,base_sha:snap.head,files:changes,regularFilesOnly:true,
      message:'Movie Studio · '+g.pid+' · revision '+g.revision}):{commit:snap.head};
    return {repository,branch,commit:result.commit,files:desired};
  }
  return {repository,branch,snapshot,pull,push};
}
