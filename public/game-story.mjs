// Shared by the editor, server validation, and the portable game.
export const shotTypes = ['Text','Dialogue','Image','Video','Animation','Player Choice','Gameplay Event','Transition'];
export const shotsOf = story => story.chapters.flatMap(c => c.scenes.flatMap(s => s.shots));
export const validId = id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(id) &&
  !Object.hasOwn(Object.prototype,id);

export function validateStory(story) {
  const ids = new Set();
  function register(node) {
    if (!validId(node.id) || ids.has(node.id)) throw Error('ID ซ้ำหรือไม่ถูกต้อง '+node.id);
    ids.add(node.id);
  }
  function variables(values = {},condition=false) {
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw Error('ตัวแปรต้องเป็น object');
    for (const [k,v] of Object.entries(values)) {
      if (!validId(k)) throw Error('ตัวแปรไม่ถูกต้อง '+k);
      if (condition && v && typeof v==='object' && !Array.isArray(v)) {
        const tests=Object.entries(v);
        if (!tests.length || tests.some(([op,n])=>!Object.hasOwn(comparisons,op) || !Number.isFinite(n)))
          throw Error('เงื่อนไข '+k+' ใช้ gt, gte, lt, lte กับตัวเลข');
      } else if (!['string','number','boolean'].includes(typeof v)) throw Error('ตัวแปรไม่ถูกต้อง '+k);
    }
  }
  variables(story.variables);
  for (const node of [...story.characters,...story.locations]) register(node);
  for (const chapter of story.chapters) {
    register(chapter);
    for (const scene of chapter.scenes) {
      register(scene);
      variables(scene.when,true);
      for (const shot of scene.shots) {
        register(shot);
        if (!shotTypes.includes(shot.type) || typeof shot.text !== 'string') throw Error('ตรวจชนิดและบทของ '+shot.id);
        if (!Array.isArray(shot.assets) || !shot.assets.every(validId)) throw Error('Asset ID ไม่ถูกต้อง');
        for (const [id,v] of Object.entries(shot.versions || {})) {
          if (!shot.assets.includes(id) || !Number.isSafeInteger(v) || v < 1) throw Error('เวอร์ชันไม่ถูกต้อง');
        }
        if (!Array.isArray(shot.choices)) throw Error('choices ต้องเป็นรายการ');
        for (const step of [shot,...shot.choices]) {
          variables(step.when,true); variables(step.set); variables(step.add);
          if (Object.values(step.add || {}).some(n => !Number.isFinite(n))) throw Error('add ต้องเป็นตัวเลข');
          if (step !== shot && (!step.label || !validId(step.to))) throw Error('ตัวเลือกต้องมีชื่อและปลายทาง');
        }
      }
    }
  }
  if (!shotsOf(story).length) throw Error('ต้องมีอย่างน้อยหนึ่งช็อต');
  return story;
}

function apply(vars,step) {
  const next = {...vars,...step.set};
  for (const [k,n] of Object.entries(step.add || {})) next[k] = (Number(next[k]) || 0) + n;
  return next;
}
const comparisons={gt:(a,b)=>a>b,gte:(a,b)=>a>=b,lt:(a,b)=>a<b,lte:(a,b)=>a<=b};
function blocked(vars,when) {
  const failures=[];
  for (const [key,expected] of Object.entries(when||{})) {
    const value=vars[key];
    const ok=expected && typeof expected==='object'?
      Number.isFinite(value) && Object.entries(expected).every(([op,n])=>comparisons[op](value,n)):value===expected;
    if (!ok) failures.push(key+' = '+(value??'∅')+' (ต้องเป็น '+JSON.stringify(expected)+')');
  }
  return failures;
}

export function gameEngine(story) {
  const shots = shotsOf(story);
  const sceneByShot = new Map();
  for (const chapter of story.chapters) for (const scene of chapter.scenes)
    for (const shot of scene.shots) sceneByShot.set(shot.id, scene);
  const lookup = new Map(shots.map((shot,i) => [shot.id,{shot,i}]));
  function enter(id = shots[0].id, before = story.variables || {}) {
    const {shot,i} = lookup.get(id) || {};
    if (!shot) throw Error('ไม่พบช็อต '+id);
    const vars = apply(before,shot);
    const to = shot.next || shots[i+1]?.id;
    const options = shot.choices.length ? shot.choices : shot.ending || !to ? [] : [{label:'ต่อไป',to}];
    const choices = options.map(option => {
      const after = apply(vars,option), dest = lookup.get(option.to)?.shot;
      const reasons = blocked(vars, option.when);
      if (!dest) reasons.push('ไม่พบช็อต '+option.to);
      else reasons.push(...blocked(after,sceneByShot.get(dest.id).when),...blocked(after,dest.when));
      return {label:option.label,to:option.to,after,reasons};
    });
    const entryReasons=[...blocked(before,sceneByShot.get(id).when),...blocked(before,shot.when)];
    return {shot, before, vars, choices,entryReasons};
  }
  return {enter, shots};
}

// Walk distinct variable states. Bounded for games with unbounded counters.
export function storyGraph(story) {
  const {enter,shots} = gameEngine(validateStory(story));
  const visited = new Set(), reached = new Set(), issues = new Set(), edges = [];
  for (const {id} of shots) for (const c of enter(id).choices) {
    edges.push({from:id,to:c.to,label:c.label});
    if (!shots.some(s => s.id === c.to)) issues.add(id+' → '+c.to+' ไม่มีปลายทาง');
  }
  const start=enter(),todo = [start];
  if (start.entryReasons.length) issues.add('เข้าเกมไม่ได้ '+start.entryReasons.join(', '));
  for (const s of shots) {
    if (s.character && !story.characters.some(c=>c.id===s.character)) issues.add(s.id+' ไม่พบตัวละคร '+s.character);
    if (s.location && !story.locations.some(l=>l.id===s.location)) issues.add(s.id+' ไม่พบสถานที่ '+s.location);
    if (s.ending && (s.choices.length||s.next)) issues.add(s.id+' มีปลายทางต่อจากตอนจบ');
  }
  while (todo.length && visited.size < 2000) {
    const state = todo.pop(), id = state.shot.id;
    const key = JSON.stringify([id,state.vars]);
    if (visited.has(key)) continue;
    visited.add(key); reached.add(id);
    const enabled = state.choices.filter(c => !c.reasons.length);
    if (!enabled.length && state.choices.length) issues.add(id+' ไม่มีทางไปต่อ '+JSON.stringify(state.vars));
    for (const c of enabled) todo.push(enter(c.to,c.after));
  }
  if (todo.length) issues.add('ตรวจได้บางส่วน เนื่องจากมีสถานะเกิน 2,000 แบบ');
  else for (const {id} of shots) if (!reached.has(id)) issues.add('ไปไม่ถึง '+id);
  return {edges,issues:[...issues]};
}
