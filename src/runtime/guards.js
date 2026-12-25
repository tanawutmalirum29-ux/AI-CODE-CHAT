// ฟังก์ชันตรวจสอบ/ป้องกันที่แยกออกมาให้ทดสอบได้ (ไม่พึ่ง express/pg)
import net from 'node:net';
import dns from 'node:dns/promises';

// ---------- SSRF ----------
export const isPrivateIp = ip => {
  ip = String(ip).toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  if (ip.startsWith('::ffff:')) { const v4 = ip.slice(7); return net.isIPv4(v4) ? isPrivateIp(v4) : true; }
  return ip === '::' || ip === '::1' || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip);
};
export const isPrivateHost = h => {
  h = String(h).toLowerCase();
  return /^(localhost|.*\.local|.*\.internal|.*\.localhost)$/.test(h) || h.startsWith('[') || (net.isIP(h) ? isPrivateIp(h) : false) ||
    /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h);
};
// ชื่อโฮสต์ที่ DNS ชี้เข้า IP ภายใน (เช่น 127.0.0.1.nip.io) ก็ต้องถูกบล็อก
export async function assertPublic(base, allowPrivate = false, lookup = dns.lookup) {
  if (allowPrivate) return;
  const h = new URL(base).hostname;
  if (net.isIP(h)) return; // IP ตรง ๆ ถูกตรวจใน isPrivateHost แล้ว
  let rs;
  try { rs = await lookup(h, { all: true }); } catch { return; } // DNS ล้ม → ให้ fetch รายงาน error เอง
  if (rs.some(r => isPrivateIp(r.address))) throw new Error('ไม่อนุญาต Base URL ที่ชื่อโฮสต์ชี้เข้าเครือข่ายภายใน');
}

// ---------- ลองใหม่เฉพาะข้อผิดพลาดชั่วคราว ----------
const PERMANENT = /insufficient_quota|exceeded your current quota|credit balance|billing|payment required|\b402\b|out of credits|insufficient credit(?:s)?|not enough credits|no credits|credits? (?:exhausted|depleted)|insufficient (funds|balance)|api key not valid|invalid.{0,20}api.?key|incorrect api key|unauthorized|\b401\b|\b403\b|permission_denied/i;
const TRANSIENT = /high demand|overload|unavailable|temporar|try again|rate.?limit|too many|(?:http|status|code|error)\W{0,3}(?:408|425|429|500|502|503|504)\b|^\W{0,2}(?:408|425|429|500|502|503|504)\b|fetch failed|ECONNRESET|ETIMEDOUT|timed? ?out|gateway timeout|terminated|ERR_INCOMPLETE_STREAM/i;
export const isPermanentError = m => PERMANENT.test(String(m));
// Some inference servers label a deterministic input rejection HTTP 500.
// Only inspect the upstream response, never the selected model or catalog.
const INPUT_REJECTED = /(?:image|video|media|multimodal|vision|content[ _-]?part|input).{0,64}(?:not supported|unsupported|not allowed|invalid format)|(?:unsupported|does not support|cannot process|unknown (?:part )?type|invalid (?:part )?type).{0,64}(?:image|video|media|vision|multimodal|content[ _-]?part)|context (?:window|size|length).{0,64}(?:exceed|too (?:long|large))|(?:exceed|too (?:long|large)).{0,64}context (?:window|size|length)/i;
export const shouldRetry = m => !PERMANENT.test(String(m)) && !INPUT_REJECTED.test(String(m)) && TRANSIENT.test(String(m));

// Normalize user-configured per-model credit estimates without treating null/empty values as free models.
export function normalizeModelRates(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out = {};
  for (const [rawModel, rawRate] of Object.entries(input).slice(0, 300)) {
    const model = String(rawModel).trim().slice(0, 120);
    const rate = typeof rawRate === 'number' ? rawRate : (typeof rawRate === 'string' && rawRate.trim() ? Number(rawRate) : NaN);
    if (model && Number.isFinite(rate) && rate >= 0 && rate <= 1000000) out[model] = rate;
  }
  return out;
}

export function normalizeCreditBudget(value) {
  const n = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() ? Number(value) : NaN);
  return Number.isFinite(n) && n > 0 && n <= 100000000 ? n : 0;
}

export function normalizeProviderCreditSettings({ isNew = false, sameEndpoint = false, modelRates, creditBudget } = {}) {
  const allowed = isNew || sameEndpoint;
  return {
    modelRates: allowed ? normalizeModelRates(modelRates) : {},
    creditBudget: allowed ? normalizeCreditBudget(creditBudget) : 0
  };
}

// ---------- ประเมินขนาดประวัติแบบรวม tool calls / tool results / รูปภาพ ----------
// ใช้จำนวนตัวอักษรโดยประมาณเพื่อเลี่ยง JSON.stringify ซ้ำหลายรอบในประวัติขนาดใหญ่
export function messageChars(m) {
  if (!m || typeof m !== 'object') return 0;
  let n = 128 + String(m.text || '').length;
  for (const image of Array.isArray(m.images) ? m.images : []) {
    n += 128 + String(image?.mime || '').length + String(image?.data || '').length;
  }
  for (const call of Array.isArray(m.toolCalls) ? m.toolCalls : []) {
    n += 128 + String(call?.id || '').length + String(call?.name || '').length;
    try { n += JSON.stringify(call?.input ?? {}).length; } catch { n += 1024; }
  }
  for (const result of Array.isArray(m.results) ? m.results : []) {
    n += 128 + String(result?.id || '').length + String(result?.content || '').length;
  }
  return n;
}

const compactText = (value, maxChars, label = 'เนื้อหาถูกย่อเพื่อควบคุมบริบท') => {
  const s = String(value ?? '');
  if (s.length <= maxChars) return s;
  const marker = `\n[…${label}; ตัด ${s.length - maxChars} ตัวอักษร…]\n`;
  const room = Math.max(0, maxChars - marker.length);
  const head = Math.ceil(room * 0.78), tail = Math.max(0, room - head);
  return s.slice(0, head) + marker + (tail ? s.slice(-tail) : '');
};

// ---------- เตรียมประวัติแชต: ตัดรูปเก่า + ตัดเป็นบทสนทนาทั้งช่วง ไม่ทิ้ง tool result โดด ๆ ----------
export function prepHistory(ms, maxChars = Infinity) {
  if (!Array.isArray(ms) || !ms.length) throw new Error('ไม่มีข้อความ');
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Math.floor(Number(maxChars)) : Infinity;
  // Keep every turn and image by default. Context reduction is only invoked
  // after the provider explicitly reports that its real context window was exceeded.
  let out = ms.slice();
  let cut = 0;
  let total = out.reduce((n, m) => n + messageChars(m), 0);

  // ตัดเป็น turn: user หนึ่งข้อความและ assistant/tool ทั้งหมดจนถึง user ถัดไป
  // จึงไม่เหลือ tool result ที่ไม่มี assistant tool_call ต้นทาง
  while (total > limit && out.length > 1) {
    const nextUser = out.findIndex((m, i) => i > 0 && m?.role === 'user' && !m.internal);
    if (nextUser < 0) break;
    total -= out.slice(0, nextUser).reduce((n, m) => n + messageChars(m), 0);
    out = out.slice(nextUser);
    cut += nextUser;
  }
  while (out.length > 1 && out[0]?.role !== 'user') { total -= messageChars(out[0]); out = out.slice(1); cut++; }
  return { messages: out, trimmed: cut, chars: Math.max(0, total), overBudget: total > limit };
}

// ย่อประวัติภายใน Agent ทุกครั้งก่อนยิงโมเดล:
// รอบ tool เก่าถูกแปลงเป็นบันทึกข้อความ เพื่อไม่ส่ง JSON args/ผลลัพธ์ดิบซ้ำไปเรื่อย ๆ
// รอบ tool ล่าสุดยังเก็บรูปแบบเดิมไว้เพื่อให้โมเดลเห็นผลล่าสุดแบบเต็ม
export function compactAgentHistory(ms, maxChars = Infinity) {
  if (!Array.isArray(ms)) throw new Error('ประวัติ Agent ไม่ถูกต้อง');
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Math.floor(Number(maxChars)) : Infinity;
  let out = ms.map(m => m && typeof m === 'object' ? { ...m, ...(Array.isArray(m.toolCalls) ? { toolCalls: m.toolCalls.map(c => ({ ...c })) } : {}), ...(Array.isArray(m.results) ? { results: m.results.map(r => ({ ...r })) } : {}), ...(Array.isArray(m.images) ? { images: m.images.map(i => ({ ...i })) } : {}) } : m);
  if (!Number.isFinite(limit)) return { messages: out, trimmed: 0, compacted: 0, chars: out.reduce((n, m) => n + messageChars(m), 0), overBudget: false };
  let trimmed = 0;
  let chars = out.reduce((n, m) => n + messageChars(m), 0);
  // เมื่อต้องลดบริบท แรกสุดให้ลบ turn เก่าทั้งช่วง จนเหลือ user ล่าสุดและสิ่งที่ตามมา
  while (chars > limit && out.length > 1) {
    const nextUser = out.findIndex((m, i) => i > 0 && m?.role === 'user' && !m.internal);
    if (nextUser < 0) break;
    chars -= out.slice(0, nextUser).reduce((n, m) => n + messageChars(m), 0);
    out = out.slice(nextUser);
    trimmed += nextUser;
  }
  const pairs = [];
  for (let i = 0; i < out.length - 1; i++) {
    if (out[i]?.role === 'assistant' && Array.isArray(out[i].toolCalls) && out[i + 1]?.role === 'tool') pairs.push(i);
  }
  // ยุบ interaction เก่าทั้งหมด ยกเว้นชุดล่าสุด เพื่อคง protocol ที่ผู้ให้บริการต้องการ
  for (const i of pairs.slice(0, -1).reverse()) {
    const assistant = out[i], tool = out[i + 1];
    const resultById = new Map((tool.results || []).map(r => [r.id, r]));
    const summary = (assistant.toolCalls || []).map(call => {
      const result = resultById.get(call.id);
      const input = call.input && typeof call.input === 'object' ? call.input : {};
      const files = Array.isArray(input.files) ? input.files.map(f => `${f?.delete ? 'ลบ' : f?.edits ? 'แก้' : 'เขียน'} ${String(f?.path || '?').slice(0, 160)}`).slice(0, 20).join(', ') : '';
      const refs = [input.path, input.path_prefix, input.query, input.q, input.command]
        .filter(v => typeof v === 'string' && v.trim()).map(v => String(v).slice(0, 180)).join(' | ');
      const context = [files, refs].filter(Boolean).join(' · ');
      const resultText = result ? compactText(result.content || '', 500, 'ผลลัพธ์เครื่องมือเก่าถูกย่อ') : 'ไม่มีผลลัพธ์';
      return `- ${String(call.name || 'tool').slice(0, 80)}${context ? ` (${context})` : ''}: ${result?.isError ? 'ERROR ' : ''}${resultText}`;
    }).join('\n');
    const text = [assistant.text || '', summary ? `[สรุปผลเครื่องมือรอบก่อน]\n${summary}` : ''].filter(Boolean).join('\n\n');
    out.splice(i, 2, { role: 'assistant', text: compactText(text, 7000, 'ประวัติ Agent เก่าถูกย่อ') });
  }

  chars = out.reduce((n, m) => n + messageChars(m), 0);
  let compacted = 0;
  if (chars > limit) {
    // ลดผลลัพธ์เครื่องมือเก่าก่อน โดยไม่แตะ tool_call/result id และเก็บรายละเอียดของรอบล่าสุดมากกว่า
    const resultMessages = out.map((m, i) => ({ m, i })).filter(x => x.m?.role === 'tool');
    const caps = [6000, 2500, 1000, 400];
    for (const cap of caps) {
      for (const { m } of resultMessages) {
        for (const r of m.results || []) {
          if (String(r.content || '').length > cap) {
            r.content = compactText(r.content, cap, 'ผลลัพธ์เครื่องมือถูกย่อ; เรียกเครื่องมืออ่านซ้ำได้');
            compacted++;
          }
        }
      }
      chars = out.reduce((n, m) => n + messageChars(m), 0);
      if (chars <= limit) break;
    }
  }
  if (chars > limit) {
    // ข้อความ assistant เก่าที่ไม่ใช่ tool protocol ย่อได้โดยไม่ทำลายโครงสร้าง API
    for (let i = 0; i < out.length; i++) {
      const m = out[i];
      if (m?.role === 'assistant' && !m.toolCalls?.length && String(m.text || '').length > 1200) {
        m.text = compactText(m.text, 1200, 'คำตอบก่อนหน้าถูกย่อ');
        compacted++;
      }
    }
    chars = out.reduce((n, m) => n + messageChars(m), 0);
  }
  return { messages: out, chars, compacted, trimmed, overBudget: chars > limit };
}

// ---------- จัดการคีย์ที่บันทึกไว้ (ฟังก์ชันบริสุทธิ์ ทดสอบได้) ----------
export const dropKey = (st, id) => { const ps = st.providers || []; return ps.some(p => p.id === id) ? { ...st, providers: ps.map(p => (p.id === id ? { ...p, apiKey: '' } : p)) } : null; };
export const dropAllKeys = st => ({ ...st, providers: (st.providers || []).map(p => ({ ...p, apiKey: '' })) });
export const dropProvider = (st, id) => {
  const ps = st.providers || [], i = ps.findIndex(p => p.id === id); if (i < 0) return null;
  const providers = ps.filter((_, j) => j !== i); let cur = Number(st.cur) || 0; if (i < cur) cur--;
  return { ...st, providers, cur: Math.max(0, Math.min(cur, providers.length - 1)) };
};

// ---------- ตรวจว่าเอเจนต์ "แค่วางโค้ด/แนะนำ" แล้วหยุด โดยยังไม่ได้แก้ไฟล์จริง ----------
export const looksUnfinished = t => {
  t = String(t || '');
  if (/^[ \t]*<{4,}[ \t]*$/m.test(t) && /^[ \t]*>{4,}[ \t]*$/m.test(t)) return true; // บล็อก <<<< ==== >>>>
  return /(ควร|แนะนำให้|ต้อง)(จะ)?\s*(อัป|แก้|เปลี่ยน|ปรับ)|ยังไม่(ได้)?แก้|\b(you should (update|fix|change)|needs? to be (updated|fixed|changed))\b/i.test(t);
};

// โมเดลประกาศว่า "เริ่มทำ/ทำเสร็จแล้ว" แต่ยังไม่เคยเรียก tool และยังไม่มีไฟล์เปลี่ยน
export const claimsWorkWithoutTools = t => /เริ่มดำเนิน|ดำเนินการ(แก้|เขียน|ปรับ)|แผนการดำเนินงาน|ไฟล์ที่เปลี่ยนแปลง|ได้(ดำเนินการ)?(แก้ไข|ปรับปรุง|เขียน)|แก้ไข.{0,30}(เสร็จ|ครบถ้วน)|\bI(?:'ll| will) (?:start|begin|now)\b|\bI(?:'ve| have) (?:updated|fixed|implemented|modified|changed)\b/i.test(String(t || ''));
