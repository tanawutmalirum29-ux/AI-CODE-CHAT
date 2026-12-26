import {retiredModel} from '../../public/runpod-profiles.mjs';
import { modelLimits } from '../context/context-budget.mjs';
import { randomUUID } from 'node:crypto';

function problem(status,message) {
  throw Object.assign(new Error(message),{pairStatus:status});
}

async function read(reply) {
  if (!reply.ok || !reply.body) throw new Error('Pod unavailable');
  const reader = reply.body.getReader();
  const parts = [];
  let bytes = 0;
  for (;;) {
    const {value,done} = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 512*1024) {
      await reader.cancel();
      throw new Error('Response too large');
    }
    parts.push(value);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

export async function pairRunPod(code,{load,save,fetchPod=fetch}) {
  // The QR supplies a Pod ID and a port, never an arbitrary URL or permanent key.
  const match = typeof code === 'string' && /^AICC1:([a-z0-9][a-z0-9-]{4,55}):([1-9]\d{0,4}):([a-zA-Z0-9_-]{43})$/.exec(code);
  if (!match || Number(match[2])>65535 || match[1].length+match[2].length+1>63)
    problem(400,'QR นี้ไม่ใช่รหัสเชื่อม RunPod');
  const [,pod,rawPort,token] = match, port = Number(rawPort);
  const baseUrl = 'https://' + pod + '-' + port + '.proxy.runpod.net/v1';
  const call = (path,authorization,method='GET') => fetchPod(baseUrl+path,{
    method,headers:{authorization},redirect:'error',signal:AbortSignal.timeout(15000)
  });
  const reply = await call('/pair','Pair '+token,'POST');
  if ([401,403,410].includes(reply.status)) problem(410,'QR หมดอายุหรือใช้ไปแล้ว กรุณาสร้างภาพใหม่บน Pod');
  if (reply.status===404) problem(422,'Pod นี้ยังไม่มีระบบจับคู่ ให้อัปเดตตัวติดตั้งก่อน');
  const pair = await read(reply);
  const {key} = pair;
  let {role} = pair;
  if (pair.pod!==pod || pair.port!==port || typeof key!=='string' ||
      !/^[a-zA-Z0-9_.+/=-]{32,512}$/.test(key)) throw new Error('Invalid credentials');
  const catalog = await read(await call('/models','Bearer '+key));
  const rows = Array.isArray(catalog.data) ? catalog.data.slice(0,200) : [];
  const models = rows.flatMap(row=>{
    const id = row?.id;
    if (typeof id!=='string' || !/^[a-zA-Z0-9_./:+@-]{1,160}$/.test(id) ||
        id.includes(key) || id.includes(token) || retiredModel(id)) return [];
    const kind = row.kind || row.type;
    if (role === 'hyperswap') return kind === 'face_swap' && id === 'hyperswap_1a_256' ? [{id,kind}] : [];
    if (!['image','video','chat'].includes(kind)) return [];
    const meta = {id,kind,...modelLimits(row)};
    if (id==='qwen4-prompt' && Array.isArray(row.capabilities))
      meta.capabilities=['chat_jobs_v1','mali_context_v1','mali_turn','paint_options','duo_focus_v1'].filter(name=>row.capabilities.includes(name));
    if (row.vision===true || row.capabilities?.includes?.('vision')) meta.vision=true;
    if (Number.isFinite(row.max_seconds)) meta.max_seconds = Math.min(600,row.max_seconds);
    if (row.defaults) {
      meta.defaults = {};
      for (const k of ['steps','cfg_scale','size','seconds']) {
        const v = row.defaults[k];
        if (Number.isFinite(v) || (typeof v==='string' && /^\d+x\d+$/.test(v))) meta.defaults[k]=v;
      }
    }
    return [meta];
  });
  const find = kind => models.find(m=>m.kind===kind)?.id;
  // An old combined Pod may still provide useful image and video endpoints.
  if(role==='combo' && !find('chat') && (find('image') || find('video'))) role='studio';
  const chat = ['chat','combo'].includes(role), media = ['studio','combo'].includes(role);
  const swap = role==='hyperswap', type = swap ? 'facefusion' : 'openai';
  if ((swap && !find('face_swap')) || (!chat && !media && !swap) || (chat && !find('chat')) || (media && !find('image') && !find('video')))
    problem(422,'Pod ยังไม่มีโมเดลพร้อมใช้ ตรวจบริการแล้วสร้าง QR ใหม่');
  const st = await load();
  const providers = [...(st.providers || [])];
  const index = providers.findIndex(p=>p.type===type && p.baseUrl===baseUrl && !p.envKey && !!p.chatOnly===(!media && !swap));
  if (index<0 && providers.length>=200) problem(409,'จำนวนการเชื่อมต่อเต็มแล้ว');
  const old = providers[index], id = old?.id || randomUUID();
  const name = {hyperswap:'RunPod HyperSwap',chat:'RunPod Chat',combo:'RunPod Studio + Chat',studio:'RunPod Studio'}[role];
  const label = chat && find('chat')==='qwen4-prompt' ? (media ? 'มะลิ + พู่กัน' : 'มะลิ') : name;
  const generated = ['RunPod Chat','มะลิ'].some(title=>old?.name===title+' · '+port);
  const rec = {...old, id, name: old?.name && !generated ? old.name : label+' · '+port, type, baseUrl,
    model: swap ? find('face_swap') : chat ? find('chat') : find('image') || find('video'), models:models.map(m=>m.id),
    apiKey:key,envKey:'',gpuPort:port,gpuEndpoint:media,chatOnly:!media && !swap,pairedRunPod:true,
    studioModelsFetchedAt: Date.now(),studioModelMetadata:models};
  const pos = index<0 ? providers.length : index;
  providers[pos]=rec;
  await save({...st,providers,cur:chat ? pos : st.cur || 0});
  return {role,pod,port,id,model:rec.model,image:media && find('image'),video:media && find('video')};
}

// Never forward arbitrary fields from a user-supplied Pod's public health endpoint.
export function installationStatus(info) {
  const state = info.status === 'installing' ? info : info.installation || {};
  const out = { status: info.status === 'installing' ? 'installing' : 'online' };
  const known = ['movie-image','movie-video','image','wan','hyperswap','sulphur','qwen4','duo','moderation',
    'qwen25-coder-14b','qwen3-coder-30b','qwen3-coder-next-80b','qwen3-coder-next-80b-ud-q3km'];
  for (const name of ['common','alphaface_256','blendswap_256','ghost_1_256','ghost_2_256','ghost_3_256',
    'hififace_unofficial_256','hyperswap_1a_256','hyperswap_1b_256','hyperswap_1c_256','inswapper_128',
    'inswapper_128_fp16','simswap_256','simswap_unofficial_512','uniface_256','crossface_simswap',
    'crossface_ghost','crossface_hififace']) known.push('ff-'+name);
  if (['global','network'].includes(state.mode)) {
    // The Pod resolves its own attachment. Keep the public health allowlist
    // short enough to exclude API keys and pairing tokens for both kinds.
    if (typeof state.volumeId === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/i.test(state.volumeId))
      out.volumeId = state.volumeId;
    if (typeof state.mountPath === 'string' && /^\/[a-zA-Z0-9_ ./-]{1,160}$/.test(state.mountPath)
        && !state.mountPath.includes('..')) out.mountPath = state.mountPath;
    if (typeof state.connected === 'boolean') out.connected = state.connected;
  }
  if (state.mode === 'auto' && state.phase === 'failed' && ['io','check'].includes(state.storageError)) {
    out.storageError = state.storageError;
  }
  if (['global','ephemeral','network'].includes(state.mode)) {
    out.mode = state.mode;
    if (['io','check','disconnected'].includes(state.storageError)) out.storageError = state.storageError;
    if (Array.isArray(state.reused)) out.reused = known.filter(k=>state.reused.includes(k));
    if (state.inventory && typeof state.inventory === 'object') {
      out.inventory = {};
      for (const k of known) {
        const row = state.inventory[k];
        if (Number.isSafeInteger(row?.bytes) && row.bytes > 0)
          out.inventory[k] = {bytes:row.bytes,complete:row.complete===true};
      }
    }
  }
  if (['setup','verify','download','restore','publish','ready','failed','unverified'].includes(state.phase))
    out.phase = state.phase;
  if (known.includes(state.model)) out.model = state.model;
  if (Array.isArray(state.cached)) out.cached = known.filter(k=>state.cached.includes(k));
  if (Array.isArray(state.verified)) out.verified = known.filter(k=>state.verified.includes(k));
  if (typeof state.writable === 'boolean') out.writable = state.writable;
  if (typeof state.gpu === 'string' && /^[\w .()+-]{1,80}$/.test(state.gpu)) out.gpu = state.gpu;
  for (const key of ['cacheBytes','damaged','localFree','budget','vram','vramFree','ramFree','seconds','percent','bytesPerSecond','gpuRate']) {
    if (Number.isFinite(state[key]) && state[key]>=0 && state[key]<=Number.MAX_SAFE_INTEGER) out[key]=state[key];
  }
  if (out.percent != null) out.percent = Math.min(100,Math.floor(out.percent));
  return out;
}
