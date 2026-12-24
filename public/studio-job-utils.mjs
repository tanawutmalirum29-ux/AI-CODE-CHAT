import { localFile, rememberPreview } from './studio-upload.mjs';

const PREFIX = 'studio.pending-request.v1.';
const RUNPOD = /^https:\/\/[a-z0-9-]+\.proxy\.runpod\.net\/v1$/;
const isTicket = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const cleanBase = value => typeof value === 'string' ? value.replace(/\/+$/, '') : '';
const fileIds = item => [...(item.refIds || []), ...(item.maskId ? [item.maskId] : [])];
const post = (body, ms) => ({method:'POST', body, credentials:'omit', redirect:'error',
  referrerPolicy:'no-referrer', cache:'no-store', signal:AbortSignal.timeout(ms)});

const watches = new Map(), deliveries = new Map();
globalThis.addEventListener?.('pagehide', () => { watches.clear(); deliveries.clear(); });

export function directHeaders(body) {
  return body.kind === 'image' && RUNPOD.test(cleanBase(body.provider?.baseUrl)) &&
    (body.refIds?.length || 0) <= 1 && fileIds(body).every(id => localFile(id)?.type.startsWith('image/'))
    ? {'X-Studio-Direct':'1'} : {};
}

// A successful /generate already represents a durable Studio job. If the Pod
// response is lost, only the server may reconcile it or submit the same key.
export async function watchStudioJob({item, monitor}, providerBase, fetchImpl = fetch) {
  watches.delete(item?.id);
  if (item?.status !== 'running' || !monitor || monitor.base !== cleanBase(providerBase) ||
      !RUNPOD.test(monitor.base) || !isTicket(monitor.ticket)) return;
  const grant = {id:item.id, base:monitor.base, ticket:monitor.ticket, until:Date.now()+115000};
  if (monitor.command === undefined) { watches.set(item.id,grant); return; }
  if (typeof monitor.command !== 'string' || item.kind !== 'image' || item.cancelRequested) return;
  try {
    const files = fileIds(item).map(localFile);
    if (files.some(file => !file?.type.startsWith('image/'))) return;
    const payload = new Blob([grant.ticket, monitor.command, ...files]);
    const sent = await fetchImpl(grant.base+'/images/direct', post(payload, 60000));
    if (!sent.ok || Number(sent.headers.get('content-length')) > 1024) return;
    const {ticket} = await sent.json();
    if (!isTicket(ticket)) return;
    item.statusText = 'GPU รับงานแล้ว';
    watches.set(item.id,{...grant, direct:true, ticket, until:Date.now()+590000});
  } catch { /* next /items claims this job, even if the connection broke before submit */ }
}

async function receiveImages(base, ticket, pending, fetchImpl) {
  const {count,id} = pending;
  const images = [];
  for (let i=0; i<count; i++) {
    const response = await fetchImpl(base+'/images/direct/content/'+i, post(ticket, 12000));
    const size = Number(response.headers.get('content-length'));
    const budget = 32 * 1024 * 1024 - [...deliveries.values()].reduce((n,row)=>n+row.bytes,0);
    if (!response.ok || response.headers.get('content-type') !== 'image/png' ||
        deliveries.get(id)!==pending || !Number.isSafeInteger(size) || size < 8 || size > budget) {
      await response.body?.cancel();
      return;
    }
    pending.bytes += size;
    const chunks = [], reader = response.body.getReader();
    let total = 0;
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      total += value.length;
      if (total > size) { await reader.cancel(); return; }
      chunks.push(value);
    }
    if (total !== size) return;
    const image = new Blob(chunks, {type:'image/png'});
    const signature = new Uint8Array(await image.slice(0,8).arrayBuffer());
    if (!signature.every((v,i) => v === [137,80,78,71,13,10,26,10][i])) return;
    images.push(image);
  }
  return images;
}

// Fetch from the Pod in parallel with the server's independent R2 save.
// Bind previews only to the exact item and outputs confirmed by Studio.
export async function reconcileStudioOutputs(items) {
  for (const [id,pending] of deliveries) {
    const item = items.find(row => row.id === id);
    if (item?.status === 'running') continue;
    if (item?.status === 'done' && item.outputs?.length === pending.count) {
      const images = await pending.images;
      if (deliveries.get(id)!==pending) continue;
      if (images) item.outputs.forEach((row,i) => {
        if (row.mime === 'image/png') rememberPreview(row.id, images[i]);
      });
    }
    deliveries.delete(id);
  }
}

export async function pollStudioProgress(items, fetchImpl = fetch) {
  const running = items.filter(item => item.status === 'running' || item.vaultSaving);
  for (const id of watches.keys()) if (!running.some(item=>item.id===id)) watches.delete(id);
  if (!running.length || !watches.size) return false;
  const results = await Promise.all(running.map(item=>pollOne(item,fetchImpl)));
  return results.every(Boolean);
}

async function pollOne(item,fetchImpl) {
  const grant = watches.get(item.id);
  if (!grant || item.cancelRequested || Date.now() >= grant.until) {
    watches.delete(item.id);
    return false;
  }
  try {
    const path = grant.direct ? '/images/direct/progress' : '/images/progress';
    const response = await fetchImpl(grant.base + path, post(grant.ticket, 5000));
    if (response.ok && Number(response.headers.get('content-length')) <= 1024) {
      const {status,progress,content_ticket:ticket,image_count:count} = await response.json();
      if (grant === watches.get(item.id) && !item.cancelRequested && item.status === 'running') {
        if (['queued','loading_model','encoding','processing','decoding','saving'].includes(status)) {
          item.progress = Number.isFinite(progress) && progress >= 0 && progress <= 100 ? progress : null;
          item.statusText = (status === 'queued' ? 'รอคิว GPU' : 'กำลังประมวลผลบน GPU') +
            (item.progress == null ? '' : ' ' + Math.round(item.progress) + '%');
          return true;
        }
        if (grant.direct && status === 'completed' && isTicket(ticket) && Number.isInteger(count) && count >= 1 && count <= 4) {
          const pending = {id:item.id, count, bytes:0};
          deliveries.set(item.id,pending);
          pending.images = receiveImages(grant.base, ticket, pending, fetchImpl).catch(()=>null);
        }
      }
    }
  } catch { /* the normal status request will reconcile the original job */ }
  if (watches.get(item.id) === grant) watches.delete(item.id);
  return false;
}

// Retry a lost acknowledgement only on the authenticated, idempotent route.
// The caller owns the request ID and immutable body across both attempts.
export async function sendStudioIntent(send, body) {
  const options = {method:'POST', body:JSON.stringify(body), headers:directHeaders(body)};
  try { return await send(options); }
  catch (error) {
    const code = error.status || error.providerStatus;
    if (!body.requestId || !(error instanceof TypeError || [408,502,503,504,522,524].includes(code))) throw error;
    await new Promise(resolve=>setTimeout(resolve,1200));
    if (globalThis.AdminLock?.leaving || globalThis.document?.hidden) throw error;
    return send(options);
  }
}

// Store only a request ID and time, never media, prompts or Pod credentials.
const pendingMemory = new Map();
export async function pendingStudioRequest(body, scope = 'studio', storage) {
  if (storage === undefined) { try { storage = globalThis.localStorage; } catch { /* private browsing */ } }
  const normalized = JSON.stringify(body);
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(scope + '\0' + normalized)))].map(value => value.toString(16).padStart(2, '0')).join('');
  const storageKey = PREFIX + hash;
  let saved;
  try { saved = JSON.parse(storage?.getItem(storageKey) || 'null'); } catch { /* storage unavailable */ }
  saved ||= pendingMemory.get(storageKey);
  if (saved && Date.now() - saved.at > 30 * 86400_000) saved = null;
  const id = /^[a-f0-9-]{36}$/.test(saved?.id || '') ? saved.id : crypto.randomUUID();
  if (pendingMemory.size >= 64) pendingMemory.delete(pendingMemory.keys().next().value);
  pendingMemory.set(storageKey, { id, at:saved?.at || Date.now() });
  try {
    // Cap browser bookkeeping without deleting a recent ambiguous submission.
    const old = [];
    for (let index = 0; index < (storage?.length || 0); index++) {
      const key = storage.key(index);
      if (key?.startsWith(PREFIX)) {
        try { const row = JSON.parse(storage.getItem(key)); if (Date.now() - row.at > 30 * 86400_000) old.push(key); } catch { old.push(key); }
      }
    }
    for (const key of old) storage.removeItem(key);
    storage?.setItem(storageKey, JSON.stringify({ id, at: saved?.at || Date.now() }));
  } catch { /* same in-memory ID still protects the current request */ }
  return { id, clear() {
    if (pendingMemory.get(storageKey)?.id === id) pendingMemory.delete(storageKey);
    try {
      if (JSON.parse(storage?.getItem(storageKey) || 'null')?.id === id) storage.removeItem(storageKey);
    } catch { /* optional browser storage */ }
  } };
}
export function formatGpuDiagnostics(payload) {
  if (!payload || payload.status !== 'ok') return 'ยังอ่านสถานะ GPU ไม่ได้ · ' + (payload?.errorCode || `HTTP ${payload?.httpStatus || '?'}`);
  const d = payload.diagnostics || {}, r = d.resources || {}, gpu = r.gpu || d.gpu || {}, ram = r.ram || {}, jobs = d.imageJobs || {}, adaptive = d.adaptive || {};
  const finite = value => typeof value === 'number' && Number.isFinite(value);
  const gib = bytes => finite(bytes) ? (bytes / 1024 ** 3).toFixed(1) + ' GiB' : 'ไม่ทราบ';
  const mib = value => finite(value) ? (value / 1024).toFixed(1) + ' GiB' : 'ไม่ทราบ';
  const seconds = value => finite(value) ? Math.round(value) + ' วินาที' : 'ไม่ทราบ';
  const active = jobs.active || {}, stats = jobs.statistics || {}, activeMetrics = active.metrics || {}, costs = stats.busy_cost_estimate || {};
  const cost = value => finite(value) ? value.toFixed(4) : 'ยังไม่กำหนดราคา/ไม่มีข้อมูล';
  const lines = [
    gpu.name || d.gpu?.name || 'ไม่พบข้อมูล GPU',
    `VRAM ใช้ ${mib(gpu.memoryUsedMiB)} · เหลือ ${mib(gpu.memoryFreeMiB)} / ${mib(gpu.memoryTotalMiB)}`,
    `RAM ใช้ ${gib(ram.usedBytes)} · พร้อมใช้ ${gib(ram.availableBytes)} / ${gib(ram.totalBytes)}`,
    `GPU Utilization ${finite(gpu.utilizationPercent) ? gpu.utilizationPercent + '%' : 'ไม่ทราบ'} · อุณหภูมิ ${finite(gpu.temperatureC) ? gpu.temperatureC + '°C' : 'ไม่ทราบ'}`,
    `โปรไฟล์ ${adaptive.active_profile || r.runtime?.profile || adaptive.profile || 'Auto'} · โหมด ${adaptive.active_mode || r.runtime?.mode || adaptive.mode || 'auto'}`,
    `โมเดลที่โหลด ${adaptive.loadedModel || jobs.loaded_model || jobs.active_model || active.model || 'ยังไม่มีข้อมูล'} · คิว ${jobs.queued ?? jobs.queue_depth ?? d.queue?.waiting ?? 'ไม่ทราบ'}`,
    `ขั้นตอน ${active.stage || jobs.active_stage || 'ว่าง/ยังไม่มีข้อมูล'} · ผ่านไป ${seconds(active.elapsed_seconds ?? jobs.elapsed_seconds)}`,
    `เฉลี่ยต่อภาพ ${seconds(stats.average_seconds_per_image ?? jobs.metrics?.average_seconds ?? jobs.average_seconds)} · Peak VRAM ${gib(activeMetrics.peak_vram_bytes ?? stats.sampled_peak_vram_bytes ?? jobs.metrics?.peak_vram_bytes ?? jobs.peak_vram_bytes)} · Peak RAM ${gib(activeMetrics.peak_ram_bytes ?? stats.sampled_peak_ram_bytes ?? jobs.metrics?.peak_ram_bytes ?? jobs.peak_ram_bytes)}`
  ];
  const manager = d.gpuManager;
  if (manager) {
    const state = {IDLE:'ว่าง', LOADING:'กำลังโหลด', READY:'พร้อม', PROCESSING:'กำลังทำงาน',
      UNLOADING:'กำลังคืน VRAM', WAITING_FOR_VRAM:'รอ VRAM', RECOVERING:'กำลังกู้คืนโมเดล', ERROR:'เกิดข้อผิดพลาด'};
    const speed = n => finite(n) ? n.toFixed(2) + ' โทเคน/วินาที' : 'ยังไม่มีข้อมูล';
    const duration = n => finite(n) ? n.toFixed(2) + ' วิ' : 'ยังไม่มีข้อมูล';
    const detail = ['GPU ' + (state[manager.state] || 'ยังไม่มีข้อมูล') + (manager.parallel ? ' · เปิดรับแชทระหว่างวาด' : '')];
    if (finite(ram.chargedBytes)) {
      detail.push('RAM ใน Pod รวม ' + gib(ram.chargedBytes) + ' · หน่วยความจำโปรแกรม ' + gib(ram.anonBytes) +
        ' · ข้อมูลไฟล์ ' + gib(ram.fileBytes) + ' (ส่วนที่ประเมินว่าคืนได้ ' + gib(ram.inactiveCleanBytes) + ')');
    }
    for (const row of manager.models || []) {
      detail.push([row.model, state[row.state] || 'ไม่ทราบ', 'VRAM ของโปรเซส ' + mib(row.vramMiB)].join(' · '));
      if (finite(row.rssAnonBytes)) detail.push('RAM ของ ' + row.model + ' · โปรแกรม ' + gib(row.rssAnonBytes) +
        ' · ไฟล์ที่แมปไว้ ' + gib(row.rssFileBytes) + ' (รวมอยู่ในยอด Pod แล้ว)');
    }
    if (finite(manager.context)) {
      if (finite(manager.cudaModelMiB)) detail.push('บัฟเฟอร์โมเดลบน GPU ' + mib(manager.cudaModelMiB) +
        (manager.pleLazy ? ' · อ่าน PLE ตามต้องการจากไฟล์' : ''));
      if (manager.unusedMtp) detail.push('ตรงกับบล็อก MTP ที่ไม่ได้เปิดใช้ ' + manager.unusedMtp + ' tensor');
      if (finite(manager.cpuModelMiB)) detail.push('บัฟเฟอร์โมเดลฝั่ง CPU ตาม log ' + mib(manager.cpuModelMiB));
      if (finite(manager.startupSeconds)) detail.push('เปิดชุดถึง Bridge ' + duration(manager.startupSeconds));
      if (finite(manager.loadCount)) detail.push('โหลดมะลิ ' + manager.loadCount + ' ครั้ง' + (manager.warmHandoff && manager.loadCount===1 ? ' · ใช้ตัวที่ทดสอบตอนเปิดเครื่อง' : ''));
      if (typeof manager.slotBusy==='boolean') detail.push('Slot ' + (manager.slotBusy?'กำลังทำงาน':'ว่าง') +
        ' · โทเคนแรก ' + duration(manager.firstTokenSeconds) + ' · โทเคนล่าสุดหลังเริ่ม ' + duration(manager.lastTokenSeconds));
      if (finite(manager.majorFaults)) detail.push('Major page faults ' + manager.majorFaults +
        ' · ข้อมูลที่อ่าน ' + gib(manager.readChars) + ' · อ่านจากดิสก์ตาม Linux ' + gib(manager.readBytes) + ' (อาจไม่รวมการอ่านผ่าน FUSE)');
      detail.push('Context ' + manager.context.toLocaleString('en-US') + ' โทเคน · อ่านพรอมป์ ' +
        speed(manager.promptTps) + ' · ตอบ ' + speed(manager.generationTps));
      if (finite(manager.gpuLayers)) detail.push('เลเยอร์บน GPU ' + manager.gpuLayers + '/' + manager.totalLayers +
        ' · KV ' + mib(manager.kvMiB) + ' · Flash Attention ' + (manager.flashAttention || 'ไม่ทราบ') +
        ' · Batch ' + (manager.batch ?? '?') + '/' + (manager.microBatch ?? '?'));
      if (manager.unusedUnknown) detail.push('มี tensor ที่ต้องตรวจเพิ่มเติม ' + manager.unusedUnknown + ' รายการ');
    }
    detail.push('ค่าล่าสุด · รอคิว ' + duration(manager.queueSeconds) + ' · สลับโมเดล ' + duration(manager.switchSeconds));
    if (finite(manager.context)) detail.push('โหลดมะลิ ' + duration(manager.loadSeconds));
    if (finite(manager.imageSeconds) || finite(manager.mediaLoadSeconds))
      detail.push('โหลดผ่านโหนด ' + duration(manager.mediaLoadSeconds) + ' · สร้างภาพ ' + duration(manager.imageSeconds));
    const torch = r.runtime?.torch;
    if (torch?.version) detail.push('PyTorch ' + torch.version + ' · CUDA ' + (torch.cudaVersion || 'ไม่ทราบ') +
      (torch.sdpaReady ? ' · SDPA ผ่านการทดสอบ' : ''));
    if (manager.paintTier) detail.push('พู่กัน ' + manager.paintMode + ' · ' + manager.paintTier +
      ' · สำรอง ' + mib(manager.reserveMiB) + (manager.tuned ? ' · ใช้ผลทดสอบที่บันทึกไว้' : ''));
    if (manager.residency) {
      const residency = {full:'ครบทั้งสามส่วน', partial:'บางส่วน', released:'คืนแล้ว'};
      detail.push('น้ำหนักโมเดลหลังถอดรหัส ' + (residency[manager.residency] || 'ยังไม่มีผลวัด') +
        (finite(manager.loadedMiB) ? ' · บน GPU ' + mib(manager.loadedMiB) + ' · นอก GPU ' + mib(manager.offloadedMiB) : ''));
    }
    if (finite(gpu.powerW)) detail.push('กำลังไฟ ' + gpu.powerW + (finite(gpu.powerLimitW) ? ' / ' + gpu.powerLimitW : '') + ' W');
    if (r.cpu?.name) detail.push('CPU ' + r.cpu.name + ' · ' + (r.cpu.usableCores ?? '?') + ' เธรด');
    if (finite(torch?.h2dGBps)) detail.push('ทดสอบคัดลอกไป GPU ' + torch.h2dGBps + ' GB/s · กลับ RAM ' +
      (torch.d2hGBps ?? '?') + ' GB/s · ภายใน GPU ' + (torch.deviceCopyGBps ?? '?') + ' GB/s');
    if (finite(stats.images_per_busy_hour)) detail.push('อัตราช่วงทำงาน ' + stats.images_per_busy_hour + ' ภาพ/ชม.');
    if (manager.cache) detail.push('แคช Runtime · ' + manager.cache);
    if (manager.lastError) detail.push('ปัญหา GPU ล่าสุด · ' + manager.lastError);
    lines.splice(1,0,...detail);
  }
  if (stats.jobs !== undefined) lines.push(`สำเร็จ ${stats.successful_images ?? 0} ภาพ · ล้มเหลว ${stats.failed_jobs ?? 0} งาน · อัตราล้มเหลว ${finite(stats.failure_rate) ? (stats.failure_rate * 100).toFixed(1) + '%' : 'ยังไม่มีข้อมูล'}`, `โหลดโมเดลครั้งแรก ${seconds(stats.first_model_load_seconds)} · Cold ${seconds(stats.cold_model_job_seconds)} · Warm ${seconds(stats.warm_model_job_seconds)}`, `Offload ${finite(stats.offload_count) ? stats.offload_count + ' ครั้ง' : 'ComfyUI ยังไม่รายงานจำนวนจริง'} · OOM Retry ${stats.oom_retries ?? 0} ครั้ง`, `ต้นทุนช่วงทำงาน/ภาพ ${cost(costs.per_successful_image)} · 100 ภาพ ${cost(costs.per_100_images)} · 1,000 ภาพ ${cost(costs.per_1000_images)}`);
  if (adaptive.restart_required || activeMetrics.memory_restart_required) lines.push('โหมดที่เลือกต้องเริ่ม GPU Worker ใหม่จึงเปลี่ยนการโหลดโมเดลได้');
  if (jobs.last_error?.message) lines.push('ข้อผิดพลาดล่าสุด: ' + jobs.last_error.message);
  lines.push(...(adaptive.warnings || []), ...(adaptive.blockers || []));
  return lines.join('\n');
}
