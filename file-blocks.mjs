// File-block protocol: ให้โมเดลส่งไฟล์ที่แก้เป็นบล็อกข้อความใน "คำตอบเดียว" แล้วแอปเขียนไฟล์เอง
// ไม่ต้องพึ่ง tool calling → ใช้ได้กับทุกโมเดล และไม่มีรอบ tool เพิ่ม (ลด Model API Request)
//
// รูปแบบ:
//   <<<FILE: src/a.js>>>
//   ...เนื้อหาไฟล์ทั้งไฟล์...
//   <<<END>>>
//   <<<EDIT: src/b.js>>>
//   <<<<<<< SEARCH
//   ข้อความเดิมที่ต้องตรงเป๊ะและไม่ซ้ำ
//   =======
//   ข้อความใหม่
//   >>>>>>> REPLACE
//   <<<END>>>
//   <<<DELETE: old/file.js>>>

export const FILE_BLOCKS_NOTE = `

[File-Block Mode — ส่งงานทั้งหมดใน "คำตอบเดียว"]
ในโหมดนี้ไม่มีเครื่องมือให้เรียก ห้ามบอกว่าจะเรียก tool. ให้ส่งการแก้ไฟล์ทุกไฟล์เป็นบล็อกข้อความในคำตอบนี้เลย แอปจะอ่านบล็อกแล้วเขียนไฟล์จริงให้เอง.
รูปแบบที่ใช้ได้ (ห้ามครอบบล็อกด้วย code fence):
<<<FILE: relative/path.js>>>
(เนื้อหาไฟล์ทั้งไฟล์)
<<<END>>>

<<<EDIT: relative/path.js>>>
<<<<<<< SEARCH
(ข้อความเดิมที่ตรงเป๊ะและเจอแค่ที่เดียวในไฟล์)
=======
(ข้อความใหม่)
>>>>>>> REPLACE
<<<END>>>

<<<DELETE: relative/path.js>>>
กฎ:
- ไฟล์เล็กหรือแก้เยอะให้ใช้ FILE (เขียนทั้งไฟล์); ไฟล์ใหญ่ที่แก้นิดเดียวให้ใช้ EDIT เพื่อประหยัด output. EDIT หนึ่งบล็อกมี SEARCH/REPLACE ได้หลายคู่.
- ใช้ WORKSPACE_PRELOAD เป็นเนื้อหาไฟล์ปัจจุบัน; ถ้าไฟล์ที่ต้องแก้ไม่อยู่ใน preload ให้ใช้ FILE เขียนทั้งไฟล์ใหม่เท่านั้นเมื่อมั่นใจเนื้อหา มิฉะนั้นแจ้งผู้ใช้.
- ก่อนบล็อกแรกเขียนสรุปแผนสั้นๆ ได้ แต่ห้ามเขียนรายงานว่าแก้เสร็จ/ผ่านเทสต์ — แอปจะรายงานผลจริงเอง. ห้ามอ้างว่ารันเทสต์ถ้าไม่ได้รัน.
- รวมทุกไฟล์ของทั้งคำสั่งผู้ใช้ในคำตอบเดียว; ไม่ต้องขออนุมัติและไม่ต้องหยุดถามระหว่างทาง.
- path ต้องเป็น relative ไม่ว่าง และห้ามแตะไฟล์ลับ (.env, key).`;

// ถ้าโมเดลที่ใช้โหมด tools ตอบเป็นบล็อกเอง ก็ยังรับได้ (ไม่เสีย request): เพิ่มโน้ตสั้นๆ นี้ใน prompt แบบ tools
export const FILE_BLOCKS_FALLBACK_NOTE = `

[Fallback ถ้าเรียกเครื่องมือไม่ได้] ปกติให้เรียก local_write_files. เฉพาะเมื่อคุณเรียก tool ไม่ได้จริงๆ ให้ส่งไฟล์เป็นบล็อก <<<FILE: path>>>…<<<END>>> (ทั้งไฟล์) หรือ <<<EDIT: path>>> SEARCH/REPLACE <<<END>>> หรือ <<<DELETE: path>>> ในคำตอบเดียว — แอปจะเขียนให้. ห้ามรายงานว่าแก้เสร็จถ้าไม่ได้เรียก tool และไม่ได้ส่งบล็อก.`;

const OPEN = /^[ \t]*<<<(FILE|EDIT|DELETE):\s*(.+?)\s*(?:>>>)?[ \t]*$/;
const END = /^[ \t]*<<<END>>>[ \t]*$/;

const stripFence = body => {
  const m = /^\s*```[^\n]*\n([\s\S]*?)\n```\s*$/.exec(body);
  return m ? m[1] : body;
};

const cleanPath = p => String(p || '').trim().replace(/^[`'"]+|[`'"]+$/g, '').replace(/\\/g, '/').replace(/^\.\//, '');
export const isSafeRelPath = p => !!p && !p.startsWith('/') && !/^[a-z]:/i.test(p) && !p.split('/').includes('..') && !/\0/.test(p);

export function parseEditPairs(body) {
  const pairs = [];
  const re = /<{7} SEARCH\r?\n([\s\S]*?)\r?\n={7}\r?\n([\s\S]*?)\r?\n>{7} REPLACE/g;
  let m;
  while ((m = re.exec(body))) pairs.push({ old_str: m[1], new_str: m[2] });
  return pairs;
}

// คืน { blocks:[{kind,path,content?,edits?}], incomplete:{kind,path}|null, invalid:[{path,reason}] }
// บล็อกที่ไม่มี <<<END>>> (ถูกตัดเพราะ output เต็ม) จะไม่ถูกนำไปเขียน
export function parseFileBlocks(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [], invalid = [];
  let cur = null;
  const finish = () => {
    if (!cur) return;
    const path = cleanPath(cur.path);
    if (!isSafeRelPath(path)) invalid.push({ path: cur.path, reason: 'path ไม่ถูกต้อง' });
    else if (cur.kind === 'FILE') blocks.push({ kind: 'FILE', path, content: stripFence(cur.body.join('\n')) });
    else if (cur.kind === 'EDIT') {
      const edits = parseEditPairs(cur.body.join('\n'));
      if (edits.length) blocks.push({ kind: 'EDIT', path, edits }); else invalid.push({ path, reason: 'EDIT ไม่มีคู่ SEARCH/REPLACE ที่ครบ' });
    }
    cur = null;
  };
  for (const line of lines) {
    if (cur) {
      if (END.test(line)) { finish(); continue; }
      cur.body.push(line);
      continue;
    }
    const o = OPEN.exec(line);
    if (!o) continue;
    const kind = o[1];
    if (kind === 'DELETE') {
      const path = cleanPath(o[2]);
      if (isSafeRelPath(path)) blocks.push({ kind: 'DELETE', path }); else invalid.push({ path: o[2], reason: 'path ไม่ถูกต้อง' });
      continue;
    }
    cur = { kind, path: o[2], body: [] };
  }
  const incomplete = cur ? { kind: cur.kind, path: cleanPath(cur.path) } : null;
  return { blocks, incomplete, invalid };
}

// แปลงบล็อก → files[] ของ local_write_files (รวมบล็อกที่ path เดียวกัน: FILE ล่าสุดทับ, EDIT ต่อกัน)
export function blocksToWriteFiles(blocks) {
  const map = new Map();
  for (const b of blocks) {
    if (b.kind === 'DELETE') { map.set(b.path, { path: b.path, delete: true }); continue; }
    if (b.kind === 'FILE') { map.set(b.path, { path: b.path, content: b.content }); continue; }
    const prev = map.get(b.path);
    if (prev && typeof prev.content === 'string') {
      // EDIT ต่อจาก FILE ในรอบเดียวกัน → ประกอบลงเนื้อหา
      let content = prev.content;
      for (const e of b.edits) {
        const n = content.split(e.old_str).length - 1;
        if (n === 1) content = content.replace(e.old_str, () => e.new_str);
        else { map.set(b.path, { ...prev, content, editError: `EDIT ไม่พบ/ซ้ำ ${n} จุด` }); content = null; break; }
      }
      if (content !== null) map.set(b.path, { path: b.path, content });
    } else if (prev && prev.edits) prev.edits.push(...b.edits);
    else map.set(b.path, { path: b.path, edits: [...b.edits] });
  }
  return [...map.values()];
}

export const hasFileBlocks = text => /^[ \t]*<<<(?:FILE|EDIT|DELETE):\s*\S/m.test(String(text || ''));

// ข้อความ summary จริงที่แอปรายงาน (ไม่ใช่คำของโมเดล)
export function summarizeBlockWrite({ files, invalid = [], incomplete = null }) {
  const w = files.filter(f => typeof f.content === 'string').map(f => f.path);
  const e = files.filter(f => f.edits).map(f => f.path);
  const d = files.filter(f => f.delete).map(f => f.path);
  const lines = ['✅ แอปเขียนไฟล์จากบล็อกแล้ว (ไม่มีรอบ tool เพิ่ม)'];
  if (w.length) lines.push('+ เขียนทั้งไฟล์: ' + w.join(', '));
  if (e.length) lines.push('✎ แก้บางส่วน: ' + e.join(', '));
  if (d.length) lines.push('− ลบ: ' + d.join(', '));
  for (const x of invalid) lines.push(`⚠ ข้าม ${x.path || '(ไม่มี path)'}: ${x.reason}`);
  if (incomplete) lines.push(`⚠ บล็อก ${incomplete.kind} ${incomplete.path} ถูกตัดกลางคัน (output เต็ม) — ไม่ได้เขียนไฟล์นี้`);
  return lines.join('\n');
}

// โปรไฟล์ความสามารถโมเดล: 'tools' | 'blocks'; เก็บใน memory ของโปรเซส (ไม่เสีย request)
const profiles = new Map();
export const profileKey = (p) => `${p?.type || ''}|${p?.base || ''}|${p?.model || ''}`;
export const getToolProfile = p => profiles.get(profileKey(p)) || null;
export const setToolProfile = (p, v) => { if (v === 'tools' || v === 'blocks') profiles.set(profileKey(p), v); };
export const clearToolProfiles = () => profiles.clear();

// เลือกสไตล์ Agent: ตั้งด้วย env AGENT_STYLE=auto|tools|blocks (ค่าเริ่ม auto)
export function chooseAgentStyle({ envStyle = 'auto', profile = null } = {}) {
  const e = String(envStyle || 'auto').toLowerCase();
  if (e === 'tools' || e === 'blocks') return e;
  return profile === 'blocks' ? 'blocks' : 'tools';
}
