import fs from 'node:fs';

// Missing files are the only case that may initialize a new state. Do not
// cache an empty replacement after a read failure or malformed JSON.
export function readJsonState(file, defaults, valid = value => value && typeof value === 'object' && !Array.isArray(value)) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (cause) {
    if (cause.code === 'ENOENT') return structuredClone(defaults);
    throw Object.assign(Error('อ่านฐานข้อมูลไม่สำเร็จ — ตรวจสิทธิ์และไฟล์เดิมก่อนดำเนินการต่อ'), {cause, status:503, code:'STATE_READ_FAILED'});
  }
  try {
    const value = JSON.parse(raw);
    if (!valid(value)) throw Error('invalid state structure');
    return {...defaults, ...value};
  } catch {
    // Parse errors may contain snippets of the original private data.
    throw Object.assign(Error('ข้อมูล JSON เสียหาย — เก็บไฟล์เดิมไว้ กรุณากู้คืนจากสำเนาสำรอง'), {status:503, code:'STATE_CORRUPT'});
  }
}

// Keep long-lived store references attached to their original maps and
// in-flight jobs while reverting an unsuccessful metadata commit.
export function restoreJsonState(target, saved) {
  if (Array.isArray(target) && Array.isArray(saved)) {
    const byId = new Map(target.filter(v => v && typeof v === 'object' && v.id != null).map(v => [v.id,v]));
    const next = saved.map(v => {
      const old = v && typeof v === 'object' && byId.get(v.id);
      if (old && !Array.isArray(v)) { restoreJsonState(old,v); return old; }
      return structuredClone(v);
    });
    target.splice(0,target.length,...next);
    return target;
  }
  for (const key of Object.keys(target)) if (!Object.hasOwn(saved,key)) delete target[key];
  for (const [key,value] of Object.entries(saved)) {
    const old = target[key];
    if (old && value && typeof old === 'object' && typeof value === 'object' && Array.isArray(old) === Array.isArray(value)) restoreJsonState(old,value);
    else target[key]=structuredClone(value);
  }
  return target;
}
