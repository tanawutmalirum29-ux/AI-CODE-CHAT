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

export async function pairRunPod(code,{load,save,saveSwap,fetchPod=fetch}) {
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
  const {role,key} = pair;
  if (pair.pod!==pod || pair.port!==port || typeof key!=='string' ||
      !/^[a-zA-Z0-9_.+/=-]{32,512}$/.test(key)) throw new Error('Invalid credentials');
  const catalog = await read(await call('/models','Bearer '+key));
  const rows = Array.isArray(catalog.data) ? catalog.data.slice(0,200) : [];
  if (role==='hyperswap') {
    if (port!==8001 || !rows.some(m=>m.id==='hyperswap_1a_256' && m.type==='face_swap'))
      problem(422,'บริการ HyperSwap ไม่ตรงกับพอร์ตหรือโมเดลที่กำหนด');
    const result=await saveSwap(baseUrl,key);
    if (!result.connection) problem(422,'ตรวจสอบ HyperSwap ไม่ผ่าน โปรดตรวจสถานะ GPU และอัปเดตตัวติดตั้ง');
    return {role,pod,port,model:'HyperSwap 1a'};
  }
  const models = rows.flatMap(row=>{
    const id = row?.id;
    if (typeof id!=='string' || !/^[a-zA-Z0-9_./:+@-]{1,160}$/.test(id) ||
        id.includes(key) || id.includes(token) || id==='ai-code-chat-fiction') return [];
    const kind = row.kind || row.type;
    if (!['image','video','chat'].includes(kind)) return [];
    const meta = {id,kind};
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
  const chat = ['chat','combo'].includes(role), media = ['studio','combo'].includes(role);
  if ((!chat && !media) || (chat && !find('chat')) || (media && !find('image') && !find('video')))
    problem(422,'Pod ยังไม่มีโมเดลพร้อมใช้ ตรวจบริการแล้วสร้าง QR ใหม่');
  const st = await load();
  const providers = [...(st.providers || [])];
  const index = providers.findIndex(p=>p.type==='openai' && p.baseUrl===baseUrl && !p.envKey && !!p.chatOnly===!media);
  if (index<0 && providers.length>=200) problem(409,'จำนวนการเชื่อมต่อเต็มแล้ว');
  const old = providers[index], id = old?.id || randomUUID();
  const name = {chat:'RunPod Chat',combo:'RunPod Studio + Chat',studio:'RunPod Studio'}[role];
  const rec = {...old, id, name: old?.name || name+' · '+port, type:'openai', baseUrl,
    model: chat ? find('chat') : find('image') || find('video'), models:models.map(m=>m.id),
    apiKey:key,envKey:'',gpuPort:port,gpuEndpoint:media,chatOnly:!media,pairedRunPod:true,
    studioModelsFetchedAt: Date.now(),studioModelMetadata:models};
  const pos = index<0 ? providers.length : index;
  providers[pos]=rec;
  await save({...st,providers,cur:chat ? pos : st.cur || 0});
  return {role,pod,port,id,model:rec.model,image:media && find('image'),video:media && find('video')};
}
