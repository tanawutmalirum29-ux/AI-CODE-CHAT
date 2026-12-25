import fs from 'node:fs';
import { isWorker, scopedMap } from '../runtime/worker-runtime.mjs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { redactSensitiveText } from '../runtime/data-crypto.js';
import { createUnifiedDiff, createImageActivityPreview, ACTIVITY_IMAGE_BUDGET } from './activity-diff.mjs';
import { reviewWrittenFile } from './code-analysis.mjs';

// Workers cannot spawn Node for syntax checks. Parse without executing user code;
// the original node --check path stays in place for Node/AWS deployments.
const workerSyntax = isWorker ? await import('acorn') : null;

function removePath(file,options={}) { if(isWorker) { if(!fs.existsSync(file)) return; const {force,...rest}=options; return fs.rmSync(file,rest); } return fs.rmSync(file,options); }
const ROOT = path.resolve(process.env.LOCAL_WORKSPACE_DIR || path.join(process.env.DATA_DIR || './data', 'workspaces'));
const mb = (name, fallback) => Math.max(0, Number(process.env[name]) || fallback) * 1024 * 1024;
// Import/workspace capacity is raised substantially. ZIP32's 65,535-entry
// ceiling and finite memory/disk remain technical format/host boundaries.
const MAX_ZIP = mb('LOCAL_WORKSPACE_MAX_ZIP_MB', 512), MAX_TOTAL = mb('LOCAL_WORKSPACE_MAX_TOTAL_MB', 2048), MAX_FILES = 65535, MAX_FILE = mb('LOCAL_WORKSPACE_MAX_FILE_MB', 1024);
const crcTable = (() => { const t = new Uint32Array(256); for (let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;t[n]=c>>>0;}return t; })();
const crc32 = typeof zlib.crc32 === 'function' ? (b => zlib.crc32(b) >>> 0) : (b => { let c=0xffffffff; for(const x of b)c=crcTable[(c^x)&255]^(c>>>8); return (c^0xffffffff)>>>0; }); // zlib.crc32 เร็วและไม่บล็อกนาน (Node ≥22.2)
const userDir = login => path.join(ROOT, crypto.createHash('sha256').update(String(login).toLowerCase()).digest('hex'));
const safePath = p => { p=String(p||'').replace(/\\/g,'/'); if(!p || p.startsWith('/') || /^[a-zA-Z]:/.test(p) || p.split('/').some(x=>!x || x==='.' || x==='..') || p.includes('\0')) throw new Error('พาธไฟล์ไม่ปลอดภัย: '+p); return p; };
const within = (rr,x) => x===rr || x.startsWith(rr+path.sep);
const resolve = (root,p) => { const rel=safePath(p); if(rel.split('/').includes('.git')) throw new Error('ไม่อนุญาตให้แก้ไข metadata ภายใน .git'); const out=path.resolve(root,...rel.split('/')); if(!within(root,out)) throw new Error('พาธอยู่นอก workspace');
  let probe=out; while(probe!==root && !fs.existsSync(probe)) probe=path.dirname(probe);
  let rp,rr; try{ rp=fs.realpathSync(probe); rr=fs.realpathSync(root); }catch{ return out; }
  if(!within(rr,rp)) throw new Error('พาธชี้ออกนอก workspace (symlink): '+rel); // symlink ที่สร้างระหว่างรันคำสั่ง
  return out; };
const ensureRoot = login => { const root=userDir(login); fs.mkdirSync(root,{recursive:true}); return root; };
const sensitivePath = p => /(^|\/)(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|id_rsa|id_ed25519|credentials?\.json|secrets?\.(?:json|ya?ml)|\.aws\/credentials|\.docker\/config\.json|[^/]+\.(?:pem|key|p12|pfx|token|secret|tfvars|keystore|jks|p8)|\.git-credentials|\.htpasswd|kubeconfig|service[-_]?account[^/]*\.json|\.ssh\/[^/]+)$/i.test(p) && !/\.example$/i.test(p);
const findEocd = b => { for(let i=b.length-22;i>=Math.max(0,b.length-65557);i--) if(b.readUInt32LE(i)===0x06054b50)return i; return -1; };
function unzip(buffer, root, maxZip = MAX_ZIP, allowEmpty = false) {
  if(buffer.length>maxZip) throw new Error(`ZIP ใหญ่เกิน ${(maxZip/1024/1024).toFixed(0)} MB`);
  const eocd=findEocd(buffer); if(eocd<0) throw new Error('ไฟล์ ZIP ไม่ถูกต้อง');
  const count=buffer.readUInt16LE(eocd+10), cdSize=buffer.readUInt32LE(eocd+12), cdOff=buffer.readUInt32LE(eocd+16);
  if(count>MAX_FILES || cdOff+cdSize>buffer.length) throw new Error('ZIP มีจำนวนไฟล์หรือโครงสร้างเกินขอบเขตที่รองรับ');
  let pos=cdOff,total=0,done=0;
  for(let n=0;n<count;n++){
    if(pos+46>cdOff+cdSize || buffer.readUInt32LE(pos)!==0x02014b50) throw new Error('ZIP central directory เสียหาย');
    const flags=buffer.readUInt16LE(pos+8),method=buffer.readUInt16LE(pos+10),crc=buffer.readUInt32LE(pos+16),csize=buffer.readUInt32LE(pos+20),usize=buffer.readUInt32LE(pos+24),nl=buffer.readUInt16LE(pos+28),el=buffer.readUInt16LE(pos+30),cl=buffer.readUInt16LE(pos+32),ext=buffer.readUInt32LE(pos+38),lo=buffer.readUInt32LE(pos+42);
    if(pos+46+nl+el+cl>cdOff+cdSize) throw new Error('ZIP central directory เสียหาย');
    const name=buffer.subarray(pos+46,pos+46+nl).toString('utf8').replace(/^(?:\.\/)+/,''); pos+=46+nl+el+cl;
    if(!name || name==='.' || name==='/') continue;
    if(flags&1) throw new Error('ไม่รองรับ ZIP ที่เข้ารหัสรหัสผ่าน');
    if(method!==0 && method!==8) throw new Error('ไม่รองรับ compression method '+method);
    if(usize>MAX_FILE || (csize && usize/csize>250)) throw new Error('ไฟล์ใน ZIP ใหญ่หรือบีบอัดผิดปกติ: '+name);
    const unixMode=ext>>>16, isSymlink=(unixMode&0xf000)===0xa000;
    if(isSymlink) throw new Error('ไม่อนุญาต symbolic link ใน ZIP: '+name);
    const isDir=name.endsWith('/'); const rel=safePath(isDir?name.slice(0,-1):name);
    if(rel.split('/').includes('.git')) continue;
    total+=usize; if(total>MAX_TOTAL) throw new Error(`ขนาดหลังแตก ZIP เกิน ${(MAX_TOTAL/1048576).toLocaleString()} MB ซึ่งเป็นขอบเขตหน่วยความจำ/พื้นที่จัดเก็บที่ผู้ดูแลกำหนด`);
    if(lo+30>cdOff || buffer.readUInt32LE(lo)!==0x04034b50) throw new Error('ZIP local header เสียหาย');
    const lnl=buffer.readUInt16LE(lo+26),lel=buffer.readUInt16LE(lo+28),start=lo+30+lnl+lel,compressed=buffer.subarray(start,start+csize);
    if(start+csize>buffer.length || start+csize>cdOff) throw new Error('ข้อมูล ZIP ไม่ครบหรือทับซ้อนกับ directory');
    const data=method===0?Buffer.from(compressed):zlib.inflateRawSync(compressed,{maxOutputLength:MAX_FILE});
    if(data.length!==usize || crc32(data)!==crc) throw new Error('ตรวจสอบข้อมูล ZIP ไม่ผ่าน: '+name);
    const out=resolve(root,rel);
    if(isDir) fs.mkdirSync(out,{recursive:true}); else { fs.mkdirSync(path.dirname(out),{recursive:true}); fs.writeFileSync(out,data,{flag:'w',mode:(unixMode&0o111)?0o755:0o644}); done++; }
  }
  if(!done && !allowEmpty) throw new Error('ไม่พบไฟล์ใน ZIP');
  return {files:done,bytes:total};
}
function listFiles(root){ const out=[]; const walk=(dir,base='')=>{for(const ent of fs.readdirSync(dir,{withFileTypes:true})){if(ent.name==='.git'||ent.name==='node_modules')continue;const rel=base?base+'/'+ent.name:ent.name;const full=path.join(dir,ent.name);if(ent.isSymbolicLink())continue;if(ent.isDirectory())walk(full,rel);else{const st=fs.statSync(full);out.push({path:rel,size:st.size,mtime:st.mtimeMs,mode:st.mode});}}};walk(root);return out; }
function readText(login,p,start,end){
  if(sensitivePath(p))throw new Error('ป้องกันการส่งไฟล์ที่อาจมี secret ไปยัง AI: '+p);
  const root=ensureRoot(login),f=resolve(root,p);const relReal=path.relative(fs.realpathSync(root),fs.realpathSync(f)).split(path.sep).join('/');if(sensitivePath(relReal))throw new Error('ป้องกันการส่งไฟล์ที่อาจมี secret ไปยัง AI: '+p);const b=fs.readFileSync(f);
  if(b.includes(0))return `ไฟล์ไบนารี ${b.length} bytes`;
  const decoded=b.toString('utf8');
  const safeDecoded = relReal === '.agent/PROGRESS.md' ? redactSensitiveText(decoded) : decoded;
  const a=safeDecoded.split('\n'),n=a.length;
  const ranged=!!(start||end);
  const from=Math.max(1,start|0||1);
  let to=Math.min(n,end|0||n);
  if(from>n)return `ไฟล์มี ${n} บรรทัด (start_line=${from} เกินท้ายไฟล์)`;
  const cutAt=to;
  const body=a.slice(from-1,cutAt).join('\n');
  if(!ranged&&cutAt===n)return body;
  return `[บรรทัด ${from}-${cutAt} จาก ${n}]\n`+body;
}
// ตรวจว่าปลายทางจริง (หลังตาม symlink) เป็นไฟล์ที่อาจมี secret หรือไม่
function realPathSensitive(root, out) {
  try {
    const rel = path.relative(fs.realpathSync(root), fs.realpathSync(out)).split(path.sep).join('/');
    return sensitivePath(rel);
  } catch { return false; }
}
// เขียนไฟล์เป็นชุดแบบ all-or-nothing:
//  เฟส 1 ตรวจและคำนวณเนื้อหาของ "ทุกไฟล์" ในหน่วยความจำก่อน (ยังไม่แตะดิสก์)
//  เฟส 2 commit โดยย้ายไฟล์เดิมไปเป็น .bak ก่อน หากขั้นใดล้มเหลวจะย้อนกลับทั้งชุด
// opts.blockSensitive=true: ปฏิเสธการสร้าง/แก้/ลบไฟล์ที่อาจมี secret (ใช้กับ AI และการบันทึกจากหน้าเว็บ)
// ข้อความก่อนเขียนทับของไฟล์โค้ด (ใช้ครั้งเดียวโดย checkFiles) — จำกัดจำนวนและขนาดเพื่อไม่กินหน่วยความจำ
const PREVIOUS_TEXT = scopedMap();
const PREVIOUS_MAX_ENTRIES = 200, PREVIOUS_MAX_BYTES = 2 * 1024 * 1024;
function rememberPrevious(out) {
  PREVIOUS_TEXT.delete(out);
  if (!/\.(?:html?|m?js|cjs|jsx|tsx?|css|py)$/i.test(out)) return;
  try {
    const st = fs.statSync(out);
    if (!st.isFile() || st.size > PREVIOUS_MAX_BYTES) return;
    PREVIOUS_TEXT.set(out, fs.readFileSync(out, 'utf8'));
    while (PREVIOUS_TEXT.size > PREVIOUS_MAX_ENTRIES) PREVIOUS_TEXT.delete(PREVIOUS_TEXT.keys().next().value);
  } catch { /* ไฟล์ใหม่หรืออ่านไม่ได้: ไม่มีเวอร์ชันก่อนหน้าให้เทียบ */ }
}
// วิเคราะห์ไฟล์ที่เพิ่งเขียน (ไม่รันโค้ด): ชื่อที่ไม่ได้ประกาศ, ฟังก์ชันที่ไม่ถูกเรียก, ของเดิมที่หายไป, คอมเมนต์เลื่อนงาน
function reviewAfterWrite(out, rel, f) {
  const previous = PREVIOUS_TEXT.get(out);
  PREVIOUS_TEXT.delete(out);
  let text;
  try { text = fs.readFileSync(out, 'utf8'); } catch { return []; }
  try { return reviewWrittenFile(rel, text, previous, typeof f.content === 'string' && !Array.isArray(f.edits) ? 'content' : 'edits'); }
  catch { return []; } // ตัววิเคราะห์ล้มเหลวต้องไม่ทำให้การเขียนไฟล์ล้ม
}
function writeFiles(login, files, opts = {}) {
  const root = ensureRoot(login);
  if (!Array.isArray(files) || !files.length) throw new Error('ไม่มีไฟล์ที่ต้องแก้');
  const blockSensitive = opts?.blockSensitive === true;
  const prepared = files.map((f, i) => {
    if (!f || typeof f.path !== 'string' || !f.path.trim()) throw new Error(`files[${i}] ต้องระบุ path เป็นพาธไฟล์แบบ relative ที่ไม่ว่าง`);
    const out = resolve(root, f.path);
    const rel = safePath(f.path);
    if (blockSensitive && (sensitivePath(rel) || (fs.existsSync(out) && realPathSensitive(root, out)))) {
      throw new Error('ป้องกันการแก้ไฟล์ที่อาจมี secret: ' + f.path + ' — ไม่มีการเขียนไฟล์ใด ๆ');
    }
    return { f, out };
  });

  // ---- เฟส 1: ตรวจสอบทั้งชุดและเตรียมเนื้อหา (ไม่แตะดิสก์) ----
  const plan = new Map(); // out -> Buffer (เขียน) | null (ลบ)
  for (const { f, out } of prepared) {
    if (f.delete) {
      if (fs.existsSync(out) && fs.statSync(out).isDirectory()) throw new Error('ไม่ลบโฟลเดอร์โดยตรง: ' + f.path);
      plan.set(out, null);
      continue;
    }
    let content;
    if (Array.isArray(f.edits)) {
      let text;
      if (plan.has(out)) {
        const pending = plan.get(out);
        if (pending === null) throw new Error(f.path + ': ไฟล์นี้ถูกสั่งลบในชุดเดียวกัน จึงใช้ edits ไม่ได้');
        text = pending.toString('utf8');
      } else {
        if (!fs.existsSync(out) || !fs.statSync(out).isFile()) throw new Error(f.path + ': ไม่พบไฟล์สำหรับ edits');
        text = fs.readFileSync(out, 'utf8');
      }
      for (const e of f.edits) {
        if (!e || typeof e.old_str !== 'string' || !e.old_str || typeof e.new_str !== 'string') throw new Error(f.path + ': edits ไม่ถูกต้อง');
        const n = text.split(e.old_str).length - 1;
        if (n !== 1) throw new Error(`${f.path}: ข้อความเดิมพบ ${n} ครั้ง (ต้องพอดี 1)`);
        text = text.replace(e.old_str, () => e.new_str);
      }
      content = Buffer.from(text, 'utf8');
    } else if (typeof f.content === 'string') {
      content = f.base64 ? Buffer.from(f.content, 'base64') : Buffer.from(f.content, 'utf8');
    } else throw new Error(f.path + ': ต้องมี content, edits หรือ delete');
    if (content.length > MAX_FILE) throw new Error(`ไฟล์ใหญ่เกิน ${(MAX_FILE / 1048576).toLocaleString()} MB: ` + f.path);
    if (fs.existsSync(out) && fs.statSync(out).isDirectory()) throw new Error(f.path + ': เป็นโฟลเดอร์ ไม่สามารถเขียนทับเป็นไฟล์ได้');
    plan.set(out, content);
  }

  // Capture exact before/after text for the live UI. This is generated from
  // workspace bytes, not from the model's description, and is never sent back
  // into the model conversation.
  const activityBefore = opts?.captureDiff === true ? new Map([...plan.keys()].map(out => {
    try { return [out, fs.statSync(out).isFile() ? fs.readFileSync(out) : null]; }
    catch { return [out, null]; }
  })) : null;

  // เก็บข้อความเดิมของไฟล์โค้ดไว้ให้ตัวตรวจหลังเขียน (checkFiles) เทียบว่า "ของเดิมหายไปไหน" — ไม่ส่งกลับเข้าโมเดล
  for (const [out, content] of plan) { if (content !== null) rememberPrevious(out); }

  // ---- เฟส 2: commit พร้อม rollback ----
  const done = [];
  let tmp = null;
  try {
    for (const [out, content] of plan) {
      let st = null;
      try { st = fs.lstatSync(out); } catch { /* ยังไม่มีไฟล์เดิม */ }
      if (content !== null) {
        fs.mkdirSync(path.dirname(out), { recursive: true });
        tmp = out + '.tmp-' + crypto.randomBytes(4).toString('hex');
        fs.writeFileSync(tmp, content);
        try { if (st) fs.chmodSync(tmp, fs.statSync(out).mode & 0o777); } catch { /* คงสิทธิ์ตามค่าเริ่มต้น */ }
      }
      const bak = st ? out + '.bak-' + crypto.randomBytes(4).toString('hex') : null;
      if (bak) fs.renameSync(out, bak);
      done.push({ out, bak });
      if (content !== null) { fs.renameSync(tmp, out); tmp = null; }
    }
  } catch (error) {
    if (tmp) { try { removePath(tmp, { force: true }); } catch { /* ignore */ } }
    let rollbackFailed = false;
    for (const { out, bak } of done.reverse()) {
      try { removePath(out, { force: true }); if (bak) fs.renameSync(bak, out); } catch { rollbackFailed = true; }
    }
    throw new Error(`${error.message} — ${rollbackFailed ? 'พยายามย้อนการเปลี่ยนแปลงของชุดนี้แล้วแต่ย้อนไม่ครบ ควรตรวจ Snapshot ล่าสุด' : 'ระบบย้อนการเปลี่ยนแปลงของชุดนี้กลับแล้ว ไม่มีไฟล์ใดถูกเปลี่ยน'}`);
  }
  for (const { bak } of done) { if (bak) { try { removePath(bak, { force: true }); } catch { /* ignore */ } } }
  const message = `บันทึกการเปลี่ยนแปลง ${files.length} รายการแล้ว`;
  if (!activityBefore) return message;
  const changes = [];
  let remainingImageBytes = ACTIVITY_IMAGE_BUDGET;
  for (const [out, after] of plan) {
    const before = activityBefore.get(out) ?? null;
    if ((!before && !after) || (before && after && before.equals(after))) continue;
    const filePath = path.relative(root, out).split(path.sep).join('/');
    const kind = after === null ? 'deleted' : before === null ? 'added' : 'modified';
    const validUtf8 = buffer => { if (!buffer) return true; try { new TextDecoder('utf-8', { fatal: true }).decode(buffer); return true; } catch { return false; } };
    const binary = !!((before && (before.includes(0) || !validUtf8(before))) || (after && (after.includes(0) || !validUtf8(after))));
    const change = { path: filePath, kind, binary, beforeBytes: before?.length || 0, afterBytes: after?.length || 0, additions: 0, deletions: 0, patch: '' };
    if (!binary) {
      let oldText = before ? before.toString('utf8') : '';
      let newText = after ? after.toString('utf8') : '';
      // Progress notes have an additional redaction rule throughout the app.
      if (filePath === '.agent/PROGRESS.md') { oldText = redactSensitiveText(oldText); newText = redactSensitiveText(newText); }
      const diff = createUnifiedDiff(oldText, newText, filePath);
      change.patch = diff.patch;
      change.additions = diff.additions;
      change.deletions = diff.deletions;
    }
    if (binary && after) {
      const preview = createImageActivityPreview(filePath, after, remainingImageBytes);
      if (preview) { change.imagePreview = preview; remainingImageBytes -= after.length; }
    }
    changes.push(change);
  }
  return { message, changes };
}
function makeZip(login){const root=ensureRoot(login),files=listFiles(root).filter(f=>!f.path.startsWith('.agent/'));return zipEntries(files,f=>fs.readFileSync(resolve(root,f.path)));}
export function zipEntries(files,read=f=>f.bytes){const locals=[],centrals=[];let offset=0;for(const f of files){const name=Buffer.from(f.path),data=read(f),def=zlib.deflateRawSync(data),use=def.length<data.length,body=use?def:data,crc=crc32(data),lh=Buffer.alloc(30);lh.writeUInt32LE(0x04034b50,0);lh.writeUInt16LE(20,4);lh.writeUInt16LE(0x800,6);lh.writeUInt16LE(use?8:0,8);lh.writeUInt32LE(crc,14);lh.writeUInt32LE(body.length,18);lh.writeUInt32LE(data.length,22);lh.writeUInt16LE(name.length,26);locals.push(lh,name,body);const ch=Buffer.alloc(46);ch.writeUInt32LE(0x02014b50,0);ch.writeUInt16LE(0x0314,4);ch.writeUInt16LE(20,6);ch.writeUInt16LE(0x800,8);ch.writeUInt16LE(use?8:0,10);ch.writeUInt32LE(crc,16);ch.writeUInt32LE(body.length,20);ch.writeUInt32LE(data.length,24);ch.writeUInt16LE(name.length,28);ch.writeUInt32LE(((0o100000|((f.mode&0o111)?0o755:0o644))<<16)>>>0,38);ch.writeUInt32LE(offset,42);centrals.push(ch,name);offset+=lh.length+name.length+body.length;}const cd=Buffer.concat(centrals),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50,0);end.writeUInt16LE(files.length,8);end.writeUInt16LE(files.length,10);end.writeUInt32LE(cd.length,12);end.writeUInt32LE(offset,16);return Buffer.concat([...locals,cd,end]);}

// ---------- รันคำสั่งใน workspace (ไม่กำหนด timeout/output cap โดยปริยาย; คงเฉพาะ host-capacity/security guards) ----------
const MAX_CONCURRENT = Math.max(1, Number(process.env.LOCAL_RUN_CONCURRENCY) || 3); // host-capacity guard across workspaces
const configuredOutputLimitMb = Number(process.env.LOCAL_RUN_MAX_OUTPUT_MB);
const RUN_OUTPUT_MAX = Number.isFinite(configuredOutputLimitMb) && configuredOutputLimitMb > 0 ? configuredOutputLimitMb * 1024 * 1024 : Infinity; // no default output truncation
const running = new Set();
const QUOTA_MB = Math.max(0, Number(process.env.LOCAL_WORKSPACE_MAX_MB) || 0); // 0 = ไม่ตั้งโควตาขนาด Workspace
const dirKB = r => { try { return Number(String(execFileSync('du', ['-sk', r], { timeout: 15000 })).split(/\s/)[0]) || 0; } catch { return 0; } };
const DATA_ABS = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : '';
// ตัวกรองแบบฮิวริสติก (ไม่ใช่ sandbox จริง): กันรูปแบบที่ใช้ขโมย env/ข้อมูลของแอปและบัญชีอื่นอย่างโจ่งแจ้ง
const blockedCommand = c => /\/proc\/(?:\d+|self|thread-self|\$|\*)/i.test(c) ? 'ถูกบล็อก: ห้ามอ่าน /proc ของโปรเซสอื่น'
  : c.includes(ROOT) ? 'ถูกบล็อก: ห้ามอ้างพาธ workspace ของระบบ/บัญชีอื่น'
  : (DATA_ABS && c.includes(DATA_ABS)) ? 'ถูกบล็อก: ห้ามแตะโฟลเดอร์ข้อมูลของแอป' : '';
// Content hashes also catch commands that preserve timestamps or replace a file
// with another file of the same size. Keep secret filenames out of activity data.
const snapshot = root => new Map(listFiles(root).filter(f => !f.path.startsWith('.agent/') && !sensitivePath(f.path)).map(f => [f.path, crypto.createHash('sha256').update(fs.readFileSync(resolve(root, f.path))).digest('hex') + ':' + (f.mode & 0o111)]));

function commandOutputStream(stream, emit, secretValues = []) {
  const decoder = new StringDecoder('utf8');
  let pending = [], privateKey = false, pendingCredential = false;
  const scrub = value => {
    let text = String(value).split(ROOT).join('<workspace>');
    for (const secret of secretValues) if (typeof secret === 'string' && secret) text = text.split(secret).join('[REDACTED_SECRET]');
    return redactSensitiveText(text)
      .replace(/\b(?:sk-[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|nvapi-[A-Za-z0-9_-]+|hf_[A-Za-z0-9_-]{8,}|gsk_[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g, '[REDACTED_SECRET]')
      .replace(/((?:["']?)(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret|token)["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, '$1[REDACTED_SECRET]')
      .replace(/([?&](?:access_token|api_key|token|key)=)[^&\s]+/gi, '$1[REDACTED_SECRET]')
      .replace(/(https?:\/\/[^:/\s]+:)[^@\s]+(@)/gi, '$1[REDACTED_SECRET]$2');
  };
  const line = raw => {
    // Never emit half a token: incomplete lines stay here across stdout chunks.
    // PEM bodies also stay redacted when the header and footer arrive separately.
    let rest = raw, output = '';
    if (pendingCredential && rest.trim()) {
      rest = rest.replace(/^(\s*["']?)[^\s"',;]+/, '$1[REDACTED_SECRET]');
      pendingCredential = false;
    }
    for (;;) {
      if (privateKey) {
        const end = /-----END [A-Z ]*PRIVATE KEY-----/.exec(rest);
        if (!end) break;
        rest = rest.slice(end.index + end[0].length);
        privateKey = false;
      }
      const begin = /-----BEGIN [A-Z ]*PRIVATE KEY-----/.exec(rest);
      if (!begin) { output += scrub(rest); break; }
      output += scrub(rest.slice(0, begin.index)) + '[REDACTED_PRIVATE_KEY]';
      rest = rest.slice(begin.index + begin[0].length);
      privateKey = true;
    }
    if (!privateKey && /(?:\bBearer|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret|token)["']?\s*[:=])\s*$/i.test(raw)) pendingCredential = true;
    if (output) emit({ stream, text: output });
  };
  const take = text => {
    let start = 0, end;
    while ((end = text.indexOf('\n', start)) >= 0) {
      pending.push(text.slice(start, end + 1));
      line(pending.join('')); pending = []; start = end + 1;
    }
    if (start < text.length) pending.push(text.slice(start));
  };
  return {
    write(chunk) { take(decoder.write(chunk)); },
    end() { take(decoder.end()); if (pending.length) line(pending.join('')); pending = []; }
  };
}

/** Run a command with verified status and redacted live output. Legacy run() returns content only. */
function runDetailed(login, command, timeoutSec, signal, options = {}) {
  options = options && typeof options === 'object' ? options : {};
  return new Promise((resolveRun, rejectRun) => {
    if (signal?.aborted) return rejectRun(Object.assign(new Error('งานถูกยกเลิกก่อนเริ่มคำสั่ง'), { name: 'AbortError' }));
    command = String(command || '').trim();
    if (!command) return rejectRun(new Error('ต้องระบุคำสั่ง'));
    const root = ensureRoot(login);
    if (running.has(root)) return rejectRun(new Error('มีคำสั่งกำลังรันอยู่ใน workspace นี้ — รอให้จบก่อน'));
    if (running.size >= MAX_CONCURRENT) return rejectRun(new Error('เซิร์ฟเวอร์กำลังรันคำสั่งของผู้ใช้อื่นครบจำนวนแล้ว ลองใหม่อีกครู่'));
    const bad = blockedCommand(command); if (bad) return rejectRun(new Error(bad));
    const used = dirKB(root);
    if (QUOTA_MB > 0 && used > QUOTA_MB * 1024 && !/\brm\b/.test(command)) return rejectRun(new Error(`workspace ใหญ่เกินโควต้าที่ผู้ดูแลตั้งไว้ ${QUOTA_MB} MB (ใช้ ${used >> 10} MB)`));
    const secs = Number.isFinite(Number(timeoutSec)) && Number(timeoutSec) > 0 ? Number(timeoutSec) : 0;
    const home = path.join(os.tmpdir(), 'lfa-home', path.basename(root)); fs.mkdirSync(home, { recursive: true }); // แยก HOME/npm cache ต่อบัญชี
    // env สะอาด: ไม่ส่ง DATABASE_URL / API key / token ของเซิร์ฟเวอร์ให้โปรเซสที่ AI สั่งรัน
    const env = { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8', TZ: process.env.TZ || 'UTC', CI: '1', PORT: String(process.env.LOCAL_RUN_PORT || 3999), npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false', npm_config_cache: path.join(home, '.npm') };
    const before = snapshot(root);
    const shell = fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
    let child;
    const iso = process.env.LOCAL_RUN_ISOLATE === '1' && fs.existsSync('/usr/bin/unshare'); // แยก PID namespace → มองไม่เห็น /proc ของแอป
    try { child = spawn(iso ? '/usr/bin/unshare' : shell, iso ? ['-r', '--pid', '--fork', '--mount-proc', shell, '-c', command] : ['-c', command], { cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { return rejectRun(e); }
    running.add(root);
    const t0 = Date.now(); let buf = '', capturedBytes = 0, dropped = 0, timedOut = false, aborted = false, finished = false, drainTimer = null;
    const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} } };
    const emit = event => {
      const bytes = Buffer.from(event.text), remaining = Math.max(0, Math.floor(RUN_OUTPUT_MAX - capturedBytes));
      let text = bytes.subarray(0, remaining).toString('utf8');
      if (bytes.length > remaining && text.endsWith('\uFFFD')) text = text.slice(0, -1);
      capturedBytes += Buffer.byteLength(text); dropped += Math.max(0, bytes.length - Buffer.byteLength(text));
      if (!text) return;
      buf += text;
      // A display callback must never change command completion or fail the run.
      try { const callback = options.onOutput?.({ stream: event.stream, text }); callback?.catch?.(() => {}); } catch { /* disconnected display */ }
    };
    const secretValues = Array.isArray(options.secretValues) ? options.secretValues : [];
    const stdout = commandOutputStream('stdout', emit, secretValues), stderr = commandOutputStream('stderr', emit, secretValues);
    child.stdout.on('data', chunk => stdout.write(chunk)); child.stderr.on('data', chunk => stderr.write(chunk));
    const timer = secs > 0 ? setTimeout(() => { timedOut = true; killGroup(); }, secs * 1000) : null;
    const onAbort = () => { aborted = true; killGroup(); };
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    const done = (code, sig, err) => {
      if (finished) return; finished = true;
      if (timer) clearTimeout(timer); if (drainTimer) clearTimeout(drainTimer); signal?.removeEventListener?.('abort', onAbort);
      killGroup(); child.stdout.destroy(); child.stderr.destroy(); // เก็บกวาดโปรเซสลูกที่ค้าง (เช่น node server.js & ที่ลืม kill)
      stdout.end(); stderr.end();
      running.delete(root);
      let out = buf;
      if (dropped) out += `\n…[ผลลัพธ์คำสั่งถูกตัดตาม LOCAL_RUN_MAX_OUTPUT_MB=${process.env.LOCAL_RUN_MAX_OUTPUT_MB}]`;
      const changes = [];
      let inspectionError = null;
      try {
        const after = snapshot(root);
        for (const [filePath, hash] of after) if (before.get(filePath) !== hash) changes.push({ path: filePath, kind: before.has(filePath) ? 'modified' : 'added' });
        for (const filePath of before.keys()) if (!after.has(filePath)) changes.push({ path: filePath, kind: 'deleted' });
      } catch (error) { inspectionError = redactSensitiveText(String(error.message)).split(ROOT).join('<workspace>'); }
      const error = err ? redactSensitiveText(String(err.message)).split(ROOT).join('<workspace>') : inspectionError;
      const durationMs = Math.max(0, Date.now() - t0);
      const status = err ? 'เริ่มรันไม่ได้: ' + error : timedOut ? `หมดเวลา ${secs} วินาที (ถูกฆ่าแล้ว)` : aborted ? 'ถูกยกเลิก' : sig ? 'ถูกสัญญาณ ' + sig : 'exit code ' + code;
      const changed = changes.map(change => ({ added: '+ ', modified: '✎ ', deleted: '− ' }[change.kind]) + change.path);
      const content = `[${status} · ${(durationMs / 1000).toFixed(1)}s · cwd=workspace]\n` + (out.trim() || '(ไม่มีผลลัพธ์)') + (changed.length ? '\n\nไฟล์ใน workspace ที่เปลี่ยนจากการรัน (node_modules ไม่นับ):\n' + changed.join('\n') : '') + (inspectionError ? '\nERROR: ตรวจสอบไฟล์หลังคำสั่งไม่สำเร็จ: ' + inspectionError : '');
      resolveRun({ content, ok: code === 0 && !sig && !timedOut && !aborted && !error, exitCode: Number.isInteger(code) ? code : null, signal: sig || null, timedOut, cancelled: aborted, changedPaths: changes.map(change => change.path), changes, durationMs, error });
    };
    child.on('error', e => done(null, null, e));
    child.on('close', (code, sig) => done(code, sig));
    // Kill background children on shell exit, then let stdout/stderr drain. A
    // fallback covers inherited pipe handles without losing ordinary final output.
    child.on('exit', (code, sig) => { if (timer) clearTimeout(timer); killGroup(); if (!finished) drainTimer = setTimeout(() => done(code, sig), 500); });
  });
}
async function run(login, command, timeoutSec, signal, options) { return (await runDetailed(login, command, timeoutSec, signal, options)).content; }

function summary(login){
  const root=ensureRoot(login),files=listFiles(root).filter(f=>!sensitivePath(f.path));
  if(!files.length)return '(workspace ว่าง — ยังไม่ได้นำเข้า ZIP)';
  const total=files.reduce((a,f)=>a+f.size,0),dirs=new Map(),ext=new Map();
  for(const f of files){
    const parts=f.path.split('/'),top=parts.length>1?parts[0]+'/':'(root)';
    const d=dirs.get(top)||{n:0,b:0};d.n++;d.b+=f.size;dirs.set(top,d);
    const m=/\.([A-Za-z0-9]+)$/.exec(f.path),e=m?m[1].toLowerCase():'(none)';ext.set(e,(ext.get(e)||0)+1);
  }
  const lines=[`${files.length} ไฟล์ · ${(total/1024).toFixed(0)} KB`];
  lines.push('โฟลเดอร์ระดับบนสุด: '+[...dirs].sort((a,b)=>b[1].n-a[1].n).map(([k,v])=>`${k}(${v.n})`).join(' '));
  lines.push('นามสกุล: '+[...ext].sort((a,b)=>b[1]-a[1]).map(([k,v])=>`${k}×${v}`).join(' '));
  const big=files.slice().sort((a,b)=>b.size-a.size).map(f=>`${f.path}(${(f.size/1024).toFixed(0)}KB)`);
  lines.push('ไฟล์ทั้งหมดเรียงตามขนาด: '+big.join(' '));
  try{
    const pj=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
    lines.push(`package.json: ${pj.name||'?'}@${pj.version||'?'}${pj.type?' type='+pj.type:''}${pj.main?' main='+pj.main:''}`);
    if(pj.scripts)lines.push('scripts: '+Object.entries(pj.scripts).map(([k,v])=>`${k}="${String(v)}"`).join(' '));
    const deps=Object.keys({...pj.dependencies,...pj.devDependencies});
    if(deps.length)lines.push('dependencies: '+deps.join(', '));
    lines.push(fs.existsSync(path.join(root,'node_modules'))?'node_modules: มีแล้ว':'node_modules: ยังไม่มี (ต้อง npm install ก่อนรัน/ทดสอบ)');
  }catch{}
  const notable=files.map(f=>f.path).filter(x=>/^(readme|dockerfile|requirements\.txt|pyproject\.toml|go\.mod|cargo\.toml|index\.html|vite\.config|tsconfig)/i.test(x));
  if(notable.length)lines.push('ไฟล์สำคัญ: '+notable.join(' '));
  const inventory = files.map(f => f.path).sort();
  const inventoryText = inventory.join('\n');
  lines.push('รายการพาธไฟล์ทั้งหมด (ไม่ต้องเรียก tree ซ้ำ):\n' + inventoryText);
  let out=lines.join('\n');
  try{
    const note=fs.readFileSync(path.join(root,'.agent','PROGRESS.md'),'utf8').trim();
    if(note){const safeNote=redactSensitiveText(note);out+='\n\n[บันทึกความคืบหน้าจากรอบก่อน (.agent/PROGRESS.md) — ทำต่อจากตรงนี้ หลังตรวจสถานะไฟล์จริง]\n'+safeNote;}
  }catch{}
  return out;
}

// ---------- v1.17.0: ประหยัดจำนวน Request ไปหาโมเดล ----------
// แนบเนื้อหาไฟล์ให้ AI ตั้งแต่ต้น (ผู้ให้บริการที่คิดเงินต่อ Request ไม่คิดตามโทเคน จึงส่งเยอะในรอบเดียวคุ้มกว่าอ่านทีละไฟล์หลายรอบ)
const PRELOAD_SKIP = /(^|\/)(?:node_modules|dist|build|coverage|vendor|\.next|\.cache)(?:\/|$)|(^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|npm-shrinkwrap\.json|\.agent\/.*)$|\.(png|jpe?g|gif|webp|ico|bmp|pdf|zip|gz|tgz|woff2?|ttf|otf|eot|mp[34]|webm|mov|wav|ogg|svg|map|lock|min\.js|min\.css)$/i;
const PRELOAD_FILE_MAX = Infinity;
const PRELOAD_SOURCE_EXT = /\.(?:js|mjs|cjs|ts|tsx|jsx|html?|css|json|py|go|rs|java|kt|swift|cs|cpp?|h|hpp|vue|svelte|sql|toml|ya?ml|md)$/i;
function preloadRank(file) {
  const path = file.path.toLowerCase();
  const base = path.split('/').pop();
  if (/^(package\.json|index\.html|vite\.config\.|tsconfig\.json|readme(?:\.|$))/.test(base)) return 0;
  if (PRELOAD_SOURCE_EXT.test(path) && !/(^|\/)(test|tests|__tests__|spec)\//.test(path)) return 1;
  if (/(^|\/)(test|tests|__tests__|spec)\//.test(path)) return 2;
  return 3;
}
const HINT_STOP = new Set(['the','and','for','with','that','this','from','file','files','code','please','fix','add','make','change','update','use','can','you','how','why','what','not','are','but','all','new','add','remove','test','tests','bug','error','when','then','into','should','would','could','have','has','was','will','just','also','like','need','want']);
function hintTerms(hint) {
  const set = new Set();
  for (const m of String(hint || '').toLowerCase().matchAll(/[a-z0-9_$][a-z0-9_$.\/-]{2,}/g)) {
    const t = m[0].replace(/[.\/-]+$/, '');
    if (t.length >= 3 && !HINT_STOP.has(t)) set.add(t);
  }
  return [...set];
}
// ให้คะแนนไฟล์ตามคำสั่งผู้ใช้ (ทำบนเซิร์ฟเวอร์ ไม่เสีย Request): ชื่อ/พาธตรง = สูง, พบคำในเนื้อหา = ปานกลาง
function relevance(root, f, terms, readContent) {
  const path = f.path.toLowerCase(); let score = 0;
  for (const t of terms) if (path.includes(t)) score += 100;
  if (readContent) {
    let text = ''; try { text = fs.readFileSync(resolve(root, f.path), 'utf8').toLowerCase(); } catch { return score; }
    for (const t of terms) { let n = 0, i = -1; while (n < 5 && (i = text.indexOf(t, i + 1)) !== -1) n++; score += n * 4; }
  }
  return Math.min(score, 400);
}
function preloadBundle(login, hint = '') {
  const root = ensureRoot(login);
  const allFiles = listFiles(root).filter(f => !sensitivePath(f.path));
  const cand = allFiles.filter(f => !PRELOAD_SKIP.test(f.path) && f.size > 0 && f.size <= PRELOAD_FILE_MAX);
  const terms = hintTerms(hint);
  const dependencyIntent = /(?:dependencies?|package(?:\.json)?|package[- ]manager|package[- ]lock|lockfile|npm|yarn|pnpm|bun|install(?:ation)?|upgrade dependencies|update dependencies|อัปเดต(?:ไลบรารี|แพ็กเกจ| dependencies?)|ติดตั้ง(?:ไลบรารี|แพ็กเกจ)|จัดการแพ็กเกจ|ไลบรารี|แพ็กเกจ)/i.test(String(hint || ''));
  const readContent = cand.reduce((n, f) => n + f.size, 0) <= 20 * 1024 * 1024; // โปรเจกต์ใหญ่มาก: ให้คะแนนจากพาธอย่างเดียว
  const score = new Map(terms.length ? cand.map(f => [f.path, relevance(root, f, terms, readContent)]) : []);
  cand.sort((a, b) => (score.get(b.path) || 0) - (score.get(a.path) || 0) || preloadRank(a) - preloadRank(b) || a.size - b.size || a.path.localeCompare(b.path));
  const picked = [], binaryPaths = [];
  for (const f of cand) {
    let b; try { b = fs.readFileSync(resolve(root, f.path)); } catch { continue; }
    if (b.includes(0)) { binaryPaths.push(f.path); continue; }
    picked.push({ path: f.path, text: b.toString('utf8') });
  }
  picked.sort((a, b) => (a.path < b.path ? -1 : 1));
  const text = picked.map(f => `=== ${f.path} (${f.text.split('\n').length} บรรทัด) ===\n${f.text}`).join('\n\n');
  const included = new Set(picked.map(f => f.path));
  const omitted = allFiles.filter(f => !included.has(f.path)).map(f => {
    const ignoredGenerated = /(^|\/)(?:node_modules|dist|build|coverage|vendor|\.next|\.cache)(?:\/|$)/i.test(f.path);
    const systemProgress = /(^|\/)\.agent\//i.test(f.path);
    const binaryAsset = /\.(png|jpe?g|gif|webp|ico|bmp|pdf|zip|gz|tgz|woff2?|ttf|otf|eot|mp[34]|webm|mov|wav|ogg|map|min\.js|min\.css)$/i.test(f.path) || binaryPaths.includes(f.path);
    const generatedLock = /(^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|npm-shrinkwrap\.json)$/i.test(f.path) || /\.lock$/i.test(f.path);
    const lockRequired = generatedLock && dependencyIntent;
    const optional = ignoredGenerated || systemProgress || binaryAsset || (generatedLock && !lockRequired) || f.size === 0;
    return { path: f.path, size: f.size, reason: ignoredGenerated ? 'generated/dependency directory' : systemProgress ? 'agent progress metadata (included in overview when present)' : binaryAsset ? 'binary/media asset' : generatedLock ? (lockRequired ? 'lockfile required by this dependency task; read on demand' : 'lockfile (read on demand when dependency changes require it)') : f.size === 0 ? 'empty file' : 'not preloaded; available through read tools', requiresRead: !optional };
  });
  return {
    text,
    includedPaths: picked.map(f => f.path),
    includedCount: picked.length,
    includedChars: text.length,
    omitted,
    preloadComplete: omitted.every(f => !f.requiresRead)
  };
}
function preload(login, maxChars = Infinity, hint = '') {
  return preloadBundle(login, hint).text;
}
// อ่านหลายไฟล์ในครั้งเดียว
function readMany(login, files) {
  if (!Array.isArray(files) || !files.length) throw new Error('ต้องระบุ files อย่างน้อย 1 รายการ');
  const chunks = [];
  for (const f of files) {
    const p = typeof f === 'string' ? f : f?.path;
    let part;
    try { part = `=== ${p} ===\n` + readText(login, p, f?.start_line, f?.end_line); }
    catch (e) { part = `=== ${p} ===\nERROR: ${e.message}`; }
    chunks.push(part);
  }
  return chunks.join('\n\n');
}
function workerFileSourceType(root, out, esmSource) {
  if (/\.mjs$/i.test(out) || esmSource !== null) return 'module';
  if (/\.cjs$/i.test(out)) return 'commonjs';
  for (let dir = path.dirname(out); within(root, dir); dir = path.dirname(dir)) {
    const packagePath = resolve(root, path.relative(root, path.join(dir, 'package.json')));
    if (fs.existsSync(packagePath)) {
      const type = JSON.parse(fs.readFileSync(packagePath, 'utf8')).type;
      return type === 'module' || type === 'commonjs' ? type : null;
    }
    if (dir === root) break;
  }
  return null;
}
function checkWorkerSyntax(source, sourceType) {
  const parse = type => {
    const ast = workerSyntax.parse(source, { ecmaVersion: 'latest', sourceType: type, allowHashBang: true });
    if (type !== 'commonjs') return;
    // Acorn models the function scope but does not supply Node's five wrapper
    // parameters. Lexical bindings may not redeclare them; var/function may.
    const parameters = new Set(['exports', 'require', 'module', '__filename', '__dirname']);
    const checkBinding = pattern => {
      if (!pattern) return;
      if (pattern.type === 'Identifier' && parameters.has(pattern.name)) throw new SyntaxError(`Identifier '${pattern.name}' has already been declared`);
      if (pattern.type === 'ObjectPattern') for (const property of pattern.properties) checkBinding(property.type === 'RestElement' ? property.argument : property.value);
      else if (pattern.type === 'ArrayPattern') for (const element of pattern.elements) checkBinding(element);
      else if (pattern.type === 'AssignmentPattern') checkBinding(pattern.left);
      else if (pattern.type === 'RestElement') checkBinding(pattern.argument);
    };
    for (const statement of ast.body) {
      if (statement.type === 'VariableDeclaration' && statement.kind !== 'var') for (const declaration of statement.declarations) checkBinding(declaration.id);
      else if (statement.type === 'ClassDeclaration') checkBinding(statement.id);
    }
  };
  if (sourceType) { parse(sourceType); return; }
  // Like Node's ambiguous .js detection, accept a CommonJS file or an ES module.
  // Inline classic scripts and explicit .cjs files never take this fallback.
  try { parse('commonjs'); } catch { parse('module'); }
}
// ตรวจ syntax โดยไม่รันโค้ด: Node ใช้ node --check, Workers ใช้ Acorn, JSON ใช้ JSON.parse
function checkFiles(login, files) {
  const root = ensureRoot(login), res = []; let bad = 0, warned = 0;
  for (const f of (Array.isArray(files) ? files : [])) {
    if (!f || f.delete || f.base64 || typeof f.path !== 'string') continue;
    const rel = safePath(f.path); let out;
    try { out = resolve(root, rel); if (!fs.existsSync(out)) continue; } catch { continue; }
    if (/\.json$/i.test(rel)) {
      try { JSON.parse(fs.readFileSync(out, 'utf8')); res.push('✓ ' + rel); } catch (e) { bad++; res.push(`✗ ${rel}: JSON ไม่ถูกต้อง — ${e.message}`.slice(0, 400)); }
    } else if (/\.(c|m)?js$/i.test(rel)) {
      // `node --check file.js` ไม่จับ syntax error ของไฟล์ ESM (import/export) เมื่อ package.json ไม่ได้ตั้ง type=module
      // จึงตรวจแบบ module ผ่าน stdin เมื่อไฟล์ .js มี import/export ที่ต้นบรรทัด
      let esmSource = null, syntaxOk = false;
      if (/\.js$/i.test(rel)) { try { const src = fs.readFileSync(out, 'utf8'); if (/^[ \t]*(?:import[ \t]+[\w{*'"]|export[ \t]+(?:default|const|let|var|function|class|async|\{|\*))/m.test(src)) esmSource = src; } catch { /* fall back to file check */ } }
      try {
        if (isWorker) checkWorkerSyntax(esmSource ?? fs.readFileSync(out, 'utf8'), workerFileSourceType(root, out, esmSource));
        else if (esmSource !== null) execFileSync(process.execPath, ['--check', '--input-type=module'], { input: esmSource, cwd: root, timeout: 10000, stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH || '' } });
        else execFileSync(process.execPath, ['--check', rel], { cwd: root, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH || '' } });
        res.push('✓ ' + rel);
        syntaxOk = true;
      }
      catch (e) { bad++; res.push(`✗ ${rel}: ` + String(e.stderr || e.message).split(root).join('.').split(ROOT).join('<workspace>').split('\n').filter(Boolean).slice(0, 6).join(' | ').slice(0, 500)); }
      if (syntaxOk) for (const x of reviewAfterWrite(out, rel, f)) { if (x.level === '✗') bad++; else warned++; res.push(`${x.level} ${x.text}`); }
      else PREVIOUS_TEXT.delete(out);
    } else if (/\.html?$/i.test(rel)) {
      const html = fs.readFileSync(out, 'utf8');
      const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]
        .filter(match => !/\bsrc\s*=/.test(match[1]) && !/\btype\s*=\s*[\"']?(?:application\/(?:ld\+)?json|importmap)/i.test(match[1]));
      let checked = 0;
      for (const match of scripts) {
        const scriptType = (match[1].match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i) || []).slice(1).find(value => value !== undefined);
        const moduleScript = String(scriptType || '').trim().toLowerCase() === 'module';
        try {
          if (isWorker) checkWorkerSyntax(match[2], moduleScript ? 'module' : 'script');
          else execFileSync(process.execPath, moduleScript ? ['--check', '--input-type=module'] : ['--check'], {
            input: match[2], timeout: 10000, stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH || '' }
          });
          checked++;
        } catch (e) {
          bad++;
          const detail = String(e.stderr || e.message).split(root).join('.').split(ROOT).join('<workspace>').split('\n').filter(Boolean).slice(0, 6).join(' | ').slice(0, 500);
          res.push(`✗ ${rel}: inline script ${checked + 1} — ${detail}`);
          break;
        }
      }
      if (!res.some(x => x.startsWith('✗ ' + rel + ':'))) {
        res.push(`✓ ${rel}${checked ? ` (inline scripts ${checked})` : ' (no inline scripts)'}`);
        for (const x of reviewAfterWrite(out, rel, f)) { if (x.level === '✗') bad++; else warned++; res.push(`${x.level} ${x.text}`); }
      } else PREVIOUS_TEXT.delete(out);
    } else if (/\.(?:jsx|tsx?|css|py)$/i.test(rel)) {
      // ไม่มีตัว parse ในระบบ: ตรวจเฉพาะของเดิมที่หายไป/คอมเมนต์เลื่อนงาน เพื่อให้เห็นเฉพาะเมื่อมีเรื่องต้องดู
      for (const x of reviewAfterWrite(out, rel, f)) { warned++; res.push(`${x.level} ${x.text}`); }
    }
  }
  if (!res.length) return '';
  // หมายเหตุสำคัญ: เป็นการวิเคราะห์โค้ดเท่านั้น ไม่ได้รันโปรแกรม — ผ่านจึงไม่ได้แปลว่าฟีเจอร์ทำงานจริง (กัน AI/ผู้ใช้เข้าใจผิดว่า ✓ = ทดสอบแล้ว)
  const header = `[ตรวจ syntax อัตโนมัติ${bad ? ' — พบข้อผิดพลาด ' + bad + ' ไฟล์' : ' — ผ่านทั้งหมด'}${warned ? ' · มีคำเตือน ' + warned + ' รายการ' : ''} · วิเคราะห์โค้ดเท่านั้น ยังไม่ได้รันโปรแกรมจริง]`;
  const note = (bad || warned) ? '\nต้องแก้ข้อผิดพลาดทุกรายการก่อนจบงาน และพิจารณาคำเตือนแต่ละข้อว่าเป็นของจริงหรือไม่ — ถ้าเป็นของจริงต้องแก้ ถ้าไม่ใช่ให้บอกเหตุผลสั้น ๆ ในรายงานสุดท้าย' : '';
  return header + '\n' + res.join('\n') + note;
}

function manifest(login) {
  const root = ensureRoot(login);
  return listFiles(root).filter(f => !f.path.startsWith('.agent/') && !sensitivePath(f.path)).map(f => {
    const b = fs.readFileSync(resolve(root, f.path));
    return { path: f.path, size: b.length, sha256: crypto.createHash('sha256').update(b).digest('hex'), executable: !!(f.mode & 0o111) };
  }).sort((a, b) => a.path.localeCompare(b.path));
}
function readArchiveFile(buffer, requestedPath, maxZip = 120 * 1024 * 1024) {
  const rel = safePath(requestedPath);
  if (sensitivePath(rel)) throw new Error('ป้องกันการอ่านไฟล์ที่อาจมี secret จาก Snapshot: ' + rel);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aicc-vault-read-'));
  try {
    unzip(buffer, tmp, maxZip);
    const full = path.resolve(tmp, ...rel.split('/'));
    if (!within(tmp, full) || !fs.existsSync(full) || !fs.statSync(full).isFile()) throw new Error('ไม่พบไฟล์ใน Snapshot: ' + rel);
    const b = fs.readFileSync(full);
    if (b.length > MAX_FILE) throw new Error('ไฟล์ใน Snapshot ใหญ่เกินขีดจำกัดการอ่าน');
    if (b.includes(0)) return `ไฟล์ไบนารี ${b.length} bytes`;
    return b.toString('utf8');
  } finally { removePath(tmp, { recursive: true, force: true }); }
}
function replaceWorkspaceFromZip(login, buffer, maxZip = MAX_ZIP, allowEmpty = false) {
  const root = userDir(login), parent = path.dirname(root);
  if (running.has(root)) throw new Error('มีคำสั่งกำลังรันอยู่ใน workspace — รอให้จบหรือกดหยุดก่อนนำเข้า ZIP');
  fs.mkdirSync(parent, { recursive: true });
  const stage = path.join(parent, '.import-' + crypto.randomBytes(8).toString('hex'));
  fs.mkdirSync(stage, { recursive: true });
  try {
    const result = unzip(Buffer.from(buffer), stage, maxZip, allowEmpty);
    const backup = root + '.old-' + crypto.randomBytes(4).toString('hex');
    if (fs.existsSync(root)) fs.renameSync(root, backup);
    try { fs.renameSync(stage, root); }
    catch (error) { if (fs.existsSync(backup)) fs.renameSync(backup, root); throw error; }
    if (fs.existsSync(backup)) fs.rm(backup, { recursive: true, force: true }, () => {});
    return result;
  } catch (error) { fs.rm(stage, { recursive: true, force: true }, () => {}); throw error; }
}


export const workspace = {
  maxZipBytes: MAX_ZIP,
  scrub(s) { return String(s).split(ROOT).join('<workspace>'); },
  importZip(login, b64, maxZip = MAX_ZIP, allowEmpty = false) { return replaceWorkspaceFromZip(login, Buffer.from(b64, 'base64'), maxZip, allowEmpty); },
  importZipBuffer(login, buffer, maxZip = MAX_ZIP, allowEmpty = false) { return replaceWorkspaceFromZip(login, buffer, maxZip, allowEmpty); },
  status(login) { return listFiles(ensureRoot(login)); },
  deleteWorkspace(login) { const root=userDir(login); if(running.has(root))throw new Error('มีคำสั่งกำลังรันอยู่ใน workspace — หยุดงานก่อนลบโปรเจกต์'); removePath(root,{recursive:true,force:true}); return true; },
  manifest(login) { return manifest(login); },
  tree(login, prefix = '') { const l = listFiles(ensureRoot(login)).filter(x => !sensitivePath(x.path) && x.path.startsWith(prefix)); return l.map(x => `${x.path} ${x.size}`).join('\n') || '(ไม่พบไฟล์)'; },
  read(login, p, start, end) { return readText(login, p, start, end); },
  write(login, files, opts) { return writeFiles(login, files, opts); },
  search(login, q) { const root = ensureRoot(login), needle = String(q || '').toLowerCase(); if (!needle) throw new Error('ต้องระบุคำค้น'); const hits = []; for (const f of listFiles(root)) { if (sensitivePath(f.path)) continue; const b = fs.readFileSync(resolve(root, f.path)); if (b.includes(0)) continue; const lines = b.toString('utf8').split('\n'); lines.forEach((line, i) => { if (line.toLowerCase().includes(needle)) hits.push(`${f.path}:${i + 1}: ${(f.path === '.agent/PROGRESS.md' ? redactSensitiveText(line) : line).trim()}`); }); } return hits.join('\n') || '(ไม่พบข้อความ)'; },
  zip(login) { return makeZip(login); }, summary(login) { return summary(login); },
  run(login, command, timeoutSec, signal, options) { return run(login, command, timeoutSec, signal, options); },
  runDetailed(login, command, timeoutSec, signal, options) { return runDetailed(login, command, timeoutSec, signal, options); },
  preload(login, maxChars, hint) { return preload(login, maxChars, hint); },
  preloadBundle(login, hint) { return preloadBundle(login, hint); },
  readMany(login, files) { return readMany(login, files); },
  check(login, files, maxFiles) { return checkFiles(login, files, maxFiles); },
  isSensitivePath(p) { return sensitivePath(safePath(p)); },
  readArchiveFile(buffer, p, maxZip) { return readArchiveFile(buffer, p, maxZip); }
};
