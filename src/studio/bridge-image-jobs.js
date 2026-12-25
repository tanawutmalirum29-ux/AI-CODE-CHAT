// Our authenticated GPU Bridge protocol only. Generic providers never enter this path.
import crypto from 'node:crypto';
import {paintFields} from '../../public/paint-settings.mjs';
import { MEDIA_EXT, isLocalQwenModel, normalizeCustomSize, openaiImageSize } from '../../public/studio-utils.mjs';

export const BRIDGE_IMAGE_PROTOCOL = 'ai-code-chat.image-jobs.v1';
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const STAGES = Object.freeze({ queued: 'รอคิว GPU', cleanup_pending: 'กำลังรอยืนยันการคืนทรัพยากร GPU', loading_model: 'กำลังโหลดโมเดล', encoding: 'กำลังเข้ารหัสภาพและข้อความ', processing: 'กำลังประมวลผล', decoding: 'กำลังถอดรหัสภาพ', saving: 'กำลังบันทึกภาพ', completed: 'สร้างภาพเสร็จแล้ว', failed: 'สร้างภาพไม่สำเร็จ', cancelled: 'ยกเลิกงานแล้ว' });
const TRANSIENT = new Set([408, 425, 429, 500, 502, 503, 504]);
const bridgeError = (message, status = 502, code = '') => Object.assign(new Error(message), { status, code });
export function bridgeImageCandidate(provider = {}) {
  if (provider.type !== 'openai') return false;
  try { return provider.gpuEndpoint === true || /\.proxy\.runpod\.net$/i.test(new URL(provider.base).hostname); } catch { return false; }
}
export function bridgeOwner(login, namespace = '') {
  const digest = namespace ? crypto.createHmac('sha256', namespace) : crypto.createHash('sha256');
  return digest.update('ai-code-chat:studio:owner:v1\0' + String(login)).digest('hex');
}
export function safeBridgeStatus(job) {
  const stage = Object.hasOwn(STAGES, job?.stage) ? job.stage : Object.hasOwn(STAGES, job?.status) ? job.status : 'processing';
  // null/strings must never become a fictitious zero-percent progress indicator.
  const progress = typeof job?.progress === 'number' && Number.isFinite(job.progress) && job.progress >= 0 && job.progress <= 100 ? job.progress : null;
  const elapsed = typeof job?.elapsed_seconds === 'number' && Number.isFinite(job.elapsed_seconds) && job.elapsed_seconds >= 0 ? job.elapsed_seconds : null;
  const metrics = {};
  for (const key of ['peak_vram_bytes', 'peak_ram_bytes', 'model_load_seconds', 'processing_seconds', 'generation_seconds', 'queue_seconds', 'completed_images', 'oom_retries', 'total_seconds', 'offload_count', 'attempts']) {
    const value = job?.metrics?.[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) metrics[key] = value;
  }
  for (const key of ['memory_profile', 'memory_mode', 'memory_active_profile', 'memory_active_mode', 'recommended_memory_profile']) { if (typeof job?.metrics?.[key] === 'string') metrics[key] = job.metrics[key].slice(0, 80); }
  metrics.memory_restart_required = job?.metrics?.memory_restart_required === true;
  return { stage, progress, elapsedSeconds: elapsed, metrics, text: `${STAGES[stage]}${progress === null ? '' : ` ${Math.round(progress)}%`}${metrics.memory_restart_required ? ' · โหมดหน่วยความจำที่เลือกต้องเริ่ม Worker ใหม่' : ''}` };
}
function pause(ms, signal) {
  if (signal?.aborted) return Promise.reject(bridgeError('หยุดติดตามชั่วคราว', 503, 'BRIDGE_POLL_PAUSED'));
  return new Promise((resolve, reject) => {
    const finish = () => { signal?.removeEventListener('abort', cancel); resolve(); };
    const timer = setTimeout(finish, ms); timer.unref?.();
    const cancel = () => { clearTimeout(timer); reject(bridgeError('หยุดติดตามชั่วคราว', 503, 'BRIDGE_POLL_PAUSED')); };
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

export function createBridgeImageClient(http, { pollMs } = {}) {
  const capabilityCache = new Map();
  async function readJson(response, max = 1024 * 1024) {
    const raw = await http.readCapped(response, max);
    try { return JSON.parse(raw.toString('utf8')); }
    catch { throw bridgeError('GPU Bridge ส่งข้อมูลที่อ่านไม่ได้', 502, 'BRIDGE_INVALID_RESPONSE'); }
  }
  async function capabilities(provider) {
    if (!bridgeImageCandidate(provider)) return null;
    const cacheKey = provider.base + ':' + crypto.createHash('sha256').update(provider.key || '').digest('hex');
    const cached = capabilityCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 60_000) return cached.value;
    let value;
    try {
      value = await readJson(await http.request(`${provider.base}/capabilities`, { headers: { authorization: `Bearer ${provider.key}` } }, { what: 'ตรวจความสามารถ GPU Bridge', timeoutMs: 20_000 }));
    } catch (error) {
      if (![404, 405, 501].includes(error.status)) { if (!error.responseReceived || error.status >= 500 || error.status === 408) error.code = 'BRIDGE_DISCOVERY_PENDING'; throw error; }
      value = null;
    }
    const supported = value?.object === 'bridge.capabilities' && value?.protocol === BRIDGE_IMAGE_PROTOCOL && value?.image_jobs?.version === 1 ? value : null;
    capabilityCache.set(cacheKey, { at: Date.now(), value: supported });
    return supported;
  }
  function fieldsFor(provider, options) {
    const g = options.params || {}, qwen = isLocalQwenModel(provider.model);
    const size = normalizeCustomSize(g.size, provider.maxPixels) || openaiImageSize(options.aspect, provider.model, provider.base);
    const extra = qwen ? (g.seed !== undefined ? { seed: g.seed } : {}) : {
      ...(g.negative ? { negative_prompt: g.negative } : {}), ...(g.steps ? { steps: g.steps } : {}),
      ...(g.cfg !== undefined ? { cfg_scale: g.cfg } : {}), ...(g.seed !== undefined ? { seed: g.seed } : {})
    };
    const body = { model: provider.model, prompt: options.prompt, ...paintFields(provider), memory_mode: provider.memoryMode || 'auto', allow_vae_tiling: provider.allowVaeTiling === true, ...(options.single ? { n: 1 } : options.n > 1 ? { n: options.n } : {}), ...(size ? { size } : {}), ...extra };
    if (options.refs.length && g.denoise && !qwen) body.strength = g.denoise;
    return body;
  }
  function bodyFor(provider, options) {
    const body = fieldsFor(provider, options);
    if (options.refs.length) {
      const form = new FormData();
      for (const [key, value] of Object.entries(body)) form.set(key, String(value));
      for (const ref of options.refs) form.append(options.refs.length > 1 ? 'image[]' : 'image', new Blob([ref.buffer], { type: ref.mime }), 'reference.' + MEDIA_EXT[ref.mime]);
      if (options.mask) form.set('mask', new Blob([options.mask.buffer], { type: options.mask.mime }), 'mask.' + MEDIA_EXT[options.mask.mime]);
      return { body: form, headers: {} };
    }
    return { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
  }
  async function run(provider, options, context, progress) {
    const state = context.state;
    const monitor = context.monitor && /^https:\/\/[a-z0-9-]+\.proxy\.runpod\.net\/v1$/.test(provider.base) ? context.monitor : null;
    let direct = false;
    if (state.protocol !== BRIDGE_IMAGE_PROTOCOL) {
      const supported = await capabilities(provider);
      if (!supported) return null;
      direct = context.pollOnce && monitor?.direct && context.manifest && supported.image_jobs.studio_direct === 1;
      const retention = supported.image_jobs.key_retention_seconds;
      if (Number.isFinite(retention) && retention > 0) state.retryUntil = Date.now() + retention * 1000;
      state.protocol = BRIDGE_IMAGE_PROTOCOL;
      // Workers already checkpointed the item. Persist the protocol with
      // submissionStartedAt before issuing a POST or releasing a grant.
      if (!context.pollOnce) await context.persist();
    }
    if (!state.key || !state.owner) throw bridgeError('ไม่มีข้อมูลกู้คืนงาน GPU', 500);
    const headers = { authorization: `Bearer ${provider.key}`, 'X-Bridge-Owner': state.owner };
    const request = async (suffix, init = {}, what = 'ตรวจสถานะงานภาพ') => readJson(await http.request(provider.base + suffix, { ...init, headers: { ...headers, ...init.headers } }, { what, timeoutMs: 30_000 }));
    const remember = async job => {
      if (!ID.test(String(job?.id || ''))) throw bridgeError('GPU Bridge ไม่ส่งรหัสงานที่ถูกต้อง', 502);
      if (state.id && state.id !== job.id) throw bridgeError('GPU Bridge ส่งรหัสงานไม่ตรงกับงานเดิม', 502);
      const firstReceipt = !state.id;
      state.id = job.id; state.lastContactAt = Date.now(); delete state.lastNetworkError; delete state.nextResumeAt; delete state.direct;
      state.remoteStatus = String(job.status || '').slice(0, 40);
      const safe = safeBridgeStatus(job);
      progress(safe.text, safe);
      // All other Worker status changes are committed with the response.
      if (firstReceipt || !context.pollOnce) await context.persist();
      return job;
    };
    let failures = 0;
    for (;;) {
      if (context.signal?.aborted) throw bridgeError('หยุดติดตามชั่วคราว', 503, 'BRIDGE_POLL_PAUSED');
      try {
        let job;
        if (!state.id) {
          if (state.submissionStartedAt) {
            if (state.direct) {
              // The Pod revokes any outstanding upload before returning the
              // durable job. Only an explicit null permits a server submission.
              const receipt = await request('/images/direct/claim', {method:'POST', headers:{'Idempotency-Key':state.key}});
              if (receipt?.job !== null && !receipt?.job?.id) throw bridgeError('ยังยืนยันงานเดิมไม่ได้');
              job = receipt.job;
            } else {
              try { job = await request('/images/jobs/by-key/' + encodeURIComponent(state.key)); }
              catch (error) { if (error.status !== 404) throw error; }
            }
            if (!job && state.retryUntil && Date.now() >= state.retryUntil)
              throw bridgeError('หมดเวลายืนยันรหัสงานเดิมแล้ว จึงไม่ส่งงาน GPU ซ้ำ', 410, 'BRIDGE_KEY_EXPIRED');
          }
          if (!job) {
            if (state.cancelRequested) throw bridgeError('ยกเลิกงานแล้ว', 409, 'BRIDGE_CANCELLED');
            if (direct && !state.submissionStartedAt) {
              const command = JSON.stringify(fieldsFor(provider, options));
              const commandPart = {size:Buffer.byteLength(command), sha256:crypto.createHash('sha256').update(command).digest('hex')};
              let grant;
              try {
                grant = await request('/images/direct/grant', {method:'POST',
                  headers:{'content-type':'application/json','Idempotency-Key':state.key,'X-Studio-Progress-Origin':monitor.origin},
                  body:JSON.stringify([commandPart,...context.manifest])}, 'ขอสิทธิ์ส่งงานภาพ');
              } catch { /* A grant alone cannot start work. Use the normal authenticated POST. */ }
              if (typeof grant?.ticket === 'string' && /^[A-Za-z0-9_-]{43}$/.test(grant.ticket)) {
                state.submissionStartedAt = Date.now();
                state.direct = true;
                progress('กำลังส่งงานตรงไปยัง GPU', {stage:'queued',progress:null});
                await context.persist();
                monitor.receive({base:provider.base, ticket:grant.ticket, command});
                throw bridgeError('รอยืนยันงานจาก GPU', 202, 'BRIDGE_JOB_PENDING');
              }
            }
            state.submissionStartedAt ||= Date.now(); await context.persist();
            await context.hydrate?.();
            const payload = bodyFor(provider, options);
            if (context.authorize) await context.authorize();
            job = await request('/images/jobs', { method: 'POST', body: payload.body, headers: { ...payload.headers, 'Idempotency-Key': state.key } }, 'ส่งงานภาพเข้า GPU');
          }
          await remember(job); // persist remote ID before any polling or download
        }
        if (state.cancelRequested) {
          job = await remember(await request(`/images/jobs/${encodeURIComponent(state.id)}/cancel`, { method: 'POST' }, 'ยกเลิกงานภาพ'));
        } else if (!(job?.status === 'completed' && job.image_count > 0)) {
          job = await remember(await request(`/images/jobs/${encodeURIComponent(state.id)}`,
            monitor ? { headers: { 'X-Studio-Progress-Origin': monitor.origin } } : {}));
          if (monitor && typeof job.progress_ticket === 'string' && /^[A-Za-z0-9_-]{43}$/.test(job.progress_ticket)) {
            monitor.receive({ base: provider.base, ticket: job.progress_ticket });
          }
        }
        failures = 0;
        if (job.status === 'cancelled') throw bridgeError('ยกเลิกงานแล้ว', 409, 'BRIDGE_CANCELLED');
        if (job.status === 'failed') throw bridgeError(String(job.error?.message || 'GPU ประมวลผลไม่สำเร็จ').slice(0, 700), 422, String(job.error?.code || 'BRIDGE_FAILED'));
        if (job.status === 'completed') {
          progress('กำลังดาวน์โหลดภาพที่บันทึกแล้ว', { ...safeBridgeStatus(job), stage: 'saving' });
          // The RunPod Bridge already serves the original PNG. Avoid holding
          // an additional Base64 JSON response and decoded copy in the Worker.
          if (context.pollOnce && Number.isInteger(job.image_count) && job.image_count >= 1 && job.image_count <= 4 && (!options.single || job.image_count === 1)) {
            try {
              const images = [];
              for (let i=0; i<job.image_count; i++) {
                const binary = await http.request(`${provider.base}/images/jobs/${encodeURIComponent(state.id)}/content/${i}`, { headers }, { what: 'ดาวน์โหลดภาพ', timeoutMs: 90_000 });
                if (binary.headers.get('content-type')?.split(';')[0] !== 'image/png') {
                  await binary.body?.cancel();
                  break;
                }
                images.push(await http.readCapped(binary, 42 * 1024 * 1024));
              }
              if (images.length === job.image_count) return images;
            } catch (error) {
              if (![404, 405, 501].includes(error.status)) throw error;
            }
          }
          const response = await http.request(`${provider.base}/images/jobs/${encodeURIComponent(state.id)}/result`, { headers }, { what: 'ดาวน์โหลดผลภาพ', timeoutMs: 90_000 });
          const result = await readJson(response, 230 * 1024 * 1024);
          if (options.single && (!Array.isArray(result?.data) || result.data.length!==1))
            throw bridgeError('ต้องได้รับหนึ่งไฟล์ต่องาน',422,'BRIDGE_INVALID_MEDIA');
          const outputs = [];
          for (const row of (Array.isArray(result?.data) ? result.data : []).slice(0, 4)) {
            if (typeof row?.b64_json !== 'string' || row.b64_json.length > 56 * 1024 * 1024 || !/^[A-Za-z0-9+/=\r\n]+$/.test(row.b64_json)) throw bridgeError('รูปแบบผลภาพจาก GPU Bridge ไม่ถูกต้อง', 422, 'BRIDGE_INVALID_MEDIA');
            outputs.push(Buffer.from(row.b64_json, 'base64'));
          }
          if (!outputs.length) throw bridgeError('GPU Bridge ไม่มีภาพผลลัพธ์', 422);
          return outputs;
        }
      } catch (error) {
        if (error.code === 'BRIDGE_JOB_PENDING' || error.code === 'GAME_STOPPED' || error.code === 'STUDIO_PERSISTENCE_FAILED' || error.code === 'BRIDGE_POLL_PAUSED' || error.code === 'BRIDGE_CANCELLED' || error.status === 422 || error.status === 410 || error.status === 409 || (error.responseReceived && !TRANSIENT.has(error.status) && !(error.status >= 500) && ![401, 403, 404].includes(error.status))) throw error;
        // A failed HTTP connection cannot determine a GPU job's outcome. Keep its ID,
        // reservation and recoverable state; never fall back to a synchronous POST.
        failures++;
        state.lastNetworkError = http.scrub(String(error.message || 'เชื่อมต่อไม่ได้')).slice(0, 500);
        progress('การเชื่อมต่อ GPU ขัดข้อง — ระบบจะติดตามงานเดิมต่อเมื่อเชื่อมต่อได้', { stage: state.remoteStatus || 'queued', progress: null, elapsedSeconds: null, metrics: {} });
        await context.persist();
      }
      // Workers keep their durable media lock only for this poll. A normal
      // pending result is not a network failure; retain the reported progress
      // and let the next browser poll resume the same persisted remote job.
      if (context.pollOnce) throw bridgeError('รอตรวจสถานะงาน GPU รอบถัดไป', 202, 'BRIDGE_JOB_PENDING');
      await pause(pollMs ?? Math.min(30_000, 2500 * (1 + failures)), context.signal);
    }
  }
  return { capabilities, run };
}
