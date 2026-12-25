import fs from 'node:fs/promises';
import {current} from './game-project.mjs';
import {assetBytes} from './game-queue.mjs';
import {storyGraph,shotsOf} from '../../public/game-story.mjs';
import {redactSensitiveText} from '../runtime/data-crypto.js';

export async function gameFiles(store,l,g,assetsBinding,{compareImport=false}={}) {
  if (!g.story) throw Error('ยังไม่มีบท');
  const {issues}=storyGraph(g.story);
  if (issues.length) throw Error(issues.join('\n'));
  const source=async name=>{
    if (assetsBinding) {
      const r=await assetsBinding.fetch('https://assets.local/'+name);
      if (!r.ok) throw Error('ไม่พบ '+name);
      return r.text();
    }
    return fs.readFile(new URL('../../public/'+name,import.meta.url),'utf8');
  };
  const files=[], paths=new Set(), manifest={};
  function add(path,bytes) {
    if (paths.has(path.toLowerCase())) throw Error('พาธชนกัน '+path);
    paths.add(path.toLowerCase());
    files.push({path:'game/'+path,bytes:Buffer.from(bytes)});
  }
  for (const s of shotsOf(g.story)) for (const id of s.assets) {
    const asset=g.assets[id],plan=g.plans.find(p=>p.id===id);
    const v=current(asset,s.versions?.[id] ?? asset?.selected);
    const entry=manifest[id] ||= {selected:asset?.selected,kind:plan.kind,role:plan.role,path:plan.path,versions:{}};
    if (!v?.approved) {
      entry.status=g.jobs.findLast(j=>j.asset===id)?.status||'Draft';
      continue;
    }
    if (!compareImport && v.mime.startsWith('video/') && v.playback!=='decoded') throw Error('รอตรวจการเล่นวิดีโอ '+id);
    if (entry.versions[v.version]) continue;
    const path=v.version===asset.selected?plan.path:plan.path.replace(/(\.[^.]+)$/, '-v'+v.version+'$1');
    add(path,await assetBytes(store,l,g.pid,v));
    entry.versions[v.version]={version:v.version,hash:v.hash,mime:v.mime,path,role:plan.role,kind:plan.kind};
  }
  const story=JSON.stringify(g.story), media=JSON.stringify(manifest);
  if ([story,media].some(text=>redactSensitiveText(text)!==text || /https?:\/\/|data:.*;base64,|"(?:apiKey|token|password|secret)"\s*:/i.test(text)))
    throw Error('ตรวจ URL หรือข้อมูลลับก่อนส่งออก');
  const [engine,player,css]=await Promise.all(['game-story.mjs','game-player.mjs','game-player.css'].map(source));
  const code=(engine+'\n'+player).replace(/^import .*;$/gm,'').replace(/^export /gm,'');
  add('game.js',code+'\nconst story='+story+', manifest='+media+';\n'+
    'document.title=story.title;\nplayer(document.querySelector("main"),story,(id,v)=>manifest[id]?.versions[v ?? manifest[id].selected] || {status:manifest[id]?.status});\n');
  add('game.css',css+'\nhtml,body{width:100%;height:100%;margin:0;overflow:hidden;overscroll-behavior:none}body{position:fixed;inset:0;height:100dvh;background:#101625}main{position:relative;box-sizing:border-box;max-width:1100px;width:100%;height:100%;margin:0 auto;padding:max(8px,env(safe-area-inset-top)) max(8px,env(safe-area-inset-right)) max(8px,env(safe-area-inset-bottom)) max(8px,env(safe-area-inset-left));overflow:hidden}main .vn-stage{height:100%}');
  add('story.json',story);
  add('manifest.json',media);
  add('index.html','<!doctype html><html lang="th"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><link rel="stylesheet" href="game.css"><title>Game</title><main></main><script src="game.js"></script></html>');
  return files;
}
