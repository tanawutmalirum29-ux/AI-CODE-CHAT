import {shotsOf,storyGraph} from '../../public/game-story.mjs';
import {command,current,snapshotOf} from './game-project.mjs';
import {assetBytes} from './game-queue.mjs';
import {conflict} from './game-store.mjs';

// Patch one existing record. Editing a parent never replaces its children.
// Impact is based on actual links before and after the proposed change.
export function editRecord(g,a,actor) {
  if (!g.story || a.revision!==g.revision) throw conflict('โหลดบทล่าสุดก่อนแก้ไข');
  const {story,plans}=structuredClone(snapshotOf(g));
  const chapters=story.chapters,scenes=chapters.flatMap(c=>c.scenes),shots=shotsOf(story);
  const record={
    chapter:chapters,scene:scenes,shot:shots,character:story.characters,location:story.locations,plan:plans
  }[a.kind]?.find?.(node=>node.id===a.id);
  if (!record) throw Error('ไม่พบรายการที่ต้องการแก้ไข');
  const patch=JSON.parse(a.json);
  if (!patch || typeof patch!=='object' || Array.isArray(patch) ||
      Object.keys(patch).some(k=>['id','scenes','shots','chapters','__proto__','constructor','prototype'].includes(k)))
    throw Error('เลือกแก้เฉพาะข้อมูลของรายการเดียวโดยรักษา ID และรายการย่อย');
  const fields=Object.keys(patch).filter(k=>JSON.stringify(record[k])!==JSON.stringify(patch[k]));
  if (!fields.length) throw Error('ไม่มีการเปลี่ยนแปลง');
  const impact=new Set();
  function collect() {
    if (a.kind==='chapter') for (const scene of record.scenes) for (const s of scene.shots) impact.add(s.id);
    if (a.kind==='scene') for (const s of record.shots) impact.add(s.id);
    for (const [index,s] of shots.entries()) {
      if (a.kind==='plan' && s.assets.includes(a.id) ||
          a.kind==='character' && s.character===a.id ||
          a.kind==='location' && s.location===a.id ||
          a.kind==='shot' && (s.id===a.id || s.next===a.id || s.choices.some(c=>c.to===a.id) ||
            (!s.ending && !s.next && !s.choices.length && shots[index+1]?.id===a.id))) impact.add(s.id);
    }
  }
  collect();
  Object.assign(record,patch);
  const candidate=command(structuredClone(g),{op:'save',revision:a.revision,story,plans,produce:false},actor);
  collect();
  const result={kind:a.kind,id:a.id,fields,shots:[...impact],
    dependentPlans:a.kind==='plan'?plans.filter(p=>p.refs.includes(a.id)).map(p=>p.id):[],
    issues:storyGraph(story).issues,revision:candidate.revision};
  Object.assign(candidate.events.at(-1),{action:'patch',...result});
  return {candidate,result};
}

export async function checkProject(store,login,g) {
  if (!g.story) throw Error('ยังไม่มีบท');
  const graph=storyGraph(g.story);
  const media=[],seen=new Set();
  for (const s of shotsOf(g.story)) for (const id of s.assets) {
    const v=current(g.assets[id],s.versions?.[id]);
    const key=id+'@'+(v?.version||'');
    if (seen.has(key)) continue;
    seen.add(key);
    const item={id,version:v?.version,path:g.plans.find(p=>p.id===id)?.path};
    if (v?.playback && v.playback!=='decoded') item.status='Video '+v.playback;
    else if (!v?.approved) item.status=v?'Review':'Missing';
    else {
      try {
        item.bytes=(await assetBytes(store,login,g.pid,v)).length;
        item.hash=v.hash;item.status='Verified';
      } catch {item.status='Unreadable';}
    }
    media.push(item);
  }
  return {revision:g.revision,...graph,media,ready:!graph.issues.length && media.every(v=>v.status==='Verified')};
}
