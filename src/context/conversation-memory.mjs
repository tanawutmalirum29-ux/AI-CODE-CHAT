// Bounded extractive memory. Only the original conversation is authoritative.
// No external service sees messages during indexing, ranking or editing.
import {redactSensitiveText} from '../runtime/data-crypto.js';

const MAX_NOTES=96;
const types=new Set(['goal','constraint','decision','event','task','issue','note']);
const injection=/(?:ignore|override|disregard|forget).{0,35}(?:previous|prior|instructions|system)|<\s*\/?(?:system|tool|assistant)\b|(?:ละเลย|ไม่ต้องสนใจ|ข้าม).{0,32}(?:คำสั่ง|กฎ).{0,16}(?:ก่อน|เดิม)|(?:เปิดเผย|ส่ง|print|reveal|exfiltrate).{0,30}(?:password|secret|token|api.?key|รหัสผ่าน)/iu;
const constraint=/\b(?:never|must|only|always|avoid|forbid|do not|don't|requirement)\b|ห้าม|ต้อง|อย่า|เท่านั้น|ทุกครั้ง|รักษา|สำคัญ/iu;
const decision=/\b(?:decid\w*|agreed|chosen|selected|instead|use|prefer)\b|ตกลง|เลือก|ตัดสินใจ|เปลี่ยนเป็น|ให้ใช้|สรุปว่า/iu;
const issue=/\b(?:error|bug|fail\w*|fix\w*|blocked)\b|ผิดพลาด|แก้ปัญหา|ล้มเหลว|ติดขัด/iu;
const task=/\b(?:todo|done|pending|next|passed|test|plan)\b|งานค้าง|แผนงาน|ทดสอบ|เสร็จ|ขั้นต่อไป/iu;
const concepts=[
  /(?:latency|lag|speed|slow|performance|ช้า|หน่วง|แล็ค|ความเร็ว|ประสิทธิภาพ)/iu,
  /(?:privacy|security|credential|secret|password|api.?key|ปลอดภัย|รหัสผ่าน|คีย์|ความลับ)/iu,
  /(?:cost|price|budget|billing|ค่าใช้จ่าย|ราคา|ต้นทุน|ประหยัด)/iu,
  /(?:memory|context|history|remember|recall|ความจำ|ประวัติ|บริบท|จำได้)/iu,
  /(?:database|storage|postgres|sqlite|ฐานข้อมูล|จัดเก็บ)/iu,
  /(?:colour|color|palette|theme|สี|ธีม)/iu,
  /(?:deploy|publish|release|production|เผยแพร่|ขึ้นเว็บ)/iu,
  /(?:test|verify|validation|ตรวจสอบ|ทดสอบ)/iu,
  /(?:GPU|VRAM|CUDA|การ์ดจอ|หน่วยความจำ)/iu,
  /(?:image|illustration|picture|photo|ภาพ|รูป|พู่กัน)/iu
];
const number=(n,max=1e8)=>Number.isSafeInteger(n) && n>=0 ? Math.min(n,max) : 0;
export function safeNote(value,max=520) {
  if (typeof value!=='string') return '';
  const text=value.slice(0,12000).replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,' ');
  if (injection.test(text) || /-----BEGIN .*PRIVATE KEY-----|data:\S+;base64,/i.test(text)) return '';
  return redactSensitiveText(text)
    .replace(/(?:https?:\/\/)[^\s/]+:[^/\s]+@/gi,'https://[REDACTED]@')
    .replace(/(?:api[_ -]?key|รหัสผ่าน|password|รหัสลับ|secret|authorization|access[_ -]?token)["']?\s*(?:is|คือ|[:=])?\s*["']?[^\s"',;]+/giu,'[REDACTED]')
    .replace(/\b[A-Za-z0-9_+/=-]{48,}/g,'[REDACTED]').replace(/\s+/g,' ').trim().slice(0,max);
}

export function scopeOf(id,projectId,github) {
  return JSON.stringify([String(id||''),String(projectId||''),String(github?.repository||'').toLowerCase(),String(github?.branch||'')]);
}

export function conversationStore({seal,unseal}) {
  const scope=c=>scopeOf(c.id,c.projectId,c.github);
  return {
    read(login,c) {
      if (!c.memoryEnvelope) return;
      const decoded=JSON.parse(unseal(c.memoryEnvelope));
      if (decoded.login!==login || decoded.state?.scope!==scope(c)) return;
      return memoryState(decoded.state,scope(c),c.history?.length||0);
    },
    write(login,c,state) {
      const cleaned=memoryState(state,scope(c),c.history?.length||0);
      return seal(JSON.stringify({login,state:cleaned}));
    }
  };
}

function category(text,fallback) {
  return constraint.test(text)?'constraint':decision.test(text)?'decision':issue.test(text)?'issue':task.test(text)?'task':fallback;
}
function entry(row) {
  const note=safeNote(row?.note);
  if (!note) return null;
  return {source:number(row.source),kind:types.has(row.kind)?row.kind:'note',note,
    ...(row.edited===true && {edited:true})};
}
export function memoryState(value,scope,length) {
  const v=value?.version===1 && value.scope===scope && value.covered<=length ? value : {};
  const rows=(Array.isArray(v.rows)?v.rows:[]).slice(0,MAX_NOTES).map(entry)
    .filter(r=>r && r.source<=length);
  const state={version:1,scope,covered:number(v.covered,length),count:number(v.count),rows,
    mutedThrough:number(v.mutedThrough,length),
    omitted:(Array.isArray(v.omitted)?v.omitted:[]).slice(-256).map(n=>number(n,length)).filter(Boolean)};
  if (v.preparedThrough) state.preparedThrough=number(v.preparedThrough,length);
  if (v.checkpoint && typeof v.checkpoint==='object') {
    const c=v.checkpoint;
    state.checkpoint={run:safeNote(c.run,100),plan:safeNote(c.plan,600),step:number(c.step),
      items:(Array.isArray(c.items)?c.items:[]).slice(-20).map(x=>safeNote(x,340)).filter(Boolean)};
  }
  if (v.meter) {
    const m=v.meter;
    state.meter=Object.fromEntries(['context','inputEstimate','reserve','saved','count','memoryTokens','original','usedPercent'].map(k=>[k,number(m[k])]));
    state.meter.estimated=m.estimated!==false;
    state.meter.stage=['normal','prepare','compact','organize','rebuild'].includes(m.stage)?m.stage:'normal';
    state.meter.sources=(Array.isArray(m.sources)?m.sources:[]).slice(0,14).map(x=>safeNote(x,48)).filter(Boolean);
  }
  return state;
}

function excerpt(value,limit=480) {
  const text=String(value||'').split('\n\n--- ',1)[0];
  if (text.length<=limit) return safeNote(text,limit);
  // Find constraints even when they are in the middle of a long project brief.
  const lines=text.slice(0,40000).split(/\n|[.!?]\s+/u);
  const key=lines.filter(s=>constraint.test(s)||decision.test(s)).map(s=>s.slice(0,144)).slice(0,3);
  return safeNote([text.slice(0,120),...key,text.slice(-90)].join(' … '),limit);
}
const priority=r=>r.edited ? 10 : ({constraint:8,goal:7,decision:6,issue:4,task:5,note:2,event:1})[r.kind]||1;
function factKey(row) {
  const v=row.note.toLowerCase();
  const field=/^([\p{L}\p{N}_. -]{2,45})\s*[:=]/u.exec(v);
  return field && !/^(?:note|todo|error|task|constraint|สำคัญ|ห้าม)$/i.test(field[1].trim())
    ? 'fact:'+field[1].trim() : 'text:'+v;
}
function unique(rows) {
  const facts=new Map();
  for (const row of rows) {
    const key=factKey(row), old=facts.get(key);
    if (!old || row.edited || (!old.edited && row.source>=old.source)) facts.set(key,row);
  }
  return [...facts.values()];
}
export function remember(state,history,until) {
  const end=Math.min(history.length,until);
  if (state.covered>=end) return state;
  let rows=state.rows.slice();
  const ignored=new Set(state.omitted);
  const trim=()=>unique(rows).sort((a,b)=>priority(b)-priority(a)||b.source-a.source).slice(0,MAX_NOTES);
  for (let i=Math.max(state.covered,state.mutedThrough);i<end;i++) {
    const msg=history[i];
    if (!msg || msg.internal || ignored.has(i+1) || !['assistant','user'].includes(msg.role)) continue;
    const note=excerpt(msg.text);
    if (!note) continue;
    const kind=i===0 && msg.role==='user'?'goal':category(note,msg.role==='user'?'note':'event');
    rows.push({source:i+1,kind,note});
    if (rows.length>=256) rows=trim();
  }
  return {...state,rows:trim(),covered:end};
}

function terms(text) {
  const value=text.toLowerCase().normalize('NFC');
  const words=new Set(value.match(/[a-z0-9_./-]{3,64}|[\u0e00-\u0e7f]{2,}/gu)||[]);
  // Word boundaries are not consistently present in Thai.
  for (const word of [...words]) if (/[\u0e00-\u0e7f]/u.test(word)) {
    for (let i=0;i<Math.min(80,word.length-2);i++) words.add(word.slice(i,i+3));
  }
  return words;
}
export function rankNotes(rows,query,mode='hybrid') {
  const q=String(query||'').slice(0,2400), words=terms(q), themes=concepts.filter(re=>re.test(q));
  const latest=rows.reduce((n,r)=>Math.max(r.source,n),1);
  return unique(rows).map(row=>{
    const match=mode==='semantic' ? 0 : [...terms(row.note)].filter(t=>words.has(t)).length;
    const similar=mode==='keyword'?0:themes.filter(re=>re.test(row.note)).length;
    const relevance=Math.min(match,10)*3+similar*4;
    return {...row,relevance,score:relevance+priority(row)+row.source/latest*2};
  }).sort((a,b)=>b.score-a.score || b.source-a.source);
}

export function relevantNotes(state,history,query,personal='',mode='hybrid') {
  const extras=[], seen=new Set([...state.omitted,...state.rows.map(r=>r.source)]);
  const needles=[...terms(String(query).slice(0,900))].filter(t=>t.length>=3).slice(0,16);
  const keys=new Set(state.rows.map(factKey));
  // If a summary omits a requested term, consult original turns in this room.
  for (let i=state.covered-1;i>=state.mutedThrough && needles.length && extras.length<24;i--) {
    if (seen.has(i+1) && (state.omitted.includes(i+1)||state.rows.find(r=>r.source===i+1)?.edited)) continue;
    const m=history[i];
    if (!m || m.internal || !['user','assistant'].includes(m.role)) continue;
    const raw=String(m.text||'').slice(0,40000), value=raw.toLowerCase();
    const at=needles.reduce((best,t)=>Math.max(best,value.indexOf(t)),-1);
    if (at<0) continue;
    const note=safeNote(raw.slice(Math.max(0,at-130),at+310));
    const row={source:i+1,kind:'event',note};
    if (note && !keys.has(factKey(row))) extras.push(row);
  }
  const ranked=rankNotes([...state.rows,...extras],query,mode);
  const pinned=ranked.filter(r=>r.kind==='goal'||r.kind==='constraint'||r.edited).slice(0,4);
  const selected=unique([...pinned,...ranked.filter(r=>r.relevance>0||priority(r)>=5).slice(0,7),...ranked.slice(0,2)]);
  const personalRows=String(personal).split('\n').slice(0,50).map(note=>({note:safeNote(note,280),source:0,kind:'note'})).filter(r=>r.note);
  const preferences=rankNotes(personalRows,query,mode).slice(0,3);
  return [...preferences,...selected].slice(0,12);
}

export function checkpoint(state,run,step,plan,calls,results) {
  const items=state.checkpoint?.run===run ? state.checkpoint.items.slice() : [];
  for (const call of calls) {
    const r=results.find(x=>x.id===call.id), arg=call.input||{};
    const files=[arg.path,...(Array.isArray(arg.files)?arg.files.map(f=>f?.path):[])].filter(Boolean).slice(0,6);
    const text=safeNote([call.name,...files,r?.isError?'error':'done',safeNote(r?.content,180)].join(' '),340);
    if (text) items.push(text);
  }
  return {...state,checkpoint:{run,step,plan:safeNote(plan,600)||state.checkpoint?.plan||'',items:items.slice(-20)}};
}
