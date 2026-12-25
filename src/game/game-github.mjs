import {createHash,randomUUID} from 'node:crypto';
import {importGame} from './game-import.mjs';
import {gameFiles} from './game-export.mjs';
import {conflict} from './game-store.mjs';
import {event,forbidden,requirePermission} from './game-project.mjs';
import {executeGithubTool} from '../agent/github-agent.mjs';
import {redactSensitiveText} from '../runtime/data-crypto.js';

const blobId=bytes=>createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

export async function inspectTarget(client,target) {
  const {repository,branch,base}=target;
  const repo=await client.repository(repository);
  if (repo.full_name.toLowerCase()!==repository.toLowerCase() || repo.archived || repo.disabled) throw Error('ตรวจชื่อและสถานะ Repository');
  const tree=ref=>client.tree(repository,{ref,recursive:true,limit:2000});
  let data,creating=false;
  try {data=await tree(branch);}
  catch(e) {
    if (branch===base || (e.status!==404 && !(e.status===422 && /no commit found/i.test(e.message)))) throw e;
    data=await tree(base);creating=true;
  }
  if (data.truncated || data.hasMore) throw Error('รายการไฟล์ไม่ครบ กรุณาตรวจโครงสร้างก่อนเขียน');
  return {head:data.sha,entries:data.entries,creating};
}

// Only files explicitly recorded as managed at a verified commit can be
// overwritten or removed. Compare Git blob IDs, including after a lost reply.
export function changesFor(snapshot,files,previous={}) {
  const existing=new Map(snapshot.entries.map(e=>[e.path.toLowerCase(),e]));
  const desired={}, changes=[];
  for (const {path,bytes} of files) {
    const found=existing.get(path.toLowerCase());
    const hash=desired[path]=blobId(bytes);
    if (found) {
      if (found.path!==path || found.type!=='blob' || found.mode!=='100644') throw conflict('ชื่อหรือประเภทไฟล์ชนกัน '+path);
      if (found.sha===hash) continue;
      if (previous[path]!==found.sha) throw conflict('ไฟล์ถูกแก้หรือตั้งชื่อซ้ำ '+path);
    }
    changes.push({path,base64:true,content:bytes.toString('base64')});
  }
  for (const [path,hash] of Object.entries(previous)) {
    if (desired[path] || !path.startsWith('game/assets/')) continue;
    const found=existing.get(path.toLowerCase());
    if (!found) continue;
    if (found.path!==path || hash!==found.sha) throw conflict('ไฟล์เดิมถูกแก้ไข '+path);
    changes.push({path,delete:true});
  }
  return {desired,changes};
}

async function migrateReferences(client,repo,snapshot,changes,previous,desired,oldPaths,newPaths) {
  const moves=changes.filter(f=>f.delete).map(f=>{
    // Assets with different IDs can share identical bytes. A blob hash alone
    // is ambiguous in this case and could redirect a custom loader incorrectly.
    const stable=Object.keys(oldPaths||{}).find(id=>oldPaths[id]===f.path);
    const sameBytes=Object.keys(desired).filter(k=>desired[k]===previous[f.path]);
    return [f.path,stable?newPaths[stable]:sameBytes.length===1?sameBytes[0]:null];
  });
  if (!moves.length) return;
  for (const e of snapshot.entries) {
    if (e.type!=='blob'||desired[e.path]||!/\.(?:[cm]?[jt]sx?|html?|css|json|rpy|gd|lua|ya?ml)$/i.test(e.path)) continue;
    if (e.size>170000 || e.mode==='120000') throw conflict('ตรวจจุดอ้างอิงด้วยตนเองก่อนย้าย '+e.path);
    const data=await client.readFile(repo,{ref:snapshot.head,path:e.path,end_line:2500});
    if (data.hasMore || data.binary) throw conflict('อ่านจุดอ้างอิงได้ไม่ครบ '+e.path);
    let content=data.content;
    for (const [from,to] of moves) {
      const old=from.slice(5);
      if (!content.includes(old)) continue;
      if (!to || !e.path.startsWith('game/') || blobId(Buffer.from(data.content))!==e.sha)
        throw conflict('ยังมีการอ้างอิง '+from+' ใน '+e.path);
      content=content.replaceAll(old,to.slice(5));
    }
    if (content!==data.content) changes.push({path:e.path,content});
  }
}

function versionPaths(files) {
  const manifest=JSON.parse(files.find(f=>f.path==='game/manifest.json').bytes);
  return Object.fromEntries(Object.entries(manifest).flatMap(([id,item])=>
    Object.values(item.versions).map(v=>[id+'@'+v.version,'game/'+v.path])));
}

// Only rebase after a definitive "head changed" response. The fresh tree
// must still match the verified ownership map for every file we would touch.
async function commitGame(client,g,files,authorize,onPaths) {
  const {repository,branch,base}=g.target,previous=g.git.files||{},versions=versionPaths(files);
  for (let attempt=0;;attempt++) {
    const snapshot=await inspectTarget(client,g.target);
    const {desired,changes}=changesFor(snapshot,files,previous);
    await migrateReferences(client,repository,snapshot,changes,previous,desired,g.git.versions,versions);
    await onPaths(changes.map(f=>f.path));
    let commit=snapshot.head;
    if (changes.length) {
      await authorize('POST','/repos/'+repository+'/git/blobs');
      try {
        const result=await client.commitFiles(repository,{branch,base_sha:snapshot.head,
          ...(snapshot.creating?{create_branch_from:base}:{}),message:'Update playable game · revision '+g.revision,files:changes});
        commit=result.commit;
      } catch(e) {
        if (attempt===0 && !e.mutationUncertain && ['HEAD_CHANGED','BRANCH_EXISTS'].includes(e.code)) continue;
        throw e;
      }
    } else if (snapshot.creating) throw Error('สาขายังไม่มีและไม่มีความเปลี่ยนแปลง');
    return {commit,snapshot,desired,changes,previous,versions};
  }
}

export function gameGithub({store,clientFor,assetsBinding,scrub=redactSensitiveText}) {
  async function scope(l,p,initial,keys=[],automatic=false) {
    const game=await store.read(l,p);
    if (!game?.target || !same(game.target,initial.target)) throw conflict('ปลายทางเปลี่ยนแล้ว');
    requirePermission(game,'read');
    if (keys.length && (game.paused || game.mode==='plan' || automatic && (game.mode!=='auto'||!game.autoPublish)))
      throw forbidden('โหมดปัจจุบันไม่อนุญาตให้ส่งงาน');
    for (const k of keys) requirePermission(game,k);
    return game;
  }
  async function inspect(l,p,g) {
    await scope(l,p,g);
    const client=await clientFor(l);
    const {entries,head,creating}=await inspectTarget(client,g.target);
    const docs=[];
    for (const file of ['AGENTS.md','README.md','package.json','game/manifest.json']) if(entries.some(e=>e.path===file))
      docs.push({file,text:(await client.readFile(g.target.repository,{ref:head,path:file,end_line:120})).content?.slice(0,6000)});
    return {head,creating,files:entries.map(e=>e.path),docs};
  }
  async function publish(l,p,g,{automatic=false,pr=false,agent=false}={}) {
    if (agent && g.mode!=='auto') throw forbidden('ปิดโหมดอัตโนมัติ');
    const keys=['edit','push'];
    if (Object.values(g.assets).some(a=>a.versions.some(v=>v.approved))) keys.push('upload');
    await scope(l,p,g,keys,automatic);
    const id=randomUUID(),{repository,branch,base}=g.target;
    const root='/repos/'+repository;
    const update=fn=>store.update(l,p,state=>{
      if (state?.publication?.id!==id) throw conflict('รอบส่งงานเปลี่ยนแล้ว');
      fn(state);return state;
    });
    await store.update(l,p,state=>{
      if (!state || state.revision!==g.revision || !same(state.assets,g.assets) || state.publication?.until>Date.now()) throw conflict('งานเปลี่ยนหรือกำลังส่งอยู่');
      state.publication={id,until:Date.now()+600000};state.dirty=false;delete state.git.error;
      event(state,'GitHub','preparing',{branch});return state;
    });
    try {
      const authorize=async(method,path)=>{
        const isPR=path===root+'/pulls' && method==='POST';
        const state=await scope(l,p,g,isPR?['pr']:keys,automatic);
        if ((agent && state.mode!=='auto') || state.publication?.id!==id || (isPR && automatic && !state.autoPr)) throw conflict('หยุดการส่งงานแล้ว');
      };
      const client=await clientFor(l,authorize);
      const files=await gameFiles(store,l,g,assetsBinding);
      const {snapshot,previous,desired,changes,commit,versions}=await commitGame(client,g,files,authorize,
        paths=>update(state=>{state.publication.paths=paths;}));
      const verify=await inspectTarget(client,g.target);
      for (const change of changes) {
        const found=verify.entries.find(e=>e.path===change.path);
        if (change.delete ? found : !change.base64 && found?.sha!==blobId(Buffer.from(change.content)))
          throw conflict('ตรวจไฟล์ที่ย้ายไม่ผ่าน '+change.path);
      }
      if (verify.creating || verify.head!==commit || changesFor(verify,files,previous).changes.length)
        throw conflict('ตรวจไฟล์หรือ HEAD หลังเขียนไม่ผ่าน กรุณาตรวจ Diff');
      const url='https://github.com/'+repository+'/commit/'+commit;
      const paths=changes.map(f=>f.path);
      await update(state=>{
        if (state.git.commit!==commit) delete state.git.checks;
        Object.assign(state.git,{commit,url,files:desired,versions,paths,compare:'https://github.com/'+repository+'/compare/'+snapshot.head+'...'+commit});
        for (const [asset,record] of Object.entries(JSON.parse(files.find(f=>f.path==='game/manifest.json').bytes)))
          for (const v of Object.values(record.versions)) state.assets[asset].versions.find(item=>item.version===v.version).commit=commit;
        event(state,'GitHub','verified',{commit,url,paths});
      });
      if (pr && branch!==base) {
        await scope(l,p,g,['pr'],automatic);
        const query={head:repository.split('/')[0]+':'+branch,base,state:'open'};
        let pull=(await client.request('GET',root+'/pulls',{query})).data[0];
        if (!pull) {
          await authorize('POST',root+'/pulls');
          pull=(await client.request('POST',root+'/pulls',{body:{head:branch,base,title:'Game Studio · '+g.story.title,
            body:'Open game/index.html to play. Check media versions in game/manifest.json.\n\n'+paths.join('\n')}})).data;
        }
        await update(state=>{
          state.git.pr=pull.number;
          state.git.prUrl='https://github.com/'+repository+'/pull/'+pull.number;
          event(state,'GitHub','PR',{number:pull.number,commit});
        });
      }
      await update(state=>{delete state.publication;});
    } catch(e) {
      await update(state=>{
        delete state.publication;state.dirty=true;state.git.error=scrub(e.message).slice(0,500);
        event(state,'GitHub','error',{reason:state.git.error});
      });
      throw e;
    }
  }
  async function checks(l,p,g,merge=false) {
    const keys=merge?['merge']:[];
    await scope(l,p,g,keys);
    const client=await clientFor(l,()=>scope(l,p,g,keys)),{repository,branch,base}=g.target;
    const {commit,pr}=g.git,root='/repos/'+repository;
    if (!commit) throw Error('ยังไม่มี Commit');
    const runs=(await client.request('GET',root+'/commits/'+commit+'/check-runs')).data;
    const checks=runs.check_runs.map(({name,status,conclusion})=>({name,status,conclusion}));
    if (merge) {
      if (!pr || !checks.length || runs.total_count!==checks.length || checks.some(c=>c.conclusion!=='success'))
        throw conflict('ยังไม่มี PR หรือผลตรวจยังไม่ผ่านครบ');
      const path=root+'/pulls/'+pr;
      const pull=(await client.request('GET',path)).data;
      if (pull.head.sha!==commit || pull.head.ref!==branch || pull.head.repo.full_name!==repository ||
          pull.base.ref!==base || pull.mergeable_state!=='clean' || pull.draft) throw conflict('ตรวจสาขาและเงื่อนไข Merge');
      const result=await client.request('PUT',path+'/merge',{body:{sha:commit}});
      if (!result.data.merged) throw conflict('GitHub ไม่ยืนยันการ Merge');
    }
    await store.update(l,p,state=>{
      if (state.git.commit!==commit || !same(state.target,g.target)) return;
      state.git.checks=checks;
      event(state,'GitHub',merge?'merged':'checks',{commit});return state;
    });
    return checks;
  }
  async function tool(l,p,initial,name,args) {
    const g=await scope(l,p,initial);
    const {repository,branch}=g.target;
    if ((args.repository && args.repository!==repository) || (args.ref && ![branch,g.git.commit].includes(args.ref)) ||
        (args.branch && args.branch!==branch) || name==='github_repositories' || args.kind==='repositories')
      throw forbidden('อยู่นอก Repository หรือ Branch ที่เลือก');
    if (name==='github_request') {
      const path=String(args.path||'').replace(/^\//,'');
      if (String(args.method||'GET').toUpperCase()!=='GET' || args.body) throw forbidden('ใช้ game_publish สำหรับส่งงานเท่านั้น');
      const query={...args.query};
      const sha=g.git.commit;
      if (path==='pulls') {
        query.head=repository.split('/')[0]+':'+branch;
        query.base=g.target.base;
      } else if (path==='actions/runs') query.branch=branch;
      else if (path==='commits') query.sha=branch;
      else if (!(path==='branches/'+branch || path==='commits/'+branch ||
                 sha && ['commits/'+sha,'commits/'+sha+'/check-runs','commits/'+sha+'/status'].includes(path) ||
                 g.git.pr && ['pulls/'+g.git.pr,'pulls/'+g.git.pr+'/files','pulls/'+g.git.pr+'/commits'].includes(path)))
        throw forbidden('เลือกอ่านข้อมูลของ Branch, Commit และ PR ที่เชื่อมกับเกมนี้เท่านั้น');
      args={...args,query};
    }
    const write=name==='github_commit_files';
    if (write) {
      if (g.mode!=='auto' || g.publication || args.create_branch_from || !Array.isArray(args.files) || args.files.some(f=>
        !/^game\/(?:[\w-]+\/)*[\w.-]+\.(?:[cm]?js|css|html|json|txt|md|ts)$/i.test(f.path) ||
        /^game\/(?:index\.html|game\.(?:css|js)|story\.json|manifest\.json|assets\/)/i.test(f.path) ||
        f.base64 || f.mode || f.delete || Object.hasOwn(g.git.files||{},f.path) ||
        redactSensitiveText(JSON.stringify(f))!==JSON.stringify(f))) throw forbidden('เขียนโค้ดได้เฉพาะไฟล์ข้อความใน game/ ใช้ game_save สำหรับไฟล์ที่สร้างจากบท');
    }
    const guard=async()=>{
      const live=await scope(l,p,g,['edit','push']);
      if (live.mode!=='auto' || live.publication) throw forbidden('ปิดโหมดอัตโนมัติหรือกำลังส่งเกม');
    };
    if (write) await guard();
    const client=await clientFor(l,guard);
    if (name==='github_job_logs') {
      if (!g.git.commit || !Number.isSafeInteger(args.job_id)) throw forbidden('ต้องมี Commit และ Job ID ของเกมก่อน');
      const job=(await client.request('GET','/repos/'+repository+'/actions/jobs/'+args.job_id)).data;
      if (job.head_sha!==g.git.commit) throw forbidden('Job นี้ไม่ตรงกับ Commit ของเกม');
    }
    const result=await executeGithubTool(name,args,{client,repository,branch});
    if (write && result.commit && !result.unchanged) {
      const live=await inspectTarget(client,g.target);
      if (live.creating || live.head!==result.commit) throw conflict('ตรวจ HEAD หลังเขียนโค้ดไม่ผ่าน');
      await store.update(l,p,state=>{
        if (!same(g.target,state.target)) throw conflict('ปลายทางเปลี่ยนแล้ว');
        if (state.git.commit!==g.git.commit || state.publication) return;
        delete state.git.checks;
        Object.assign(state.git,{files:g.git.files||{},commit:result.commit,url:result.url,compare:result.compareUrl,paths:result.changedFiles});
        event(state,'Coding','github_commit_files',{commit:result.commit,paths:result.changedFiles});return state;
      });
    }
    return result;
  }
  async function restore(l,p,g) {
    const authorize=()=>scope(l,p,g);
    await authorize();
    const client=await clientFor(l);
    const snapshot=await inspectTarget(client,g.target);
    return importGame({client,store,login:l,game:g,snapshot,assetsBinding,authorize});
  }
  return {publish,inspect,tool,checks,restore};
}
