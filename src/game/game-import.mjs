import {createHash} from 'node:crypto';
import {assetPath,command,event} from './game-project.mjs';
import {digest,conflict} from './game-store.mjs';
import {inspectMedia} from './game-queue.mjs';
import {gameFiles} from './game-export.mjs';
import {shotsOf,storyGraph,validId} from '../../public/game-story.mjs';

// Import data only. Never run a remote game's JavaScript or accept a manifest
// URL, remote owner, model, permission, job key or publication target.
export async function importGame({client,store,login,game,snapshot,assetsBinding,authorize}) {
  const {repository}=game.target;
  if (game.story || Object.keys(game.assets).length) throw conflict('ใช้โปรเจกต์ว่างเมื่อนำเข้าเกมจาก GitHub');
  const byPath=new Map(snapshot.entries.map(e=>[e.path,e]));
  async function bytes(path) {
    const entry=byPath.get('game/'+path);
    if (entry?.type!=='blob' || entry.mode!=='100644' || !/^[a-f0-9]{40}$/.test(entry.sha))
      throw Error('ไม่มีไฟล์ปกติ game/'+path+' ที่ Commit นี้');
    await authorize();
    const {data}=await client.request('GET','/repos/'+repository+'/git/blobs/'+entry.sha);
    if (data.encoding!=='base64') throw Error('อ่านไบนารีไม่ได้');
    const result=Buffer.from(data.content,'base64');
    if (createHash('sha1').update('blob '+result.length+'\0').update(result).digest('hex')!==entry.sha)
      throw conflict('Git Blob ไม่ตรงกับ Commit');
    return result;
  }
  const story=JSON.parse(await bytes('story.json')),manifest=JSON.parse(await bytes('manifest.json'));
  const issues=storyGraph(story).issues;
  if (issues.length) throw Error(issues.join('\n'));
  const plans=[],assets={},files=[];
  for (const id of new Set(shotsOf(story).flatMap(s=>s.assets))) {
    if (!validId(id)) throw Error('Asset ID ไม่ถูกต้อง');
    const record=manifest[id];
    if (!record) {
      plans.push({id,path:'assets/'+id+'.png',kind:'image',prompt:'',refs:[]});
      continue;
    }
    const versions=Object.values(record.versions);
    const primary=record.kind ? record : record.versions[record.selected]||versions[0];
    if (!primary || !['image','audio','music','video'].includes(primary.kind)) throw Error('ชนิดสื่อไม่ถูกต้อง');
    const plan={id,path:assetPath(primary.path,primary.kind),kind:primary.kind,role:primary.role,refs:[],prompt:''};
    const asset=assets[id]={id,kind:primary.kind,versions:[],selected:record.versions[record.selected]?record.selected:undefined};
    plans.push(plan);
    for (const v of versions) {
      if (!Number.isSafeInteger(v.version) || v.version<1 || asset.versions.some(item=>item.version===v.version)) throw Error('เวอร์ชันซ้ำหรือไม่ถูกต้อง');
      const buffer=await bytes(assetPath(v.path,plan.kind));
      if (digest(buffer)!==v.hash) throw Error('แฮชไม่ตรงกับ Manifest '+id);
      const metadata=inspectMedia(buffer,{...plan,path:v.path});
      asset.versions.push({...metadata,version:v.version,hash:v.hash,approved:true,commit:snapshot.head,created:Date.now()});
      files.push(buffer);
    }
  }
  const next=command({...game,assets},{op:'save',revision:game.revision,story,plans});
  await authorize();
  for (const buffer of files) await store.saveBytes(login,game.pid,buffer);
  const generated=await gameFiles(store,login,next,assetsBinding,{compareImport:true});
  const managed={};
  for (const file of generated) {
    const sha=createHash('sha1').update('blob '+file.bytes.length+'\0').update(file.bytes).digest('hex');
    // Never silently take ownership of somebody else's customized runtime.
    if (byPath.get(file.path)?.sha===sha) managed[file.path]=sha;
  }
  return store.update(login,game.pid,live=>{
    if (live.revision!==game.revision || live.story || !live.permissions.read) throw conflict('โปรเจกต์เปลี่ยนแล้ว');
    next.git={files:managed,commit:snapshot.head,url:'https://github.com/'+repository+'/commit/'+snapshot.head};
    next.dirty=false;
    event(next,'GitHub','import',{commit:snapshot.head});
    return next;
  });
}
