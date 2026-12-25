import {retiredModel} from '../../public/runpod-profiles.mjs';
import { modelLimits } from '../context/context-budget.mjs';
import { randomUUID } from 'node:crypto';
import { digest } from './ai-queue.mjs';

function fail(pairStatus, message) {
  throw Object.assign(Error(message), {pairStatus,status:pairStatus});
}
const validKey = key => typeof key === 'string' && /^[\w-]{43}$/.test(key);
// This logical base cannot be fetched by an HTTP client. Only a saved, sealed
// record can select the outbound queue. Never accept a destination from a QR.
export const aiBase = device => 'aicc://' + digest(device).slice(0,32) + '/v1';

// Old bundled servers identified themselves as Mali plus the device fingerprint.
// Leave custom upstreams (including ones serving Qwen3) and stored history alone.
export function retiredMali(provider) {
  return provider?.pairedAI === true && /^มะลิ(?: · [\w-]{6})?$/.test(provider.name) &&
    /^Qwen3-(?:4B-Instruct-2507(?:-Uncensored)?|1\.7B|0\.6B)$/.test(provider.model);
}
const retiredMessage = 'มะลิรุ่นเดิมเลิกใช้แล้ว ติดตั้งมะลิ Qwen4 Prompt บน RunPod แล้วเชื่อมต่อใหม่';

export function resolveAI(input, saved) {
  if (retiredMali(saved) || retiredModel(input.model || saved.model)) fail(410,retiredMessage);
  if (!validKey(saved.apiKey)) fail(403,'ตัดการเชื่อมต่อแล้ว กรุณาสแกน QR ใหม่');
  if (!/^aicc:\/\/[\w-]{32}\/v1$/.test(saved.baseUrl) || saved.baseUrl !== input.baseUrl ||
      input.type !== 'openai' || input.envKey || input.apiKey && input.apiKey !== saved.apiKey)
    fail(400,'เปลี่ยนปลายทางหรือคีย์ของ AI Server ไม่ได้');
  return {type:'openai', base:saved.baseUrl, aiKey:saved.apiKey, key:'',
    model:String(input.model || saved.model).slice(0,160),
    limits:modelLimits(saved.studioModelMetadata?.find(row=>row.id===(input.model || saved.model))),
    autoTokens:input.autoTokens ?? saved.autoTokens ?? true,
    maxTokens:Math.max(1,Number(input.maxTokens || saved.maxTokens) || 4096)};
}

export async function aiCatalog(dispatch, key) {
  const response = await dispatch('submit','Bearer '+key,{kind:'models',payload:{}});
  if (!response.ok) fail(503,'AI Server Offline · ตรวจอินเทอร์เน็ตและโปรแกรมที่รันโมเดล');
  const {data} = await response.json().catch(()=>({}));
  const ids = new Map();
  for (const item of Array.isArray(data) ? data.slice(0,200) : []) {
    const id = item?.id;
    if (typeof id !== 'string' || !/^[\w./:+@-]{1,160}$/.test(id) ||
        id.includes(key) || retiredModel(id) || id === '__proto__') continue;
    if (item.kind && item.kind !== 'chat') continue;
    ids.set(id,{id,kind:'chat',...modelLimits(item)});
  }
  if (!ids.size) fail(422,'AI Server ยังไม่มีโมเดลแชทที่พร้อมใช้');
  return [...ids.values()];
}

export async function pairAI(code, {dispatch,origin,load,save}) {
  const match = typeof code === 'string' && /^AICC2:(\d{10}):([\w-]{43})$/.exec(code);
  if (!match) fail(400,'รูปแบบ QR สำหรับ AI Server ไม่ถูกต้อง');
  const expires = Number(match[1])*1000;
  if (expires <= Date.now() || expires > Date.now()+610000) fail(410,'QR หมดอายุ กรุณาสร้างใหม่');
  const result = await dispatch('submit','Pair '+digest(origin+'\n'+code),{kind:'pair',payload:{code}});
  if (!result.ok) fail(410,'ใช้ QR นี้แล้วหรือเครื่องออฟไลน์ ตรวจเว็บปลายทางแล้วสร้าง QR ใหม่');
  const {key,name,device} = await result.json();
  if (!validKey(key) || !validKey(device) || key === device || key === match[2] || expires <= Date.now()) fail(410,'ยืนยันสิทธิ์ไม่สำเร็จ กรุณาสร้าง QR ใหม่');
  const models = await aiCatalog(dispatch,key);
  const baseUrl = aiBase(device);
  const st = await load(), providers = [...(st.providers || [])];
  let index = providers.findIndex(item => item.pairedAI && item.baseUrl === baseUrl);
  const old = providers[index];
  if (!old && providers.length >= 200) fail(409,'จำนวนการเชื่อมต่อเต็มแล้ว');
  if (!old) index = providers.length;
  const label = typeof name === 'string' && /^[\w .()\u0E00-\u0E7F-]{1,36}$/.test(name) &&
    !key.includes(name) && name.toLowerCase() !== 'runpod qwen chat' ? name : 'AI Server';
  const ids = models.map(m=>m.id);
  const record = {...old, id:old?.id || randomUUID(), name:old?.name || label+' · '+digest(device).slice(0,6),
    baseUrl, type:'openai', apiKey:key, envKey:'', pairedAI:true, chatOnly:true, gpuEndpoint:false,
    models:ids, model:ids.includes(old?.model) ? old.model : ids[0], maxTokens:old?.maxTokens || 4096, autoTokens:old?.autoTokens ?? true,
    studioModelMetadata:models, studioModelsFetchedAt:Date.now()};
  if (retiredMali(record)) {
    await revokeAI(dispatch,record);
    fail(410,retiredMessage);
  }
  providers[index] = record;
  await save({...st, providers, cur:index, amode:'off'});
  if (old?.apiKey && old.apiKey !== key) await revokeAI(dispatch,old);
  return {role:'chat',pairedAI:true,id:record.id,name:record.name,model:record.model};
}

// Settings deletion is authoritative even if the agent or the queue is offline.
// When reachable, also cancel queued requests and invalidate the loopback token.
export async function revokeAI(dispatch,record) {
  if (!record?.pairedAI || !record.apiKey) return;
  try { await dispatch('revoke','Bearer '+record.apiKey,{}); } catch {}
}
