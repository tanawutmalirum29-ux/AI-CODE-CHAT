// Studio: แชทเจนภาพ / เจนวิดีโอ พร้อมอัปภาพอ้างอิง
// รองรับ OpenAI-compatible (images/generations, images/edits, videos), Google Gemini/Imagen/Veo
// งานรันเบื้องหลังเป็น job (กัน proxy timeout ของ Elastic Beanstalk) และเก็บผลไว้ใน DATA_DIR/studio/<ผู้ใช้>/
import fs from 'node:fs';
import {readJsonState, restoreJsonState} from '../runtime/json-state.mjs';
import { UploadError, parseUpload, existingUpload, uploadResult, uploadBody } from './studio-upload.mjs';
import { isWorker, workerStudioUpload, prepareMedia, readMediaBytes, materializeMedia, removedMediaFile, knownMediaSize, mediaReceipts, usingStudioR2, scopedMap, scopedSet, checkpointMedia, isolateStudioTask, MediaStorageError } from '../runtime/worker-runtime.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import { BRIDGE_IMAGE_PROTOCOL, bridgeImageCandidate, bridgeOwner, createBridgeImageClient } from './bridge-image-jobs.js';
import {
  STUDIO_LIMITS, MEDIA_EXT, sniffMedia, normalizeAspect, normalizeSeconds, normalizeCustomSize,
  openaiImageSize, openaiVideoSize, geminiVideoAspect, isLocalQwenModel,
  SWAP_PROFILES, swapProfileFor, isPodHyperSwap, buildSwapPrompt, buildPreservePrompt, isSwapOnlyType, normalizeGenParams
} from '../../public/studio-utils.mjs';


const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EXT_MIME = Object.fromEntries(Object.entries(MEDIA_EXT).map(([m, e]) => [e, m]));
const MEDIA_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'video/mp4', 'video/webm']);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clip = (s, n) => String(s ?? '').slice(0, n);

import { StudioError, createVault } from './studio-vault.mjs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// ---------- HTTP helpers ----------
export function createHttp({ fetchImpl = fetch, assertPublic, allowPrivate = false, secrets = () => [] } = {}) {
  const scrub = text => {
    let out = String(text ?? '');
    for (const s of secrets()) if (s && s.length >= 8) out = out.split(s).join('***');
    return out;
  };
  async function request(url, init = {}, { what = 'คำขอ', timeoutMs = 120_000 } = {}) {
    let res;
    try {
      res = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      const reason = e?.name === 'TimeoutError' ? `หมดเวลา (${Math.round(timeoutMs / 1000)} วินาที)` : (e?.cause?.code || e?.message || 'เชื่อมต่อไม่ได้');
      throw new StudioError(`${what}: ${scrub(reason)}`, 502);
    }
    if (!res.ok) {
      const body = scrub(await res.text().catch(() => '')).slice(0, 500);
      throw Object.assign(new StudioError(`${what}: HTTP ${res.status}${body ? ' — ' + body : ''}`, res.status), { responseReceived: true });
    }
    return res;
  }
  async function readCapped(res, maxBytes) {
    const len = Number(res.headers.get('content-length') || 0);
    if (len > maxBytes) throw new StudioError('ไฟล์ผลลัพธ์ใหญ่เกินกำหนด', 413);
    const chunks = []; let total = 0;
    for await (const chunk of res.body) {
      total += chunk.length;
      if (total > maxBytes) throw new StudioError('ไฟล์ผลลัพธ์ใหญ่เกินกำหนด', 413);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  // ดาวน์โหลด URL ที่ Provider ส่งกลับ: https เท่านั้น, ตรวจ host สาธารณะทุกครั้งที่ redirect, ส่ง header (คีย์) เฉพาะโฮสต์เดิม
  async function download(url, { headers = {}, maxBytes = 200 * 1024 * 1024, what = 'ดาวน์โหลดผลลัพธ์', timeoutMs = 300_000 } = {}) {
    let current = new URL(url); const origin = current.hostname;
    for (let hop = 0; hop < 4; hop++) {
      if (!allowPrivate && current.protocol !== 'https:') throw new StudioError(`${what}: ต้องเป็น https://`, 400);
      if (assertPublic) await assertPublic(current.origin, allowPrivate);
      let res;
      try {
        res = await fetchImpl(current.href, { headers: current.hostname === origin ? headers : {}, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      } catch (e) { throw new StudioError(`${what}: ${scrub(e?.message || 'เชื่อมต่อไม่ได้')}`, 502); }
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { current = new URL(res.headers.get('location'), current); continue; }
      if (!res.ok) throw new StudioError(`${what}: HTTP ${res.status}`, res.status);
      return readCapped(res, maxBytes);
    }
    throw new StudioError(`${what}: redirect มากเกินไป`, 502);
  }
  return { request, readCapped, download, scrub };
}

// ---------- Provider adapters ----------
const allRefs = o => o.mask ? [...o.refs, o.mask] : o.refs;
const inlineReference = ref => ({bytesBase64Encoded:ref.buffer.toString('base64'),mimeType:ref.mime});
const refName = ref => 'reference.' + MEDIA_EXT[ref.mime];
const dataUrl = ref => `data:${ref.mime};base64,${ref.buffer.toString('base64')}`;
const parseDataUrl = value => {
  const m = /^data:([\w/+.-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(value || ''));
  return m ? Buffer.from(m[2].replace(/\s/g, ''), 'base64') : null;
};

export function createAdapters(http, { pollMs } = {}) {
  const { request, readCapped, download } = http;
  const jsonPost = (url, headers, body, opts) => request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }, opts);

  // ----- OpenAI-compatible -----
  async function collectOpenAIImages(j) {
    const out = [];
    for (const d of Array.isArray(j?.data) ? j.data : []) {
      if (d?.b64_json) out.push(Buffer.from(d.b64_json, 'base64'));
      else if (typeof d?.url === 'string') out.push(await download(d.url, { maxBytes: 40 * 1024 * 1024, what: 'ดาวน์โหลดภาพ' }));
    }
    return out;
  }
  // รูปแบบ OpenRouter/Gateway: chat/completions + modalities
  async function anthropicMedia(p,o,kind) {
    const content = allRefs(o).map(ref=>({
      type:ref.mime.startsWith('video/')?'video':'image',
      source:{type:'base64',media_type:ref.mime,data:ref.buffer.toString('base64')}
    }));
    content.push({type:'text',text:kind==='swap'?buildSwapPrompt(o.note):o.prompt});
    const res=await jsonPost(p.base+'/v1/messages',{'x-api-key':p.key,'anthropic-version':'2023-06-01'},
      {model:p.model,max_tokens:p.maxTokens,messages:[{role:'user',content}]},{what:'Studio',timeoutMs:300000});
    const response=await res.json();
    return (response.content||[]).filter(part=>part.source?.type==='base64').map(part=>Buffer.from(part.source.data,'base64'));
  }
  async function openaiChatImage(p, o) {
    const content = [{ type: 'text', text: o.prompt }, ...allRefs(o).map(r => {
      const type = r.mime.startsWith('video/') ? 'video_url' : 'image_url';
      return {type, [type]:{url:dataUrl(r)}};
    })];
    const body = { model: p.model, modalities: ['image', 'text'], messages: [{ role: 'user', content }] };
    const res = await jsonPost(p.base + '/chat/completions', { authorization: 'Bearer ' + p.key }, body, { what: 'เจนภาพ (chat)', timeoutMs: 300_000 });
    const j = await res.json();
    const msg = j?.choices?.[0]?.message || {}, out = [];
    for (const img of Array.isArray(msg.images) ? msg.images : []) { const b = parseDataUrl(img?.image_url?.url); if (b) out.push(b); }
    if (Array.isArray(msg.content)) for (const part of msg.content) { const b = parseDataUrl(part?.image_url?.url); if (b) out.push(b); }
    return out;
  }
  async function openaiImage(p, o) {
    const headers = { authorization: 'Bearer ' + p.key }, size = normalizeCustomSize(o.params?.size, p.maxPixels) || openaiImageSize(o.aspect, p.model, p.base);
    // พารามิเตอร์ขั้นสูง (Steps/CFG/Seed/Negative/Denoise) ส่งเฉพาะที่ผู้ใช้ตั้งเอง — Provider เดิมที่ไม่ตั้งค่าจะได้คำขอเหมือนเดิมทุกประการ
    const g = o.params || {};
    const qwen = isLocalQwenModel(p.model);
    // Qwen AIO has model-card defaults of 4 steps / CFG 1; do not pass SDXL controls through.
    const extra = qwen
      ? (g.seed !== undefined ? { seed: g.seed } : {})
      : {
        ...(g.negative ? { negative_prompt: g.negative } : {}), ...(g.steps ? { steps: g.steps } : {}),
        ...(g.cfg !== undefined ? { cfg_scale: g.cfg } : {}), ...(g.seed !== undefined ? { seed: g.seed } : {})
      };
    try {
      let res;
      if (o.refs.length) {
        const fd = new FormData();
        fd.set('model', p.model); fd.set('prompt', o.prompt);
        if (o.n > 1) fd.set('n', String(o.n));
        if (size) fd.set('size', size);
        for (const [k, v] of Object.entries(extra)) fd.set(k, String(v));
        if (g.denoise && !qwen) fd.set('strength', String(g.denoise));
        for (const r of o.refs) fd.append(o.refs.length > 1 ? 'image[]' : 'image', new Blob([r.buffer], { type: r.mime }), refName(r));
        if (o.mask) fd.set('mask', new Blob([o.mask.buffer], { type: o.mask.mime }), 'mask.' + MEDIA_EXT[o.mask.mime]);
        res = await request(p.base + '/images/edits', { method: 'POST', headers, body: fd }, { what: 'แก้/เจนภาพจากภาพอ้างอิง', timeoutMs: 300_000 });
      } else {
        const body = { model: p.model, prompt: o.prompt, ...(o.n > 1 ? { n: o.n } : {}), ...(size ? { size } : {}), ...extra };
        res = await jsonPost(p.base + '/images/generations', headers, body, { what: 'เจนภาพ', timeoutMs: 300_000 });
      }
      return await collectOpenAIImages(await res.json());
    } catch (e) {
      if (e.status === 404 || e.status === 405) return openaiChatImage(p, o); // Gateway ที่ไม่มี /images/*
      throw e;
    }
  }
  async function openaiVideo(p, o, progress) {
    const headers = { authorization: 'Bearer ' + p.key, ...(p.bridgeVideoOwner ? { 'X-Bridge-Owner': p.bridgeVideoOwner } : {}) };
    const params = o.params || {};
    const timeoutMs = Math.max(60_000, Math.min(Number(p.timeoutMs) || 1_200_000, 7_200_000));
    const fd = new FormData();
    fd.set('model', p.model); fd.set('prompt', o.prompt);
    const size = normalizeCustomSize(params.size, p.maxPixels) || openaiVideoSize(o.aspect);
    if (size) fd.set('size', size);
    const seconds = Number(params.seconds || o.seconds) || 0;
    if (seconds) fd.set('seconds', String(seconds));
    for (const [key, value] of Object.entries({ steps: params.steps, cfg_scale: params.cfg, seed: params.seed, negative_prompt: params.negative })) {
      if (value !== undefined && value !== null && value !== '') fd.set(key, String(value));
    }
    for (const ref of o.refs) fd.append('input_reference',new Blob([ref.buffer],{type:ref.mime}),refName(ref));
    const createdResponse = await request(p.base + '/videos', { method: 'POST', headers, body: fd }, { what: 'ส่งงานวิดีโอ', timeoutMs });
    const readDirectVideo = async (j, response = null) => {
      if (response) {
        const type = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (type.startsWith('video/') || type === 'application/octet-stream') {
          const buf = await readCapped(response, 300 * 1024 * 1024);
          if (sniffMedia(buf)?.startsWith('video/')) return buf;
          throw new StudioError('Provider ส่งไฟล์ตรงกลับมา แต่ไม่ใช่วิดีโอที่รองรับ', 502);
        }
      }
      const entries = [
        ...(Array.isArray(j?.data) ? j.data : []),
        ...(Array.isArray(j?.videos) ? j.videos : []),
        j?.video, j?.output, j?.result, j?.content
      ].filter(Boolean);
      for (const entry of entries) {
        const b64 = typeof entry === 'object' ? (entry.b64_json || entry.base64 || entry.bytesBase64Encoded || entry.video_base64) : '';
        if (typeof b64 === 'string' && b64.length > 32) {
          const buf = Buffer.from(b64.replace(/^data:[^,]+,/, ''), 'base64');
          if (sniffMedia(buf)?.startsWith('video/')) return buf;
        }
        const uri = typeof entry === 'string' ? entry : (entry.url || entry.uri || entry.video_url || entry.content_url || entry.download_url);
        if (typeof uri === 'string' && /^https:\/\//i.test(uri)) {
          const buf = await download(uri, { maxBytes: 300 * 1024 * 1024, what: 'ดาวน์โหลดวิดีโอผลลัพธ์' });
          if (sniffMedia(buf)?.startsWith('video/')) return buf;
        }
      }
      for (const uri of [j?.url, j?.video_url, j?.content_url, j?.output_url, j?.result_url]) {
        if (typeof uri === 'string' && /^https:\/\//i.test(uri)) {
          const buf = await download(uri, { maxBytes: 300 * 1024 * 1024, what: 'ดาวน์โหลดวิดีโอผลลัพธ์' });
          if (sniffMedia(buf)?.startsWith('video/')) return buf;
        }
      }
      return null;
    };
    const contentType = String(createdResponse.headers.get('content-type') || '').toLowerCase();
    if (contentType.startsWith('video/') || contentType === 'application/octet-stream') {
      const direct = await readDirectVideo(null, createdResponse);
      if (direct) return [direct];
    }
    const created = await createdResponse.json().catch(async () => {
      throw new StudioError('Provider ส่งผลลัพธ์วิดีโอที่อ่านไม่ได้', 502);
    });
    const immediate = await readDirectVideo(created);
    if (immediate) return [immediate];
    const id = created?.id || created?.job_id || created?.task_id;
    if (!id) {
      const message = created?.error?.message || created?.error || created?.message || created?.detail;
      throw new StudioError(`Provider ไม่ส่งวิดีโอหรือรหัสงานกลับมา${message ? ': ' + clip(typeof message === 'string' ? message : JSON.stringify(message), 400) : ''}`, 502);
    }
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const response = await request(`${p.base}/videos/${encodeURIComponent(id)}`, { headers }, { what: 'ตรวจสถานะวิดีโอ', timeoutMs: Math.min(timeoutMs, 60_000) });
      const j = await response.json().catch(() => ({}));
      const direct = await readDirectVideo(j);
      if (direct) return [direct];
      const status = String(j.status || j.state || '').toLowerCase();
      if (['completed', 'complete', 'succeeded', 'success', 'done'].includes(status)) break;
      if (['failed', 'cancelled', 'canceled', 'expired', 'error'].includes(status)) {
        const providerError = j.error?.message || j.error?.code || j.error || j.message || status;
        throw new StudioError('เจนวิดีโอไม่สำเร็จ: ' + clip(typeof providerError === 'string' ? providerError : JSON.stringify(providerError), 400), 502);
      }
      if (Date.now() > deadline) throw new StudioError(`เจนวิดีโอเกินเวลาที่ตั้งไว้ ${Math.round(timeoutMs / 60000)} นาที`, 504);
      const measuredProgress = typeof j.progress === 'number' && Number.isFinite(j.progress) && j.progress >= 0 && j.progress <= 100;
      progress(`กำลังเจนวิดีโอ${measuredProgress ? ` ${Math.round(j.progress)}%` : ''}`);
      await sleep(pollMs ?? 5000);
    }
    const res = await request(`${p.base}/videos/${encodeURIComponent(id)}/content`, { headers }, { what: 'ดาวน์โหลดวิดีโอ', timeoutMs: Math.max(1000, Math.min(timeoutMs, deadline - Date.now())) });
    const direct = await readDirectVideo(null, res);
    if (direct) return [direct];
    const jsonResult = await res.json().catch(() => null);
    const fromJson = await readDirectVideo(jsonResult);
    if (fromJson) return [fromJson];
    throw new StudioError('Provider เสร็จงานแล้ว แต่ไม่ส่งเนื้อหาวิดีโอกลับมา', 502);
  }


  // ----- Google Gemini / Imagen / Veo -----
  const gModel = m => encodeURIComponent(String(m).replace(/^models\//, ''));
  async function geminiImage(p, o) {
    const headers = { 'x-goog-api-key': p.key };
    if (/imagen/i.test(p.model)) {
      const params = { sampleCount: o.n, ...(o.aspect !== 'auto' ? { aspectRatio: o.aspect } : {}) };
      const instance = { prompt:o.prompt };
      if (o.refs.length) {
        instance.referenceImages = allRefs(o).map((ref,i)=>({
          referenceType:ref===o.mask?'REFERENCE_TYPE_MASK':'REFERENCE_TYPE_RAW',
          referenceId:i+1,referenceImage:inlineReference(ref)
        }));
      }
      const res = await jsonPost(`${p.base}/models/${gModel(p.model)}:predict`, headers, { instances: [instance], parameters: params }, { what: 'เจนภาพ (Imagen)', timeoutMs: 300_000 });
      const j = await res.json();
      return (j?.predictions || []).map(x => x?.bytesBase64Encoded).filter(Boolean).map(b => Buffer.from(b, 'base64'));
    }
    const one = async () => {
      const parts = [{ text: o.prompt }, ...allRefs(o).map(r => ({ inlineData: { mimeType: r.mime, data: r.buffer.toString('base64') } }))];
      const generationConfig = { responseModalities: ['TEXT', 'IMAGE'], ...(o.aspect !== 'auto' ? { imageConfig: { aspectRatio: o.aspect } } : {}) };
      const res = await jsonPost(`${p.base}/models/${gModel(p.model)}:generateContent`, headers, { contents: [{ role: 'user', parts }], generationConfig }, { what: 'เจนภาพ (Gemini)', timeoutMs: 300_000 });
      const j = await res.json(), out = [];
      for (const part of j?.candidates?.[0]?.content?.parts || []) {
        const d = part.inlineData || part.inline_data;
        if (d?.data) out.push(Buffer.from(d.data, 'base64'));
      }
      if (!out.length) {
        const reason = j?.promptFeedback?.blockReason || j?.candidates?.[0]?.finishReason || '';
        const text = (j?.candidates?.[0]?.content?.parts || []).map(x => x.text).filter(Boolean).join(' ');
        throw new StudioError(`โมเดลไม่ส่งภาพกลับมา${reason ? ` (${reason})` : ''}${text ? ': ' + clip(text, 240) : ''}`, 502);
      }
      return out;
    };
    return (await Promise.all(Array.from({ length: o.n }, one))).flat();
  }
  async function geminiVideo(p, o, progress) {
    const headers = { 'x-goog-api-key': p.key };
    const instance = { prompt: o.prompt };
    if (o.refs[0]) instance[o.refs[0].mime.startsWith('video/')?'video':'image'] = inlineReference(o.refs[0]);
    const seconds = Number(o.params?.seconds || o.seconds) || 0;
    const parameters = { aspectRatio: geminiVideoAspect(o.aspect), ...(seconds ? { durationSeconds: seconds } : {}) };
    if (o.refs[1]) {
      instance.lastFrame = inlineReference(o.refs[1]);
      if (/veo-3[.]1/i.test(p.model)) parameters.durationSeconds = 8;
    }
    if (o.refs.length>2) instance.referenceImages = o.refs.slice(2).map(ref=>({
      image:inlineReference(ref),referenceType:'asset'
    }));
    const op = await (await jsonPost(`${p.base}/models/${gModel(p.model)}:predictLongRunning`, headers, { instances: [instance], parameters }, { what: 'ส่งงานวิดีโอ (Veo)', timeoutMs: 180_000 })).json();
    if (!op?.name) throw new StudioError('Provider ไม่ส่งชื่อ operation กลับมา', 502);
    const deadline = Date.now() + 20 * 60_000;
    let j = op;
    while (!j.done) {
      if (Date.now() > deadline) throw new StudioError('เจนวิดีโอนานเกิน 20 นาที — ยกเลิกการรอ', 504);
      progress('กำลังเจนวิดีโอ (Veo)');
      await sleep(pollMs ?? 8000);
      j = await (await request(`${p.base}/${op.name}`, { headers }, { what: 'ตรวจสถานะวิดีโอ', timeoutMs: 60_000 })).json();
    }
    if (j.error) throw new StudioError('เจนวิดีโอไม่สำเร็จ: ' + clip(j.error.message || JSON.stringify(j.error), 300), 502);
    const resp = j.response || {};
    const sample = resp.generateVideoResponse?.generatedSamples?.[0] || resp.generatedVideos?.[0] || resp.videos?.[0];
    const uri = sample?.video?.uri || sample?.uri;
    if (!uri) {
      const filtered = resp.generateVideoResponse?.raiMediaFilteredReasons?.join(' ');
      throw new StudioError('ไม่พบวิดีโอในผลลัพธ์' + (filtered ? ': ' + clip(filtered, 240) : ''), 502);
    }
    return [await download(uri, { headers, maxBytes: 300 * 1024 * 1024, what: 'ดาวน์โหลดวิดีโอ' })];
  }

  // ----- Face swap: Replicate (โมเดลสลับหน้าโดยเฉพาะ) -----
  const urlOf = v => (typeof v === 'string' ? v : v?.url || v?.uri || '');
  function firstUrl(j) {
    const cands = [j?.output, j?.image, j?.images, j?.result, j?.data, j?.output?.image, j?.output?.images];
    for (const c of cands) {
      for (const x of Array.isArray(c) ? c : [c]) { const u = urlOf(x); if (/^https:\/\//i.test(u)) return u; }
    }
    return '';
  }
  async function replicateInput(p, ref) {
    if (ref.buffer.length <= 700 * 1024) return dataUrl(ref);
    const fd = new FormData(); fd.set('content', new Blob([ref.buffer], { type: ref.mime }), refName(ref));
    const j = await (await request(p.base + '/files', { method: 'POST', headers: { authorization: 'Bearer ' + p.key }, body: fd }, { what: 'อัปโหลดภาพไป Replicate', timeoutMs: 120_000 })).json();
    const u = j?.urls?.get; if (!u) throw new StudioError('Replicate ไม่ส่งลิงก์ไฟล์กลับมา', 502);
    return u;
  }
  async function replicateSwap(p, o, progress) {
    const headers = { authorization: 'Bearer ' + p.key };
    const prof = swapProfileFor('replicate', p.model);
    const [face, target] = o.refs;
    const model = String(p.model).trim();
    if (!/^[\w.-]+\/[\w.-]+(:[0-9a-f]{16,})?$/i.test(model)) throw new StudioError('ชื่อโมเดล Replicate ต้องเป็นรูปแบบ owner/name (เช่น codeplugtech/face-swap)', 400);
    let [slug, version] = model.split(':');
    if (!version) {
      const info = await (await request(`${p.base}/models/${slug}`, { headers }, { what: 'ดูข้อมูลโมเดล Replicate', timeoutMs: 60_000 })).json();
      version = info?.latest_version?.id;
      if (!version) throw new StudioError('ไม่พบเวอร์ชันล่าสุดของโมเดลนี้บน Replicate', 404);
    }
    const input = { [prof.target]: await replicateInput(p, target), [prof.face]: await replicateInput(p, face), ...(prof.extra || {}) };
    let pred = await (await jsonPost(`${p.base}/predictions`, { ...headers, Prefer: 'wait=30' }, { version, input }, { what: 'ส่งงานสลับหน้า (Replicate)', timeoutMs: 90_000 })).json();
    const deadline = Date.now() + 10 * 60_000;
    while (pred.status === 'starting' || pred.status === 'processing') {
      if (Date.now() > deadline) throw new StudioError('สลับหน้านานเกิน 10 นาที — ยกเลิกการรอ', 504);
      progress('กำลังสลับใบหน้า (Replicate)');
      await sleep(pollMs ?? 2500);
      const url = pred?.urls?.get && new URL(pred.urls.get).hostname === new URL(p.base).hostname ? pred.urls.get : `${p.base}/predictions/${encodeURIComponent(pred.id)}`;
      pred = await (await request(url, { headers }, { what: 'ตรวจสถานะงาน', timeoutMs: 60_000 })).json();
    }
    if (pred.status !== 'succeeded') throw new StudioError('สลับหน้าไม่สำเร็จ: ' + clip(pred.error || pred.status, 300), 502);
    const out = firstUrl({ output: pred.output });
    if (!out) throw new StudioError('Replicate ไม่ส่งภาพผลลัพธ์กลับมา', 502);
    return [await download(out, { maxBytes: 40 * 1024 * 1024, what: 'ดาวน์โหลดภาพผลลัพธ์' })];
  }

  // ----- Face swap: fal.ai (queue API) -----
  async function falSwap(p, o, progress) {
    const headers = { authorization: 'Key ' + p.key };
    const prof = swapProfileFor('fal', p.model);
    const [face, target] = o.refs;
    const model = String(p.model).trim().replace(/^\/+|\/+$/g, '');
    if (!/^[\w.-]+(\/[\w.-]+){1,3}$/.test(model)) throw new StudioError('ชื่อโมเดล fal ต้องเป็นรูปแบบ owner/name (เช่น half-moon-ai/ai-face-swap/faceswapimage)', 400);
    const body = { [prof.target]: dataUrl(target), [prof.face]: dataUrl(face), ...(prof.extra || {}) };
    const host = new URL(p.base).hostname;
    const sameHost = u => { try { const x = new URL(u); return x.protocol === 'https:' && x.hostname === host ? x.href : ''; } catch { return ''; } };
    const job = await (await jsonPost(`${p.base}/${model}`, headers, body, { what: 'ส่งงานสลับหน้า (fal)', timeoutMs: 120_000 })).json();
    if (!job?.request_id) { const direct = firstUrl(job); if (direct) return [await download(direct, { maxBytes: 40 * 1024 * 1024, what: 'ดาวน์โหลดภาพผลลัพธ์' })]; throw new StudioError('fal ไม่ส่ง request_id กลับมา', 502); }
    const statusUrl = sameHost(job.status_url), resultUrl = sameHost(job.response_url);
    if (!statusUrl || !resultUrl) throw new StudioError('fal ส่งลิงก์ติดตามงานที่ไม่ปลอดภัยกลับมา', 502);
    const deadline = Date.now() + 10 * 60_000;
    for (;;) {
      const j = await (await request(statusUrl, { headers }, { what: 'ตรวจสถานะงาน', timeoutMs: 60_000 })).json();
      if (j.status === 'COMPLETED') break;
      if (Date.now() > deadline) throw new StudioError('สลับหน้านานเกิน 10 นาที — ยกเลิกการรอ', 504);
      progress(j.status === 'IN_QUEUE' ? 'รอคิว (fal)' : 'กำลังสลับใบหน้า (fal)');
      await sleep(pollMs ?? 2000);
    }
    const res = await (await request(resultUrl, { headers }, { what: 'ดึงผลลัพธ์', timeoutMs: 60_000 })).json();
    const out = firstUrl(res);
    if (!out) throw new StudioError('fal ไม่ส่งภาพผลลัพธ์กลับมา' + (res?.detail ? ': ' + clip(JSON.stringify(res.detail), 200) : ''), 502);
    return [await download(out, { maxBytes: 40 * 1024 * 1024, what: 'ดาวน์โหลดภาพผลลัพธ์' })];
  }

  // ----- FaceFusion Cloud GPU: ส่งไฟล์ไป Worker ที่รัน FaceFusion headless บน GPU -----
  async function faceFusionSwap(p, o, progress) {
    const [face, target] = o.refs;
    const model = String(p.model || '').trim();
    if (!/^[a-z0-9_]+$/i.test(model)) throw new StudioError('ชื่อ FaceFusion model ไม่ถูกต้อง', 400);
    if (isPodHyperSwap(p)) {
      if (o.consent !== true) throw new StudioError('ต้องยืนยันสิทธิ์ใช้ใบหน้า',400);
      const result = await request(p.base + '/images/face-swap', {
        method:'POST', headers:{Authorization:'Bearer '+p.key,'Content-Type':'application/json'},
        body:JSON.stringify({consent:o.consent, model, source_image:dataUrl(face), target_image:dataUrl(target)})
      }, {what:'HyperSwap',timeoutMs:260000});
      const data = JSON.parse((await readCapped(result, 64*1024*1024)).toString());
      if (!data.ai_modified || !data.data?.[0]?.b64_json) throw new StudioError('ไม่ได้ภาพจาก HyperSwap',502);
      return [Buffer.from(data.data[0].b64_json, 'base64')];
    }
    const extOf = mime => ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/webm': 'webm' })[mime];
    const form = new FormData();
    form.set('source_face', face.file ? await fs.openAsBlob(face.file,{type:face.mime}) : new Blob([face.buffer], { type: face.mime }), `source.${extOf(face.mime)}`);
    form.set('target_media', target.file ? await fs.openAsBlob(target.file,{type:target.mime}) : new Blob([target.buffer], { type: target.mime }), `target.${extOf(target.mime)}`);
    form.set('face_swapper_model', model);
    form.set('face_selector_mode', 'reference');
    form.set('face_selector_order', 'large-small');
    progress('ส่งไฟล์ไป FaceFusion Cloud GPU');
    const res = await request(p.base + '/v1/swap', {
      method: 'POST',
      headers: { 'x-api-key': p.key },
      body: form
    }, { what: 'FaceFusion Cloud GPU', timeoutMs: 20 * 60_000 });
    progress('กำลังรับไฟล์ผลลัพธ์จาก Cloud GPU');
    const maxBytes = target.mime.startsWith('video/') ? 300 * 1024 * 1024 : 40 * 1024 * 1024;
    return [await readCapped(res, maxBytes)];
  }

  // ----- Face swap: โมเดลสร้าง/แก้ภาพทั่วไป (OpenAI gpt-image, Gemini nano-banana ฯลฯ) ส่งภาพ 2 ใบ + คำสั่ง -----
  const generativeSwap = (p, o) => {
    const opts = { prompt: buildSwapPrompt(o.note), n: 1, aspect: 'auto', refs: o.refs };
    return p.type === 'gemini' ? geminiImage(p, opts) : openaiImage(p, opts);
  };

  return {
    async run(kind, p, o, progress = () => {}) {
      if (p.type === 'anthropic' && o.refs.length) return anthropicMedia(p,o,kind);
      if (p.type === 'anthropic') throw new StudioError('Anthropic (Claude) ไม่มี API เจนภาพ/วิดีโอ — เลือก Provider แบบ OpenAI-compatible หรือ Gemini', 400);
      if (kind === 'swap') {
        if (p.type === 'facefusion') return faceFusionSwap(p, o, progress);
        if (p.type === 'replicate') return replicateSwap(p, o, progress);
        if (p.type === 'fal') return falSwap(p, o, progress);
        return generativeSwap(p, o);
      }
      if (isSwapOnlyType(p.type)) throw new StudioError('Provider นี้ใช้ได้เฉพาะโหมด "สลับหน้า"', 400);
      if (kind === 'image') return p.type === 'gemini' ? geminiImage(p, o) : openaiImage(p, o);
      return p.type === 'gemini' ? geminiVideo(p, o, progress) : openaiVideo(p, o, progress);
    }
  };
}

// ---------- Storage ----------
async function sameAsReference(output,ref) {
  if (!Buffer.isBuffer(output)) return false;
  if (!ref.file) return output.equals(ref.buffer);
  if (fs.statSync(ref.file,{throwIfNoEntry:false})?.size!==output.length) return false;
  let offset=0;
  for await (const chunk of fs.createReadStream(ref.file)) {
    if (!chunk.equals(output.subarray(offset,offset+chunk.length))) return false;
    offset+=chunk.length;
  }
  return offset===output.length;
}

export function createStudioStore({ dataDir }) {
  const root = path.join(dataDir, 'studio');
  const users = scopedMap();
  const dirOf = login => path.join(root, crypto.createHash('sha256').update(String(login)).digest('hex').slice(0, 32));
  function load(login) {
    if (users.has(login)) return users.get(login);
    const dir = dirOf(login), file = path.join(dir, 'state.json');
    const state = readJsonState(file, {items:[],uploads:[],mediaCleanup:[]}, value => value &&
      Array.isArray(value.items) && Array.isArray(value.uploads) &&
      value.items.every(row=>row && typeof row==='object' && ['outputs','stagedOutputs'].every(k=>!Object.hasOwn(row,k) || Array.isArray(row[k]) && row[k].every(o=>o && typeof o==='object')) && (!Object.hasOwn(row,'refIds') || Array.isArray(row.refIds))) &&
      value.uploads.every(row=>row && typeof row==='object') &&
      (!Object.hasOwn(value,'mediaCleanup') || Array.isArray(value.mediaCleanup)) &&
      (!value.ownerLogin || value.ownerLogin===String(login)));
    // แชทภาพหลายเธรด: ข้อมูลเก่าที่ไม่มี threadId ถูกรวมเข้าแชทแรก
    if (!Array.isArray(state.threads) || !state.threads.length) state.threads = [{ id: crypto.randomUUID(), name: 'แชทภาพ 1', createdAt: Date.now(), updatedAt: Date.now() }];
    const threadIds = new Set(state.threads.map(t => t.id));
    for (const it of state.items) if (!threadIds.has(it.threadId)) it.threadId = state.threads[0].id;
    for (const it of state.items) if (it.status === 'running' && !it.bridgeJob && !(isWorker && it.workerUntil > Date.now())) { it.status = 'error'; it.error = 'ถูกขัดจังหวะเพราะเซิร์ฟเวอร์รีสตาร์ท — ลองส่งใหม่'; }
    state.ownerLogin = String(login);
    const entry = { dir, file, state, committed:structuredClone(state) };
    // Do not cache errors or retry cleanup against uncommitted metadata.
    if(isWorker || state.mediaCleanup.length)persist(entry);
    users.set(login, entry);
    return entry;
  }
  function persist(entry) {
    let descriptor;
    try {
      fs.mkdirSync(entry.dir, { recursive: true, mode: 0o700 });
      descriptor = fs.openSync(entry.file + '.tmp', 'w', 0o600);
      fs.writeFileSync(descriptor, JSON.stringify(entry.state));
      if (!isWorker) fs.fsyncSync(descriptor); fs.closeSync(descriptor); descriptor = undefined;
      fs.renameSync(entry.file + '.tmp', entry.file);
      entry.committed=structuredClone(entry.state);
      // The rename is the commit point. A directory fsync failure is
      // uncertain durability; leave all media queued rather than unlinking.
      if (!isWorker && process.platform !== 'win32') {
        try {
          descriptor = fs.openSync(entry.dir, 'r'); fs.fsyncSync(descriptor); fs.closeSync(descriptor); descriptor = undefined;
        } catch {
          if (descriptor !== undefined) try { fs.closeSync(descriptor); } catch {}
          return;
        }
      }
    } catch (error) {
      if (descriptor !== undefined) try { fs.closeSync(descriptor); } catch { /* preserve the original storage error */ }
      restoreJsonState(entry.state,entry.committed);
      throw Object.assign(new StudioError('บันทึกสถานะงานไม่สำเร็จ — ตรวจพื้นที่และสิทธิ์จัดเก็บก่อนติดตามงานต่อ', 507), { code: 'STUDIO_PERSISTENCE_FAILED', cause: error });
    }
    cleanupMedia(entry);
  }
  const mediaFile = (entry, id, mime) => path.join(entry.dir, `${id}.${MEDIA_EXT[mime]}`);
  function writeMedia(entry, buffer, mime) {
    const id = crypto.randomUUID();
    fs.mkdirSync(entry.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(mediaFile(entry, id, mime), buffer, { mode: 0o600 });
    return id;
  }
  function removeMedia(entry, id, mime) {
    if (!ID_RE.test(id) || !MEDIA_EXT[mime]) return;
    const pending = entry.state.mediaCleanup ||= [];
    if (!pending.some(row=>row.id===id && row.mime===mime)) pending.push({id,mime});
  }
  function cleanupMedia(entry) {
    const live = new Set([
      ...entry.state.uploads.map(u=>u.id),
      ...entry.state.items.flatMap(i=>[...(i.outputs||[]).map(o=>o.id), ...(i.stagedOutputs||[]).map(o=>o.id), ...(i.refIds||[]), i.maskId])
    ]);
    // Only explicitly retired files are candidates. Never infer that
    // an unindexed file is disposable (e.g. after emergency recovery).
    entry.state.mediaCleanup = (entry.state.mediaCleanup||[]).filter(row=>{
      if (!row || !ID_RE.test(row.id) || !MEDIA_EXT[row.mime] || live.has(row.id)) return true;
      const file=mediaFile(entry,row.id,row.mime);
      try { fs.unlinkSync(file); }
      catch(e) { if(e.code!=='ENOENT')return true; }
      // In Workers this registers the deletion for the database transaction;
      // durable R2 bytes are only unlinked after the metadata commits.
      removedMediaFile(file);
      return false;
    });
  }
  function findMedia(entry, id) {
    const up = entry.state.uploads.find(u => u.id === id);
    if (up) return { id, mime: up.mime, isPublic: up.isPublicUpload === true, isPublicUpload: up.isPublicUpload === true, nsfwRestricted: up.nsfwRestricted === true, permission: up.permission || null, expiresAt: Number(up.expiresAt) || null };
    for (const it of entry.state.items) {
      const o = (it.outputs || []).find(x => x.id === id);
      if (o) return { id, mime: o.mime, isPublic: it.isPublic === true, permission: it.kind || null, nsfwRestricted: it.nsfwRestricted === true, expiresAt: Number(it.expiresAt) || null };
    }
    return null;
  }
  function pruneItems(entry) {
    const { maxItemsPerUser } = STUDIO_LIMITS;
    while (entry.state.items.length > maxItemsPerUser) {
      const idx = entry.state.items.findIndex(i => !usingStudioR2() && !i.isPublic && i.status !== 'running' && i.mangaJob !== true);
      if (idx < 0) break;
      const [gone] = entry.state.items.splice(idx, 1);
      for (const o of [...(gone.outputs || []), ...(gone.stagedOutputs || [])]) removeMedia(entry, o.id, o.mime);
    }
    sweepOrphanFiles(entry);
  }
  function sweepOrphanFiles(entry) {
    // Cleanup happens only after persist; never delete from an uncommitted
    // or incomplete index. Retain explicit candidates across restarts.
    return entry.state.mediaCleanup?.length || 0;
  }
  function recoverableEntries() {
    const entries = [...users.entries()];
    try {
      for (const name of fs.readdirSync(root, { withFileTypes: true })) {
        if (!name.isDirectory() || !/^[a-f0-9]{32}$/.test(name.name)) continue;
        try {
          const state = JSON.parse(fs.readFileSync(path.join(root, name.name, 'state.json'), 'utf8'));
          const login = state.ownerLogin;
          if (typeof login !== 'string' || path.basename(dirOf(login)) !== name.name || users.has(login)) continue;
          if (state.items?.some(item => item.status === 'running' && item.bridgeJob)) entries.push([login, load(login)]);
        } catch { /* incomplete state is never used to create a remote job */ }
      }
    } catch { /* first startup */ }
    return entries;
  }
  return { load, persist, writeMedia, removeMedia, findMedia, mediaFile, pruneItems, sweepOrphanFiles, recoverableEntries };
}

// ---------- Service ----------
export function createStudio({ dataDir, resolveProvider, loadSettings, assertPublic, allowPrivate = false, fetchImpl = fetch, pollMs, imageVaultUrl, imageVaultToken, imageVaultService, bridgeOwnerNamespace = '' }) {
  const store = createStudioStore({ dataDir });
  const keysSeen = scopedSet();
  const http = createHttp({ fetchImpl, assertPublic, allowPrivate, secrets: () => [...keysSeen] });
  const adapters = createAdapters(http, { pollMs });
  const bridgeImages = createBridgeImageClient(http, { pollMs });
  const savingToVault = scopedSet();
  const activeJobs = scopedMap(), submitting = scopedMap(), recovering = scopedSet(), admissions = scopedMap();
  let closed = false;
  const running = scopedMap(); // login -> จำนวนงานที่กำลังรัน
  const publicItem = it => ({ id: it.id, ...(savingToVault.has(it.id) ? {vaultSaving:true} : {}), kind: it.kind, prompt: it.prompt, model: it.model, provider: it.provider, aspect: it.aspect, n: it.n, seconds: it.seconds, size: it.size || '', params: it.params || {}, threadId: it.threadId, maskId: it.maskId || '', preserve: !!it.preserve, refIds: it.refIds, refMimes: it.refMimes || [], note: it.note || '', swapVerification: it.swapVerification || '', status: it.status, statusText: it.statusText || '', stage: it.jobStage || '', progress: it.jobProgress ?? null, elapsedSeconds: it.jobElapsedSeconds ?? null, canCancel: it.status === 'running' && it.bridgeJob?.protocol === BRIDGE_IMAGE_PROTOCOL, cancelRequested: it.bridgeJob?.cancelRequested === true, errorCode: it.errorCode || '', error: it.error || '', outputs: it.outputs || [], createdAt: it.createdAt, finishedAt: it.finishedAt || null, expiresAt: null });

  function list(login) {
    const entry = store.load(login);
    if (!isWorker) resumePending(login, entry);
    return entry.state.items.filter(item => item.mangaJob !== true && !item.isPublic).map(publicItem);
  }

  // ---- แชทภาพหลายเธรด: แต่ละแชทมีฟีดผลงานและ "ภาพล่าสุดที่ต่อกัน" ของตัวเอง ไม่ปนกัน ----
  const publicThread = (entry, t, count) => ({ id: t.id, name: t.name, createdAt: t.createdAt, updatedAt: t.updatedAt, count: count ?? entry.state.items.filter(i => i.threadId === t.id && i.mangaJob !== true).length });
  function threads(login) {
    const entry = store.load(login);
    const counts = new Map();
    for (const item of entry.state.items) {
      if (!item.mangaJob) counts.set(item.threadId, (counts.get(item.threadId) || 0) + 1);
    }
    return entry.state.threads.map(t => publicThread(entry, t, counts.get(t.id) || 0));
  }
  function findThread(entry, id) {
    const t = entry.state.threads.find(x => x.id === String(id || ''));
    if (!t) throw new StudioError('ไม่พบแชทภาพนี้', 404);
    return t;
  }
  const threadName = (name, fallback) => clip(String(name ?? '').replace(/\s+/g, ' ').trim(), STUDIO_LIMITS.maxThreadNameChars) || fallback;
  function createThread(login, name) {
    const entry = store.load(login);
    if (entry.state.threads.length >= STUDIO_LIMITS.maxThreadsPerUser) throw new StudioError(`สร้างแชทภาพได้สูงสุด ${STUDIO_LIMITS.maxThreadsPerUser} แชท — ลบแชทเก่าก่อน`, 400);
    const now = Date.now(), thread = { id: crypto.randomUUID(), name: threadName(name, `แชทภาพ ${entry.state.threads.length + 1}`), createdAt: now, updatedAt: now };
    entry.state.threads.push(thread); store.persist(entry);
    return publicThread(entry, thread);
  }
  function renameThread(login, id, name) {
    const entry = store.load(login), t = findThread(entry, id);
    t.name = threadName(name, t.name); store.persist(entry);
    return publicThread(entry, t);
  }
  function removeThread(login, id) {
    const entry = store.load(login), t = findThread(entry, id);
    if (entry.state.threads.length <= 1) throw new StudioError('ต้องมีแชทภาพอย่างน้อย 1 แชท', 400);
    if (entry.state.items.some(i => i.threadId === t.id && i.status === 'running')) throw new StudioError('แชทนี้มีงานกำลังรันอยู่ — รอให้เสร็จก่อนลบ', 409);
    if (entry.state.items.some(i => i.threadId === t.id && i.mangaJob === true)) throw new StudioError('แชทนี้มีงาน Manga Studio ที่กำลังจัดเก็บผลลัพธ์ — รอให้เสร็จก่อนลบ', 409);
    const gone = entry.state.items.filter(i => i.threadId === t.id && i.mangaJob !== true);
    if (gone.some(row=>usedByRunningJob(entry,row))) throw new StudioError('มีงานที่ยังใช้ภาพในแชทนี้อยู่',409);
    entry.state.items = entry.state.items.filter(i => i.threadId !== t.id);
    for (const it of gone) for (const o of [...(it.outputs || []), ...(it.stagedOutputs || [])]) store.removeMedia(entry, o.id, o.mime);
    entry.state.threads = entry.state.threads.filter(x => x !== t);
    store.sweepOrphanFiles(entry); store.persist(entry);
  }

  function ownerOnly(login, access = {}) {
    if (!login || String(login).startsWith('public:') || access.public)
      throw new StudioError('Studio สำหรับเจ้าของเท่านั้น', 403);
  }
  function upload(login, body = {}, access = {}) {
    ownerOnly(login, access);
    const {bytes, record} = parseUpload(body);
    if (isWorker && access.httpUpload) return workerStudioUpload(login, record, MEDIA_EXT[record.mime], bytes);
    const entry = store.load(login);
    const previous = existingUpload(entry.state, record);
    if (previous) {
      if (fs.statSync(store.mediaFile(entry, previous.id, previous.mime), {throwIfNoEntry:false})?.size !== record.size)
        throw new UploadError('ไม่พบไฟล์อัปโหลดเดิมครบถ้วน กรุณาเลือกไฟล์ใหม่', 409, 'UPLOAD_MISSING');
      return uploadResult(previous);
    }
    const id = store.writeMedia(entry, bytes, record.mime);
    const row = { ...record, id, createdAt: Date.now() };
    entry.state.uploads.push(row);
    try { store.persist(entry); }
    catch (error) {
      entry.state.uploads = entry.state.uploads.filter(u=>u.id!==id);
      store.removeMedia(entry,id,record.mime);
      throw error;
    }
    return uploadResult(row);
  }

  async function loadRefs(entry, ids, allowedMimes = MEDIA_MIMES, { allowExpired = false, metadataOnly = false, streamVideo = false } = {}) {
    const refs = [];
    for (const id of ids) {
      if (!ID_RE.test(id)) throw new StudioError('รหัสภาพอ้างอิงไม่ถูกต้อง', 400);
      const m = store.findMedia(entry, id);
      if (!m || m.isPublic || !allowedMimes.has(m.mime)) throw new StudioError('ไม่พบภาพอ้างอิงหรือวิดีโอ หรือชนิดไฟล์ไม่ถูกต้อง กรุณาอัปโหลดใหม่', 404);
      const file=store.mediaFile(entry,id,m.mime);
      if (metadataOnly) { refs.push({id, mime:m.mime, file}); continue; }
      // Multipart FaceFusion can stream a large video. Other transports need actual bytes.
      if (streamVideo && !isWorker && m.mime.startsWith('video/') && typeof fs.openAsBlob==='function')
        refs.push({ id, mime:m.mime, file });
      else {
        const buffer = await readMediaBytes(file);
        if (!buffer) throw new StudioError('ไม่พบไฟล์ภาพอ้างอิงในคลัง',404);
        refs.push({ id, mime:m.mime, buffer });
      }
    }
    return refs;
  }

  function requestFingerprint(body) {
    const sorted = value => Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object'
      ? Object.fromEntries(Object.keys(value).filter(key => key !== 'requestId').sort().map(key => [key, sorted(value[key])])) : value;
    return crypto.createHash('sha256').update(JSON.stringify(sorted(body || {}))).digest('hex');
  }
  function admitGeneration(login, body, access) {
    const waiting = admissions.get(login) || 0;
    if (store.load(login).state.items.filter(item => item.status === 'running').length + waiting >= STUDIO_LIMITS.maxRunningPerUser) return Promise.reject(new StudioError(`มีงานกำลังรันครบ ${STUDIO_LIMITS.maxRunningPerUser} งาน — รอให้เสร็จก่อน`, 429));
    admissions.set(login, waiting + 1);
    return generateOnce(login, body, access).finally(() => admissions.set(login, Math.max(0, (admissions.get(login) || 1) - 1)));
  }
  async function generate(login, body, access = {}) {
    ownerOnly(login,access);
    const key = String(body?.requestId || '');
    if (!key) return admitGeneration(login, body, access);
    if (!/^[A-Za-z0-9.:_-]{8,128}$/.test(key)) throw new StudioError('รหัสคำขอไม่ถูกต้อง', 400);
    const fingerprint = requestFingerprint(body), entry = store.load(login);
    const existing = entry.state.items.find(item => item.clientRequestId === key);
    if (existing) {
      if (existing.clientFingerprint !== fingerprint) throw new StudioError('รหัสคำขอนี้ถูกใช้กับข้อมูลอื่นแล้ว', 409);
      if (isWorker) await resumePending(login, entry); else resumePending(login, entry);
      return publicItem(existing);
    }
    const slot = String(login) + '\0' + key, inflight = submitting.get(slot);
    if (inflight) {
      if (inflight.fingerprint !== fingerprint) throw new StudioError('รหัสคำขอนี้ถูกใช้กับข้อมูลอื่นแล้ว', 409);
      return inflight.promise;
    }
    const promise = admitGeneration(login, body, access);
    submitting.set(slot, { fingerprint, promise });
    try { return await promise; } finally { submitting.delete(slot); }
  }
  async function generateOnce(login, body, access = {}) {
    const b = body || {};
    ownerOnly(login, access);
    const kind = b.kind === 'video' ? 'video' : b.kind === 'swap' ? 'swap' : 'image';
    const prompt = String(b.prompt ?? '').trim();
    if (kind !== 'swap' && !prompt) throw new StudioError('พิมพ์สิ่งที่ต้องการให้เจนก่อน', 400);
    if (kind === 'swap' && b.consent !== true) throw new StudioError('ต้องยืนยันก่อนว่าได้รับอนุญาตให้ใช้ใบหน้านี้ และจะไม่ใช้เพื่อหลอกลวง ปลอมตัว หรือทำให้ผู้อื่นเสียหาย', 400);
    if (prompt.length > STUDIO_LIMITS.maxPromptChars) throw new StudioError(`พรอมต์ยาวเกิน ${STUDIO_LIMITS.maxPromptChars} ตัวอักษร`, 400);
    const model = String(b.model ?? '').trim().slice(0, 160);
    if (!model) throw new StudioError(kind === 'swap' ? 'เลือกโมเดลสลับหน้าก่อน' : 'เลือกโมเดลเจนภาพ/วิดีโอก่อน', 400);
    const settings = await loadSettings(login);
    const providerInput = b.provider || {};
    const p = resolveProvider({ ...providerInput, model }, settings.providers || []);
    await assertPublic(p.base, allowPrivate);
    if (p.type === 'anthropic' && !(b.refIds?.length || b.faceId)) throw new StudioError('Anthropic (Claude) ไม่มี API เจนภาพ/วิดีโอ — เลือก Provider แบบ OpenAI-compatible หรือ Gemini', 400);
    if (kind !== 'swap' && isSwapOnlyType(p.type)) throw new StudioError('Provider นี้ใช้ได้เฉพาะโหมดสลับหน้าใน Studio', 400);
    if (p.key) keysSeen.add(p.key); // รองรับ OpenAI-compatible endpoint แบบ local ที่ไม่บังคับ Auth
    if (store.load(login).state.items.filter(item => item.status === 'running').length >= STUDIO_LIMITS.maxRunningPerUser) throw new StudioError(`มีงานกำลังรันครบ ${STUDIO_LIMITS.maxRunningPerUser} งาน — รอให้เสร็จก่อน`, 429);

    const entry = store.load(login);
    const thread = b.threadId ? findThread(entry, b.threadId) : entry.state.threads[0];
    let refIds;
    if (kind === 'swap') {
      const faceId = String(b.faceId || ''), targetId = String(b.targetId || '');
      if (!faceId || !targetId) throw new StudioError('เลือกทั้ง "ใบหน้าต้นทาง" และ "ภาพเป้าหมาย" ก่อน', 400);
      if (faceId === targetId) throw new StudioError('ใบหน้าต้นทางกับภาพเป้าหมายต้องเป็นคนละภาพ', 400);
      refIds = [faceId, targetId];
    } else {
      if (b.refIds!=null && !Array.isArray(b.refIds)) throw new StudioError('รายการไฟล์ไม่ถูกต้อง',400);
      refIds = (b.refIds || []).map(String);
      if (refIds.length>STUDIO_LIMITS.maxRefs) throw new StudioError('จำนวนไฟล์อ้างอิงเกินกำหนด',400);
    }
    if ((kind!=='image' && b.maskId) || (kind==='swap' && b.refIds?.length))
      throw new StudioError('มีไฟล์แนบอยู่นอกช่องของงานนี้ โปรดตรวจสอบก่อนส่ง',400);
    // Only a private, saved RunPod endpoint may receive a browser upload.
    // The client never chooses digests or supplies credentials for the grant.
    const direct = isWorker && kind === 'image' && b.requestId && access.monitor?.direct &&
      refIds.length <= 1 && p.key && !providerInput.apiKey && p.type === 'openai' &&
      /^https:\/\/[a-z0-9-]+\.proxy\.runpod\.net\/v1$/.test(p.base) &&
      settings.providers?.some(row => row.id && row.id === providerInput.id && row.baseUrl?.replace(/\/+$/, '') === p.base);
    const refs = await loadRefs(entry, refIds, MEDIA_MIMES, {
      metadataOnly:!!direct, streamVideo:kind==='swap' && p.type==='facefusion' && !isPodHyperSwap(p)
    });
    const n = kind === 'image' ? Math.max(1, Math.min(Number(b.n) | 0 || 1, STUDIO_LIMITS.maxImagesPerRequest)) : 1;
    const aspect = normalizeAspect(b.aspect);
    const params = kind !== 'swap' ? normalizeGenParams(b, { maxPixels: p.maxPixels, stepsMax: p.stepsMax, cfgMax: p.cfgMax, secondsMax: Math.min(Number(b.maxSeconds) || p.secondsMax || 180, p.secondsMax || 600) }) : {};
    if (kind==='video' && p.type==='gemini' && /veo-3[.]1/i.test(model) && refs.length===2) params.seconds=8;
    const seconds = kind === 'video' ? normalizeSeconds(params.seconds ?? b.seconds, Math.min(Number(b.maxSeconds) || p.secondsMax || 180, p.secondsMax || 600)) : 0;
    if (kind !== 'video') delete params.seconds;
    if (kind !== 'image' || !refs.length) delete params.denoise; // Strength ใช้เฉพาะ Image-to-Image
    if (kind === 'image' && isLocalQwenModel(model)) {
      // The RunPod Bridge uses the Qwen AIO profile's own sampler/steps/CFG, not generic SDXL controls.
      for (const key of ['steps', 'cfg', 'negative', 'denoise']) delete params[key];
    }
    let mask = null;
    if (kind === 'image' && b.maskId) {
      if (!refs.length) throw new StudioError('Inpainting ต้องแนบภาพต้นฉบับอย่างน้อย 1 ภาพพร้อมมาสก์', 400);
      mask = (await loadRefs(entry, [String(b.maskId)], MEDIA_MIMES, {metadataOnly:!!direct}))[0];
      if (b.fictionalAdultOnly !== true) {
        throw new StudioError('Inpainting รองรับเฉพาะตัวละครสมมติที่เป็นผู้ใหญ่ และต้องยืนยันก่อนส่งงาน', 400);
      }
    }
    const manifest = direct ? await mediaReceipts([...refs, ...(mask ? [mask] : [])].map(ref=>ref.file)) : null;
    const size = kind === 'image' ? (params.size || (p.type !== 'gemini' ? openaiImageSize(aspect, model, p.base) : '')) : kind === 'video' ? (params.size || openaiVideoSize(aspect)) : '';
    if (size) params.size = size;
    const preserve = kind === 'image' && refs.length > 0 && b.preserve === true; // คงใบหน้า/สิ่งเดิมอัตโนมัติ (เฉพาะ image-to-image)
    const providerName = clip(providerInput.name || b.provider?.name || p.base.replace(/^https?:\/\//, ''), 60);
    const note = kind === 'swap' ? clip(prompt, 500) : '';
    const item = { id: crypto.randomUUID(), kind, prompt: kind === 'swap' ? (note || 'สลับใบหน้า') : prompt, note, model, provider: providerName, aspect, n, seconds, size, params, preserve, threadId: thread.id, maskId: mask ? mask.id : '', refIds, refMimes: refs.map(r => r.mime), status: 'running', statusText: 'กำลังส่งงาน', outputs: [], createdAt: Date.now() };
    if (!access.mangaJob && b.vaultSave?.enabled === true) {
      const album = b.vaultSave.album || '';
      if (album && (typeof album !== 'string' || !ID_RE.test(album))) throw new StudioError('รหัสอัลบั้มไม่ถูกต้อง',400);
      item.vaultSave = {album};
    }
    if (b.requestId) { item.clientRequestId = String(b.requestId); item.clientFingerprint = requestFingerprint(b); }
    if (kind === 'image' && bridgeImageCandidate(p)) {
      item.bridgeJob = { key: item.id, owner: bridgeOwner(login, bridgeOwnerNamespace), base: p.base,
        provider: { id: providerInput.id || '', name: providerInput.name || '', type: p.type, baseUrl: p.base, envKey: providerInput.envKey || '' },
        settingsLogin: login,
        memoryMode: p.memoryMode || 'auto', performanceMode: p.performanceMode, reserveGiB: p.reserveGiB, allowVaeTiling: p.allowVaeTiling === true };
    }
    if (!access.ephemeral && kind !== 'swap' && /^แชทภาพ \d+$/.test(thread.name) && !entry.state.items.some(i => i.threadId === thread.id && i.mangaJob !== true)) thread.name = threadName(prompt, thread.name); // ตั้งชื่อแชทจากข้อความแรก
    if (access.ephemeral === true) item.mangaJob = true;
    const independent = isWorker && usingStudioR2() && !item.mangaJob;
    // A synchronous adapter has no remote job ID. Other requests must not
    // treat it as an interrupted process while the provider is still working.
    if (independent && !item.bridgeJob) item.workerUntil = Date.now()+60*60_000;
    entry.state.items.push(item); thread.updatedAt = Date.now();
    store.pruneItems(entry);
    try {
      store.persist(entry);
      if (isWorker) {
        if (item.bridgeJob) await markWorkerPollAttempt(entry, item);
        else await checkpointMedia();
      }
    }
    catch (error) {
      entry.state.items = entry.state.items.filter(row => row !== item);
      // No remote submission exists before this checkpoint. Remove the unsent
      // intent before returning an error so a later poll cannot submit it after
      // the API has reported an error.
      try { store.persist(entry); if (isWorker) await checkpointMedia(); } catch { /* retain the initial persistence error */ }
      throw error;
    }
    if (independent && !await isolateStudioTask(login,entry,store,{item})) return publicItem(item);
    const execution = executeItem(login, entry, item, p, { consent:b.consent === true, prompt: preserve ? buildPreservePrompt(prompt, { masked: !!mask }) : prompt, note, n, aspect, seconds, refs, params, mask }, { ...access, manifest, deferredInputs:!!direct });
    if (isWorker) { await execution; await checkpointMedia(); }
    return publicItem(item);
  }

  function executeItem(login, entry, item, p, options, access = {}) {
    if (closed || activeJobs.has(item.id)) return;
    const controller = new AbortController();
    activeJobs.set(item.id, { controller });
    running.set(login, (running.get(login) || 0) + 1);
    const { kind, model, prompt } = item, { refs } = options;
    return (async () => {
      const generatedOutputs = [];
      let paused = false;
      try {
        const progress = (text, details = null) => {
          item.statusText = text;
          if (details) {
            item.jobStage = details.stage; item.jobProgress = details.progress;
            item.jobElapsedSeconds = details.elapsedSeconds; item.jobMetrics = details.metrics;
          }
        };
        item.statusText = kind === 'video' ? 'กำลังเจนวิดีโอ' : kind === 'swap' ? 'กำลังสลับใบหน้า' : 'กำลังเจนภาพ';
        if (kind === 'video' && bridgeImageCandidate(p)) {
          try {
            if (await bridgeImages.capabilities(p)) p.bridgeVideoOwner = bridgeOwner(login, bridgeOwnerNamespace);
          } catch (error) {
            // No video has been submitted yet. Existing video adapters do not use
            // the durable image journal, so discovery cannot pretend to be pending.
            error.code = 'BRIDGE_VIDEO_DISCOVERY_FAILED'; throw error;
          }
        }
        let buffers = null;
        if (item.bridgeJob) {
          // Read the originals only if this invocation actually needs to
          // submit via the server, including fallback to a legacy adapter.
          const hydrate = access.deferredInputs ? async () => {
            options.refs = await loadRefs(entry, item.refIds || [], MEDIA_MIMES, {allowExpired:true});
            options.mask = item.maskId ? (await loadRefs(entry, [item.maskId], MEDIA_MIMES, {allowExpired:true}))[0] : null;
          } : null;
          buffers = await bridgeImages.run(p, options, {
            state: item.bridgeJob, pollOnce: isWorker && !item.mangaJob,
            monitor: access.monitor, manifest:access.manifest, hydrate,
            persist: async () => {
              store.persist(entry);
              if (isWorker) {
                try { await checkpointMedia(); }
                catch (error) { throw Object.assign(error, { code: 'STUDIO_PERSISTENCE_FAILED' }); }
              }
            },
            signal: controller.signal
          }, progress);
          if (buffers === null) { await hydrate?.(); delete item.bridgeJob; store.persist(entry); }
        }
        if (buffers === null) buffers = await adapters.run(kind, p, options, progress);
        if (!buffers.length) throw new StudioError('Provider ไม่ส่งผลลัพธ์กลับมา — ตรวจชื่อโมเดล/สิทธิ์ของคีย์', 502);
        if (kind === 'swap') {
          item.swapVerification='unverified';
          for (const buffer of buffers) for (const ref of refs) {
            if (await sameAsReference(buffer,ref)) item.swapVerification='unchanged-input';
          }
        }
        const prepared = [];
        for (const buf of buffers) {
          const mime = sniffMedia(buf);
          const wantsVideo = kind === 'video' || (kind === 'swap' && refs[1]?.mime?.startsWith('video/'));
          if (!(wantsVideo ? mime?.startsWith('video/') : mime?.startsWith('image/'))) throw new StudioError('ผลลัพธ์จาก Provider ไม่ใช่ไฟล์' + (wantsVideo ? 'วิดีโอ' : 'ภาพ') + 'ที่รองรับ', 502);
          prepared.push({ buf, mime });
        }
        // Reuse durable staged files after a crash between writing and publishing media.
        for (const output of item.stagedOutputs || []) await materializeMedia(store.mediaFile(entry,output.id,output.mime));
        if (item.stagedOutputs?.length === prepared.length && item.stagedOutputs.every(output => fs.existsSync(store.mediaFile(entry, output.id, output.mime)))) generatedOutputs.push(...item.stagedOutputs);
        else for (const { buf, mime } of prepared) generatedOutputs.push({ id: store.writeMedia(entry, buf, mime), mime });
        item.stagedOutputs = generatedOutputs;
        item.finishedAt ||= Date.now();
        store.persist(entry);
        item.outputs = generatedOutputs; delete item.stagedOutputs;
        item.status = 'done'; item.statusText = ''; item.error = ''; item.jobStage = 'completed';
      } catch (error) {
        if (error.code === 'BRIDGE_JOB_PENDING') { paused = true; return; }
        if (error.code === 'BRIDGE_POLL_PAUSED' || error.code === 'BRIDGE_DISCOVERY_PENDING' || (item.bridgeJob && error.code === 'STUDIO_PERSISTENCE_FAILED')) { paused = true; item.statusText = error.code === 'STUDIO_PERSISTENCE_FAILED' ? error.message : 'รอติดต่อ GPU Bridge — ยังไม่ส่งคำขอซ้ำ'; if (item.bridgeJob && error.code !== 'BRIDGE_POLL_PAUSED') item.bridgeJob.nextResumeAt = Date.now() + 30_000; return; }
        for (const output of [...generatedOutputs, ...(item.outputs || []), ...(item.stagedOutputs || [])]) store.removeMedia(entry, output.id, output.mime);
        item.outputs = []; delete item.stagedOutputs;
        item.status = error.code === 'BRIDGE_CANCELLED' ? 'cancelled' : 'error';
        item.error = http.scrub(clip(error?.message || String(error), 700)); item.errorCode = clip(error.code || '', 80);
        item.jobStage = item.status === 'cancelled' ? 'cancelled' : 'failed'; item.jobProgress = null;
      } finally {
        activeJobs.delete(item.id);
        running.set(login, Math.max(0, (running.get(login) || 1) - 1));
        if (!paused) delete item.workerUntil;
        if (!paused) {
          item.finishedAt ||= Date.now();
        }
        try { store.persist(entry); } catch (error) { console.error('studio persist:', error.message); }
        // Archive failures must never turn a successful generation into a failed job.
        if (!paused && item.status === 'done' && item.vaultSave && !item.mangaJob) {
          savingToVault.add(item.id);
          for (const output of item.outputs) {
            try { await vault.archive(login,output.id,item.vaultSave.album); }
            catch (e) { output.vaultError = e instanceof StudioError ? e.message : 'บันทึกอัตโนมัติไม่สำเร็จ'; }
          }
          savingToVault.delete(item.id);
          try { store.persist(entry); } catch { /* the generated output was already persisted */ }
        }
        if (!paused && typeof access.onSettled === 'function') {
          try { await access.onSettled({ item: publicItem(item) }); }
          catch (error) { console.error('studio completion hook:', clip(error?.message || String(error), 240)); }
        }
      }
    })();
  }

  async function markWorkerPollAttempt(entry, item) {
    if (!isWorker) return;
    const previous = entry.state.items.reduce((last, row) => Math.max(last, Number(row.bridgeJob?.lastPollAttemptAt) || 0), 0);
    item.bridgeJob.lastPollAttemptAt = Math.max(Date.now(), previous + 1);
    store.persist(entry);
    await checkpointMedia();
  }
  function resumePending(login, entry = store.load(login), { itemId } = {}) {
    if (closed || String(login).startsWith('public:')) return;
    const pending=[];
    const candidates = isWorker ? [...entry.state.items].sort((a, b) => (Number(a.bridgeJob?.lastPollAttemptAt) || 0) - (Number(b.bridgeJob?.lastPollAttemptAt) || 0)) : entry.state.items;
    for (const item of candidates) {
      if (item.isPublic || (itemId && item.id !== itemId) || item.status !== 'running' || !item.bridgeJob || (!item.bridgeJob.cancelRequested && Number(item.bridgeJob.nextResumeAt) > Date.now()) || activeJobs.has(item.id) || recovering.has(item.id)) continue;
      recovering.add(item.id);
      const task = (async () => {
        try {
          // Persist before provider lookup/network I/O so even an unavailable
          // first job cannot monopolize every subsequent Worker poll.
          await markWorkerPollAttempt(entry, item);
          const job = item.bridgeJob;
          const settings = await loadSettings(job.settingsLogin || login);
          const saved = (settings.providers || []).find(provider => provider.id === job.provider?.id);
          const input = saved || job.provider;
          if (!input) throw new StudioError('ไม่พบ Provider เดิมสำหรับกู้คืนงาน', 503);
          const p = resolveProvider({ ...input, model: item.model }, settings.providers || []);
          if (p.base !== job.base || !p.key) throw new StudioError('ตั้งค่า Endpoint และ Key ของ GPU เดิมก่อนติดตามงานต่อ', 503);
          await assertPublic(p.base, allowPrivate);
          keysSeen.add(p.key); p.memoryMode = job.memoryMode || 'auto'; p.performanceMode = job.performanceMode; p.reserveGiB = job.reserveGiB; p.allowVaeTiling = job.allowVaeTiling === true;
          // Once the Bridge has acknowledged a job it owns the inputs. Poll,
          // cancel and collect by ID even when an old input is unavailable.
          const deferredInputs = job.protocol === BRIDGE_IMAGE_PROTOCOL && !!(job.id || job.submissionStartedAt);
          const refs = deferredInputs ? [] : await loadRefs(entry, item.refIds || [], MEDIA_MIMES, { allowExpired: true });
          const mask = !deferredInputs && item.maskId ? (await loadRefs(entry, [item.maskId], MEDIA_MIMES, { allowExpired: true }))[0] : null;
          const options = { prompt: item.preserve ? buildPreservePrompt(item.prompt, { masked: !!item.maskId }) : item.prompt, note: item.note, n: item.n, aspect: item.aspect, seconds: item.seconds, refs, params: item.params || {}, mask };
          if (isWorker && !item.mangaJob && !await isolateStudioTask(login,entry,store,{item})) return;
          const execution=executeItem(login, entry, item, p, options, { deferredInputs });
          if (isWorker) { await execution; if (!item.mangaJob) await checkpointMedia(); }
        } catch (error) {
          item.statusText = 'รอเชื่อมต่อเพื่อกู้คืนงานเดิม: ' + http.scrub(clip(error?.message || 'การตั้งค่าไม่พร้อม', 240));
          try { store.persist(entry); } catch { /* retry on next poll */ }
        } finally { recovering.delete(item.id); }
      })();
      if(isWorker){pending.push(task);break;}
    }
    if(isWorker)return Promise.all(pending);
  }
  function recoverAll() { if (!closed) for (const [login, entry] of store.recoverableEntries()) resumePending(login, entry); }
  const recoveryTimer = isWorker ? null : setInterval(recoverAll, 30_000); recoveryTimer?.unref();
  const startupTimer = isWorker ? null : setTimeout(recoverAll, 0); startupTimer?.unref();
  async function cancel(login, id) {
    const entry = store.load(login), item = entry.state.items.find(row => row.id === id);
    if (!item || item.mangaJob) throw new StudioError('ไม่พบงานภาพนี้', 404);
    if (item.status !== 'running') return publicItem(item);
    if (!item.bridgeJob || item.bridgeJob.protocol !== BRIDGE_IMAGE_PROTOCOL) throw new StudioError('Provider นี้ไม่รองรับการยกเลิกงานภาพแบบปลอดภัย', 409);
    item.bridgeJob.cancelRequested = true; item.statusText = 'ส่งคำขอยกเลิกงานเดิมแล้ว — กำลังรอ GPU ยืนยัน';
    delete item.bridgeJob.nextResumeAt;
    store.persist(entry); if(isWorker) { await checkpointMedia(); await resumePending(login, entry, { itemId: id }); } else resumePending(login, entry, { itemId: id });
    return publicItem(item);
  }
  function close() {
    closed = true; clearInterval(recoveryTimer); clearTimeout(startupTimer);
    for (const job of activeJobs.values()) job.controller.abort();
  }

  function usedByRunningJob(entry, row) {
    return (row.outputs || []).some(output=>entry.state.items.some(job=>job.status==='running' &&
      (job.refIds?.includes(output.id) || job.maskId===output.id)));
  }
  function remove(login, id) {
    const entry = store.load(login);
    const idx = entry.state.items.findIndex(i => i.id === id);
    if (idx < 0) throw new StudioError('ไม่พบรายการ', 404);
    if (entry.state.items[idx].mangaJob === true) throw new StudioError('งานนี้เป็นของ Manga Studio และจัดการจากหน้านั้นเท่านั้น', 403);
    if (entry.state.items[idx].status === 'running') throw new StudioError('งานกำลังรันอยู่ — รอให้เสร็จก่อนลบ', 409);
    if (usedByRunningJob(entry,entry.state.items[idx])) throw new StudioError('งานที่กำลังรันยังใช้ภาพนี้อยู่ รอให้เสร็จก่อนลบ',409);
    const [gone] = entry.state.items.splice(idx, 1);
    for (const o of [...(gone.outputs || []), ...(gone.stagedOutputs || [])]) store.removeMedia(entry, o.id, o.mime);
    store.sweepOrphanFiles(entry);
    store.persist(entry);
  }

  // Manga Studio ใช้ job ชั่วคราวผ่าน adapter เดิม แต่ไม่ทิ้งรายการไว้ใน Studio ปกติ
  // เรียกได้เฉพาะจาก service ภายในหลัง onSettled และไม่เปลี่ยน contract ของ route ปกติ
  function finalizeMangaJob(login, id) {
    const entry = store.load(login);
    const idx = entry.state.items.findIndex(item => item.id === id && item.mangaJob === true);
    if (idx < 0) return false;
    const item = entry.state.items[idx];
    if (item.status === 'running') throw new StudioError('งาน Manga ยังทำงานอยู่', 409);
    entry.state.items.splice(idx, 1);
    for (const output of [...(item.outputs || []), ...(item.stagedOutputs || [])]) store.removeMedia(entry, output.id, output.mime);
    const refs = new Set(item.refIds || []);
    entry.state.uploads = entry.state.uploads.filter(upload => {
      const stillUsed = entry.state.items.some(other => (other.refIds || []).includes(upload.id) || other.maskId === upload.id);
      if (refs.has(upload.id) && !stillUsed) { store.removeMedia(entry, upload.id, upload.mime); return false; }
      return true;
    });
    store.sweepOrphanFiles(entry);
    store.persist(entry);
    return true;
  }


  function discardMangaUploads(login, ids = []) {
    const entry = store.load(login), requested = new Set((Array.isArray(ids) ? ids : []).map(String));
    let removed = 0;
    entry.state.uploads = entry.state.uploads.filter(upload => {
      if (!requested.has(upload.id)) return true;
      const stillUsed = entry.state.items.some(item => (item.refIds || []).includes(upload.id) || item.maskId === upload.id);
      if (stillUsed) return true;
      store.removeMedia(entry, upload.id, upload.mime); removed++; return false;
    });
    if (removed) { store.sweepOrphanFiles(entry); store.persist(entry); }
    return removed;
  }

  // ลบผลงานทั้งหมดที่ไม่ได้กำลังรัน (งานที่รันอยู่ต้องรอให้เสร็จก่อน)
  function removeAll(login) {
    const entry = store.load(login);
    const gone = entry.state.items.filter(i => i.status !== 'running' && i.mangaJob !== true && !usedByRunningJob(entry,i));
    if (!gone.length) return { removed: 0, skippedRunning: entry.state.items.length, removedIds: [] };
    const goneIds = new Set(gone.map(i => i.id));
    entry.state.items = entry.state.items.filter(i => !goneIds.has(i.id));
    for (const it of gone) for (const o of [...(it.outputs || []), ...(it.stagedOutputs || [])]) store.removeMedia(entry, o.id, o.mime);
    store.sweepOrphanFiles(entry);
    store.persist(entry);
    return { removed: gone.length, skippedRunning: entry.state.items.length, removedIds: [...goneIds] };
  }

  function media(login, id) {
    const entry = store.load(login);
    if (!ID_RE.test(id)) return null;
    const m = store.findMedia(entry, id);
    if (!m || m.isPublic) return null;
    const file = store.mediaFile(entry, id, m.mime);
    return fs.existsSync(file) ? {
      file, mime: m.mime, isPublic: m.isPublic === true, permission: m.permission || null,
      nsfwRestricted: m.nsfwRestricted === true, expiresAt: m.expiresAt || null
    } : null;
  }

  async function openMedia(login,id) {
    const entry=store.load(login);
    const m=ID_RE.test(id) && store.findMedia(entry,id);
    if (m && !m.isPublic)
      await materializeMedia(store.mediaFile(entry,id,m.mime));
    return media(login,id);
  }

  const vault = createVault({store, media:openMedia, fetchImpl, service:imageVaultService, imageVaultToken, imageVaultUrl, ID_RE, MEDIA_MIMES});
  async function archiveFromGallery(login,id,album,signal,progress) {
    if (isWorker && ID_RE.test(id) && !await isolateStudioTask(login,store.load(login),store,{archiveId:id}))
      throw new StudioError('กำลังบันทึกไฟล์นี้อยู่แล้ว',409);
    return vault.archive(login,id,album,signal,progress);
  }

  function diagnosticItems(login, { includePrompts = false, includeMediaMetadata = false } = {}) {
    const entry = store.load(login);
    return entry.state.items.filter(item => item.mangaJob !== true).slice(-30).map(it => {
      const row = {
        kind: String(it.kind || 'image').slice(0, 20), provider: String(it.provider || '').slice(0, 80),
        model: String(it.model || '').slice(0, 120), aspect: String(it.aspect || '').slice(0, 24),
        size: String(it.size || '').slice(0, 40),
        params: { steps: Number(it.params?.steps) || null, cfg: Number(it.params?.cfg) || null,
          seed: Number.isFinite(Number(it.params?.seed)) ? Number(it.params.seed) : null,
          denoise: Number(it.params?.denoise) || null },
        status: String(it.status || '').slice(0, 24), error: String(it.error || '').slice(0, 600),
        startedAt: Number(it.createdAt) || null, finishedAt: Number(it.finishedAt) || null
      };
      if (includePrompts) {
        row.prompt = String(it.prompt || it.note || '').slice(0, 2000);
        row.negativePrompt = String(it.params?.negative || '').slice(0, 1000);
      }
      if (includeMediaMetadata) {
        const ids = [...new Set([...(it.refIds || []), ...(it.maskId ? [it.maskId] : [])])].slice(0, 8);
        row.media = ids.map(id => {
          const m = store.findMedia(entry, id);
          if (!m) return { id: String(id).slice(0, 40), available: false };
          const file = store.mediaFile(entry, id, m.mime);
          let sizeBytes = knownMediaSize(file) ?? null;
          try { sizeBytes = fs.statSync(file).size; } catch {}
          return { id: String(id).slice(0, 40), mime: m.mime, sizeBytes, available: sizeBytes !== null, role: id === it.maskId ? 'mask' : 'reference' };
        });
      }
      return row;
    });
  }

  return { busy: () => Boolean(activeJobs.size || submitting.size || recovering.size || [...admissions.values()].some(Boolean)), list, recover: resumePending, threads, createThread, renameThread, removeThread, upload, generate, cancel, close, remove, removeAll, media, openMedia, ...vault, archive:archiveFromGallery, diagnosticItems, finalizeMangaJob, discardMangaUploads };
}

// ---------- Express routes ----------
export function registerStudioRoutes(app, deps) {
  const studio = createStudio(deps);
  const fail = (res, e) => res.status(Number.isInteger(e?.status) && e.status >= 400 && e.status < 600 ? e.status : 400).json({ error: e?.message || 'เกิดข้อผิดพลาด', ...(e?.balance ? { credits: e.balance } : {}) });
  const handleUpload = async (req,res) => {
    res.set('Cache-Control','private, no-store');
    try { res.json(await studio.upload(req.login, uploadBody(req), {httpUpload:true})); }
    catch (error) {
      const known = error instanceof StudioError || error instanceof UploadError || error instanceof MediaStorageError;
      const status = known ? error.status : 500;
      const retryable = error.retryable === true || error.code === 'STUDIO_MEDIA_BUSY';
      if (retryable) res.set('Retry-After',error.retryAfter || '1');
      res.status(status).json({
        error: known ? error.message : 'บันทึกไฟล์ใน Studio ไม่สำเร็จ กรุณาตรวจพื้นที่และสิทธิ์จัดเก็บ',
        code: known && error.code || 'UPLOAD_FAILED', retryable
      });
    }
  };
  app.get('/api/studio/items', async (req, res) => { try { if(isWorker && req.query.snapshot !== '1')await studio.recover(req.login); res.set('Cache-Control', 'no-store').json({ items: studio.list(req.login), threads: studio.threads(req.login), ...(req.admin===true?{archives:studio.archiveStatus(req.login)}:{}) }); } catch (e) { fail(res, e); } });
  app.post('/api/studio/threads', (req, res) => { try { res.json({ thread: studio.createThread(req.login, req.body?.name) }); } catch (e) { fail(res, e); } });
  app.post('/api/studio/threads/:id/rename', (req, res) => { try { res.json({ thread: studio.renameThread(req.login, req.params.id, req.body?.name) }); } catch (e) { fail(res, e); } });
  app.delete('/api/studio/threads/:id', (req, res) => { try { studio.removeThread(req.login, req.params.id); res.json({ ok: true }); } catch (e) { fail(res, e); } });
  app.post('/api/studio/upload', handleUpload);
  app.post('/api/studio/generate', async (req, res) => {
    try {
      // Ephemeral, admin-only access. Never persist tickets in history.
      const origin = isWorker && req.admin === true && req.get('origin');
      let monitor;
      const access = origin && origin.startsWith('https://') ? {
        monitor: { origin, direct:req.get('x-studio-direct') === '1', receive: value => { monitor = value; } }
      } : {};
      const item = await studio.generate(req.login, req.body, access);
      res.json({ item, ...(monitor && item.status === 'running' ? { monitor } : {}) });
    } catch (e) { fail(res, e); }
  });
  app.delete('/api/studio/items', (req, res) => { try { res.set('Cache-Control', 'no-store').json({ ok: true, ...studio.removeAll(req.login) }); } catch (e) { fail(res, e); } });
  app.post('/api/studio/items/:id/cancel', async (req, res) => { try { res.set('Cache-Control', 'no-store').json({ item: await studio.cancel(req.login, req.params.id) }); } catch (e) { fail(res, e); } });
  app.delete('/api/studio/items/:id', (req, res) => { try { studio.remove(req.login, req.params.id); res.json({ ok: true }); } catch (e) { fail(res, e); } });
  const vaultHeaders = {'Cache-Control':'private, no-store','Cross-Origin-Resource-Policy':'same-origin',
    'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY'};
  const denyVault = (req,res) => {
    res.set(vaultHeaders);
    if (req.admin === true && req.login) return false;
    res.status(403).json({error:'เฉพาะแอดมินเท่านั้น'});
    return true;
  };
  const vaultError = e => e instanceof StudioError || e instanceof MediaStorageError ? e : new StudioError('คลังภาพไม่พร้อม กรุณาลองใหม่',502);
  const disconnect = res => {
    const controller = new AbortController();
    res.once?.('close',()=>{ if (!res.writableEnded) controller.abort(); });
    return controller.signal;
  };
  for (const [method,route,handler] of [
    ['get','/api/studio/vault/storage',req=>studio.vaultStorage()],
    ['get','/api/studio/vault/albums',req=>studio.vaultAlbums(req.login,req.query?.cursor)],
    ['post','/api/studio/vault/albums',req=>studio.createAlbum(req.login,req.body?.name)],
    ['get','/api/studio/vault/items',req=>studio.vaultList(req.login,req.query?.cursor,req.query?.album)],
    ['post','/api/studio/vault/:id/import',(req,signal,progress)=>studio.vaultImport(req.login,req.params.id,req.body?.slot,signal,progress)],
    ['post','/api/studio/media/:id/archive',(req,signal,progress)=>studio.archive(req.login,req.params.id,req.body?.album,signal,progress)]
  ]) app[method](route,async(req,res)=>{
    if (denyVault(req,res)) return;
    const signal=disconnect(res);
    // Keep JSON responses compatible with older clients. Workers buffer local media mutations until committed.
    const report=!isWorker && req.headers?.accept==='application/x-ndjson' && method==='post';
    let last=-1;
    const send=event=>{ if (!signal.aborted) res.write(JSON.stringify(event)+'\n'); };
    if (report) res.set({'Content-Type':'application/x-ndjson','X-Accel-Buffering':'no'});
    const progress=(done,total)=>{
      const percent=Math.floor(done*100/total);
      if (percent>last) { last=percent; send({percent}); }
    };
    try {
      const result=await handler(req,signal,report?progress:undefined);
      if (report) { send({result}); res.end(); } else res.json(result);
    } catch (error) {
      if (signal.aborted) return;
      const e=vaultError(error);
      if (e.code==='STUDIO_MEDIA_BUSY') {
        res.set({'Retry-After':'1'});
        return res.status(e.status).json({error:e.message,code:e.code});
      }
      if(e.retryAfter && !res.headersSent)res.set({'Retry-After':e.retryAfter});
      if (report) { send({error:e.message,status:e.status}); res.end(); } else fail(res,e);
    }
  });
  app.get('/api/studio/vault/:id/thumbnail', async (req, res) => {
    if (denyVault(req,res)) return;
    try { res.type('image/webp').send(await studio.vaultThumbnail(req.login,req.params.id)); }
    catch (e) { fail(res,vaultError(e)); }
  });
  app.get('/api/studio/vault/:id/file', async (req,res)=>{
    if (denyVault(req,res)) return;
    const signal=disconnect(res);
    try {
      const upstream=await studio.vaultPreview(req.login,req.params.id,req.headers.range,signal);
      res.status(upstream.status);
      res.set('Content-Security-Policy',"default-src 'none'; sandbox");
      for (const name of ['accept-ranges','content-range','content-length','content-type']) {
        const value=upstream.headers.get(name);
        if (value) res.set(name,value);
      }
      if (upstream.status===416 || req.method==='HEAD') {
        await upstream.body?.cancel(); res.end(); return;
      }
      await pipeline(Readable.fromWeb(upstream.body),res,{signal});
    } catch (e) {
      if (signal.aborted) return;
      if (res.headersSent) res.destroy(); else fail(res,vaultError(e));
    }
  });
  app.get('/api/studio/media/:id', async (req, res) => {
    try {
      const m = await studio.openMedia(req.login, req.params.id);
      if (!m) return res.status(404).json({ error: 'ไม่พบไฟล์' });
      res.set({ 'Content-Type': m.mime, 'Cache-Control': 'private, no-store, max-age=0', 'Cross-Origin-Resource-Policy': 'same-origin', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" });
      if (req.query.download === '1') res.attachment(`studio-${req.params.id.slice(0, 8)}.${MEDIA_EXT[m.mime]}`);
      res.sendFile(path.resolve(m.file), { dotfiles: 'allow', headers: {} });
    } catch (e) { fail(res, e); }
  });
  return studio;
}
