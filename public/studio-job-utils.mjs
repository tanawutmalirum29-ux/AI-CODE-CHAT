// Browser-only idempotency persistence: no prompt, image, credential or payload is stored.
const PREFIX = 'studio.pending-request.v1.';
// Only the submitting admin tab can poll this one job directly. A legacy
// Bridge, a terminal state or any uncertainty returns control to the app.
let watch;
export function watchStudioJob({item, monitor}, providerBase) {
  watch = null;
  if (item?.status !== 'running' || !monitor || monitor.base !== providerBase?.replace(/\/+$/, '') ||
      !/^https:\/\/[a-z0-9-]+\.proxy\.runpod\.net\/v1$/.test(monitor.base) ||
      !/^[A-Za-z0-9_-]{43}$/.test(monitor.ticket)) return;
  watch = {id:item.id, base:monitor.base, ticket:monitor.ticket, until:Date.now()+115000};
}
globalThis.addEventListener?.('pagehide', () => { watch = null; });

export async function pollStudioProgress(items, fetchImpl = fetch) {
  const grant = watch;
  if (!grant) return false;
  const running = items.filter(item => item.status === 'running' || item.vaultSaving);
  const item = running[0];
  if (running.length !== 1 || item.id !== grant.id || item.cancelRequested || Date.now() >= grant.until) {
    watch = null;
    return false;
  }
  try {
    const response = await fetchImpl(grant.base + '/images/progress', {
      method:'POST', body:grant.ticket, credentials:'omit', redirect:'error',
      referrerPolicy:'no-referrer', cache:'no-store', signal:AbortSignal.timeout(5000)
    });
    if (response.ok && Number(response.headers.get('content-length')) <= 1024) {
      const {status,progress} = await response.json();
      if (grant === watch && !item.cancelRequested && item.status === 'running' &&
          ['queued','loading_model','encoding','processing','decoding','saving'].includes(status)) {
        item.progress = Number.isFinite(progress) && progress >= 0 && progress <= 100 ? progress : null;
        item.statusText = (status === 'queued' ? 'รอคิว GPU' : 'กำลังประมวลผลบน GPU') +
          (item.progress == null ? '' : ' ' + Math.round(item.progress) + '%');
        return true;
      }
    }
  } catch { /* the normal status request will reconcile the original job */ }
  if (watch === grant) watch = null;
  return false;
}
export async function pendingStudioRequest(body, scope = 'studio', storage = globalThis.localStorage) {
  const normalized = JSON.stringify(body);
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(scope + '\0' + normalized)))].map(value => value.toString(16).padStart(2, '0')).join('');
  const storageKey = PREFIX + hash;
  let saved;
  try { saved = JSON.parse(storage?.getItem(storageKey) || 'null'); } catch { /* storage unavailable */ }
  const id = /^[a-f0-9-]{36}$/.test(saved?.id || '') ? saved.id : crypto.randomUUID();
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
  return { id, clear() { try { storage?.removeItem(storageKey); } catch { /* optional browser storage */ } } };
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
  if (stats.jobs !== undefined) lines.push(`สำเร็จ ${stats.successful_images ?? 0} ภาพ · ล้มเหลว ${stats.failed_jobs ?? 0} งาน · อัตราล้มเหลว ${finite(stats.failure_rate) ? (stats.failure_rate * 100).toFixed(1) + '%' : 'ยังไม่มีข้อมูล'}`, `โหลดโมเดลครั้งแรก ${seconds(stats.first_model_load_seconds)} · Cold ${seconds(stats.cold_model_job_seconds)} · Warm ${seconds(stats.warm_model_job_seconds)}`, `Offload ${finite(stats.offload_count) ? stats.offload_count + ' ครั้ง' : 'ComfyUI ยังไม่รายงานจำนวนจริง'} · OOM Retry ${stats.oom_retries ?? 0} ครั้ง`, `ต้นทุนช่วงทำงาน/ภาพ ${cost(costs.per_successful_image)} · 100 ภาพ ${cost(costs.per_100_images)} · 1,000 ภาพ ${cost(costs.per_1000_images)}`);
  if (adaptive.restart_required || activeMetrics.memory_restart_required) lines.push('โหมดที่เลือกต้องเริ่ม GPU Worker ใหม่จึงเปลี่ยนการโหลดโมเดลได้');
  if (jobs.last_error?.message) lines.push('ข้อผิดพลาดล่าสุด: ' + jobs.last_error.message);
  lines.push(...(adaptive.warnings || []), ...(adaptive.blockers || []));
  return lines.join('\n');
}
