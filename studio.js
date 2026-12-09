// Studio: แชทเจนภาพ / เจนวิดีโอ พร้อมอัปภาพอ้างอิง
// รองรับ OpenAI-compatible (images/generations, images/edits, videos), Google Gemini/Imagen/Veo
// งานรันเบื้องหลังเป็น job (กัน proxy timeout ของ Elastic Beanstalk) และเก็บผลไว้ใน DATA_DIR/studio/<ผู้ใช้>/
import fs from 'node:fs';
import { isWorker, scopedMap, scopedSet, checkpointMedia, afterMediaResponse } from './worker-runtime.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import { BRIDGE_IMAGE_PROTOCOL, bridgeImageCandidate, bridgeOwner, createBridgeImageClient } from './bridge-image-jobs.js';
import {
  STUDIO_LIMITS, MEDIA_EXT, sniffMedia, normalizeAspect, normalizeSeconds, normalizeCustomSize,
  openaiImageSize, openaiVideoSize, geminiVideoAspect, isLocalQwenModel,
  SWAP_PROFILES, swapProfileFor, swapBridgeError, buildSwapPrompt, buildPreservePrompt, isSwapOnlyType, normalizeGenParams
} from './public/studio-utils.mjs';
import {
  PUBLIC_CREDIT_POLICY, publicEntitlements, reservePublicCredits, bindPublicOutputs,
  settleDeliveredPublicOutput, releasePublicReservation, checkPublicPrompt, publicJobCreditCost
} from './public-access.mjs';

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EXT_MIME = Object.fromEntries(Object.entries(MEDIA_EXT).map(([m, e]) => [e, m]));
const REF_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const SWAP_TARGET_MIMES = new Set([...REF_MIMES, 'video/mp4', 'video/webm']);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clip = (s, n) => String(s ?? '').slice(0, n);

class StudioError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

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
  async function openaiChatImage(p, o) {
    const content = [{ type: 'text', text: o.prompt }, ...o.refs.map(r => ({ type: 'image_url', image_url: { url: dataUrl(r) } }))];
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
    if (o.refs[0]) fd.set('input_reference', new Blob([o.refs[0].buffer], { type: o.refs[0].mime }), refName(o.refs[0]));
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
      const res = await jsonPost(`${p.base}/models/${gModel(p.model)}:predict`, headers, { instances: [{ prompt: o.prompt }], parameters: params }, { what: 'เจนภาพ (Imagen)', timeoutMs: 300_000 });
      const j = await res.json();
      return (j?.predictions || []).map(x => x?.bytesBase64Encoded).filter(Boolean).map(b => Buffer.from(b, 'base64'));
    }
    const one = async () => {
      const parts = [{ text: o.prompt }, ...o.refs.map(r => ({ inlineData: { mimeType: r.mime, data: r.buffer.toString('base64') } }))];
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
    if (o.refs[0]) instance.image = { bytesBase64Encoded: o.refs[0].buffer.toString('base64'), mimeType: o.refs[0].mime };
    const seconds = Number(o.params?.seconds || o.seconds) || 0;
    const parameters = { aspectRatio: geminiVideoAspect(o.aspect), ...(seconds ? { durationSeconds: seconds } : {}) };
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
    if (!REF_MIMES.has(face.mime)) throw new StudioError('FaceFusion ต้องใช้ภาพต้นทาง PNG, JPG หรือ WebP', 400);
    if (!SWAP_TARGET_MIMES.has(target.mime)) throw new StudioError('ภาพเป้าหมายต้องเป็น PNG, JPG, WebP, MP4 หรือ WebM', 400);
    const model = String(p.model || '').trim();
    if (!/^[a-z0-9_]+$/i.test(model)) throw new StudioError('ชื่อ FaceFusion model ไม่ถูกต้อง', 400);
    const extOf = mime => ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/webm': 'webm' })[mime];
    const form = new FormData();
    form.set('source_face', new Blob([face.buffer], { type: face.mime }), `source.${extOf(face.mime)}`);
    form.set('target_media', new Blob([target.buffer], { type: target.mime }), `target.${extOf(target.mime)}`);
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
      if (p.type === 'anthropic') throw new StudioError('Anthropic (Claude) ไม่มี API เจนภาพ/วิดีโอ — เลือก Provider แบบ OpenAI-compatible หรือ Gemini', 400);
      if (kind === 'swap') {
        const incompatibility = swapBridgeError(p);
        if (incompatibility) throw new StudioError(incompatibility, 400);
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
export function createStudioStore({ dataDir }) {
  const root = path.join(dataDir, 'studio');
  const users = scopedMap();
  const dirOf = login => path.join(root, crypto.createHash('sha256').update(String(login)).digest('hex').slice(0, 32));
  function load(login) {
    if (users.has(login)) return users.get(login);
    const dir = dirOf(login), file = path.join(dir, 'state.json');
    let state = { items: [], uploads: [] };
    try { state = { ...state, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch { /* ยังไม่มีข้อมูล */ }
    // แชทภาพหลายเธรด: ข้อมูลเก่าที่ไม่มี threadId ถูกรวมเข้าแชทแรก
    if (!Array.isArray(state.threads) || !state.threads.length) state.threads = [{ id: crypto.randomUUID(), name: 'แชทภาพ 1', createdAt: Date.now(), updatedAt: Date.now() }];
    for (const it of state.items) if (!state.threads.some(t => t.id === it.threadId)) it.threadId = state.threads[0].id;
    for (const it of state.items) if (it.status === 'running' && !it.bridgeJob) { it.status = 'error'; it.error = 'ถูกขัดจังหวะเพราะเซิร์ฟเวอร์รีสตาร์ท — ลองส่งใหม่'; }
    state.ownerLogin = String(login);
    const entry = { dir, file, state };
    users.set(login, entry);
    if(isWorker)persist(entry); // stable default thread and recovered status across requests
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
      if (!isWorker && process.platform !== 'win32') {
        descriptor = fs.openSync(entry.dir, 'r'); fs.fsyncSync(descriptor); fs.closeSync(descriptor); descriptor = undefined;
      }
    } catch (error) {
      if (descriptor !== undefined) try { fs.closeSync(descriptor); } catch { /* preserve the original storage error */ }
      throw Object.assign(new StudioError('บันทึกสถานะงานไม่สำเร็จ — ตรวจพื้นที่และสิทธิ์จัดเก็บก่อนติดตามงานต่อ', 507), { code: 'STUDIO_PERSISTENCE_FAILED', cause: error });
    }
  }
  const mediaFile = (entry, id, mime) => path.join(entry.dir, `${id}.${MEDIA_EXT[mime]}`);
  function writeMedia(entry, buffer, mime) {
    const id = crypto.randomUUID();
    fs.mkdirSync(entry.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(mediaFile(entry, id, mime), buffer, { mode: 0o600 });
    return id;
  }
  function removeMedia(entry, id, mime) { try { fs.unlinkSync(mediaFile(entry, id, mime)); } catch { /* ไฟล์หายไปแล้ว */ } }
  function findMedia(entry, id) {
    const up = entry.state.uploads.find(u => u.id === id);
    if (up) return { id, mime: up.mime, isPublic: up.isPublicUpload === true, isPublicUpload: up.isPublicUpload === true, permission: up.permission || null, expiresAt: Number(up.expiresAt) || null };
    for (const it of entry.state.items) {
      const o = (it.outputs || []).find(x => x.id === id);
      if (o) return { id, mime: o.mime, isPublic: it.isPublic === true, permission: it.kind || null, nsfwRestricted: it.nsfwRestricted === true, expiresAt: Number(it.expiresAt) || null };
    }
    return null;
  }
  function pruneExpiredPublic(entry, now = Date.now()) {
    let changed = false;
    const expiredThreads = new Set();
    const activeRefs = new Set(entry.state.items.filter(item => item.status === 'running').flatMap(item => [...(item.refIds || []), ...(item.maskId ? [item.maskId] : [])]));
    entry.state.uploads = entry.state.uploads.filter(upload => {
      if (activeRefs.has(upload.id) || !upload.isPublicUpload || !Number(upload.expiresAt) || Number(upload.expiresAt) > now) return true;
      removeMedia(entry, upload.id, upload.mime);
      changed = true;
      return false;
    });
    entry.state.items = entry.state.items.filter(item => {
      if (item.isPublic !== true || item.status === 'running' || (item.outputs || []).some(output => activeRefs.has(output.id)) || !Number(item.expiresAt) || Number(item.expiresAt) > now) return true;
      for (const output of item.outputs || []) removeMedia(entry, output.id, output.mime);
      expiredThreads.add(item.threadId);
      changed = true;
      return false;
    });
    if (changed) {
      for (const thread of entry.state.threads || []) {
        if (expiredThreads.has(thread.id) && !entry.state.items.some(item => item.threadId === thread.id)) thread.name = 'แชทภาพ 1';
      }
      sweepOrphanFiles(entry); persist(entry);
    }
    return changed;
  }
  function referenced(entry) {
    const set = new Set();
    for (const it of entry.state.items) for (const id of it.refIds || []) set.add(id);
    return set;
  }
  function pruneUploads(entry) {
    const used = referenced(entry);
    const { maxUploadsPerUser } = STUDIO_LIMITS;
    if (entry.state.uploads.length <= maxUploadsPerUser) return;
    const keep = [], drop = [];
    const extra = entry.state.uploads.length - maxUploadsPerUser;
    let removed = 0;
    for (const u of entry.state.uploads) { if (removed < extra && !used.has(u.id)) { drop.push(u); removed++; } else keep.push(u); }
    for (const u of drop) removeMedia(entry, u.id, u.mime);
    entry.state.uploads = keep;
  }
  function pruneItems(entry) {
    const { maxItemsPerUser } = STUDIO_LIMITS;
    while (entry.state.items.length > maxItemsPerUser) {
      const idx = entry.state.items.findIndex(i => i.status !== 'running' && i.mangaJob !== true);
      if (idx < 0) break;
      const [gone] = entry.state.items.splice(idx, 1);
      for (const o of gone.outputs || []) removeMedia(entry, o.id, o.mime);
    }
    const used = referenced(entry);
    entry.state.uploads = entry.state.uploads.filter(u => {
      if (used.has(u.id) || Date.now() - (u.createdAt || 0) < 86400_000) return true;
      return false; // ล้างอัปโหลดที่ไม่มีงานอ้างอิงและเก่ากว่า 1 วัน
    });
    sweepOrphanFiles(entry);
  }
  function sweepOrphanFiles(entry) {
    const live = new Set([
      ...entry.state.uploads.map(u => u.id),
      ...entry.state.items.flatMap(i => [...(i.outputs || []), ...(i.stagedOutputs || [])].map(o => o.id))
    ]);
    let names = []; try { names = fs.readdirSync(entry.dir); } catch { return; }
    for (const n of names) {
      const m = /^([0-9a-f-]{36})\.(png|jpg|webp|mp4|webm)$/.exec(n);
      if (m && !live.has(m[1])) { try { fs.unlinkSync(path.join(entry.dir, n)); } catch { /* ignore */ } }
    }
  }
  function sweepExpiredPublicItems(now = Date.now(), scanDisk = false) {
    let entries = [...users.values()];
    if (scanDisk) {
      try {
        if (fs.existsSync(root)) {
          for (const name of fs.readdirSync(root, { withFileTypes: true })) {
            if (!name.isDirectory()) continue;
            const dir = path.join(root, name.name), file = path.join(dir, 'state.json');
            if (entries.some(entry => entry.dir === dir)) continue;
            try {
              const state = JSON.parse(fs.readFileSync(file, 'utf8'));
              entries.push({ dir, file, state });
            } catch { /* ignore unreadable/partial state */ }
          }
        }
      } catch { return 0; }
    }
    let removed = 0;
    for (const entry of entries) {
      const before = entry.state.items?.length || 0;
      pruneExpiredPublic(entry, now);
      removed += before - (entry.state.items?.length || 0);
    }
    return removed;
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
  return { load, persist, writeMedia, removeMedia, findMedia, mediaFile, pruneUploads, pruneItems, sweepOrphanFiles, pruneExpiredPublic, sweepExpiredPublicItems, recoverableEntries };
}

// ---------- Service ----------
export function createStudio({ dataDir, resolveProvider, loadSettings, assertPublic, allowPrivate = false, fetchImpl = fetch, pollMs, publicAccessStore, moderatePublicOutput, imageVaultUrl, imageVaultToken, bridgeOwnerNamespace = '' }) {
  const store = createStudioStore({ dataDir });
  const keysSeen = scopedSet();
  const http = createHttp({ fetchImpl, assertPublic, allowPrivate, secrets: () => [...keysSeen] });
  const adapters = createAdapters(http, { pollMs });
  const bridgeImages = createBridgeImageClient(http, { pollMs });
  const activeJobs = scopedMap(), submitting = scopedMap(), recovering = scopedSet(), admissions = scopedMap();
  let closed = false;
  const running = scopedMap(); // login -> จำนวนงานที่กำลังรัน
  if (!isWorker) store.sweepExpiredPublicItems(Date.now(), true);
  const sweepTimer = isWorker ? null : setInterval(() => store.sweepExpiredPublicItems(Date.now(), true), 60_000); sweepTimer?.unref();
  const publicItem = it => ({ id: it.id, kind: it.kind, prompt: it.prompt, model: it.model, provider: it.provider, aspect: it.aspect, n: it.n, seconds: it.seconds, size: it.size || '', params: it.params || {}, threadId: it.threadId, maskId: it.maskId || '', preserve: !!it.preserve, refIds: it.refIds, refMimes: it.refMimes || [], note: it.note || '', swapVerification: it.swapVerification || '', status: it.status, statusText: it.statusText || '', stage: it.jobStage || '', progress: it.jobProgress ?? null, elapsedSeconds: it.jobElapsedSeconds ?? null, canCancel: it.status === 'running' && it.bridgeJob?.protocol === BRIDGE_IMAGE_PROTOCOL, cancelRequested: it.bridgeJob?.cancelRequested === true, errorCode: it.errorCode || '', error: it.error || '', outputs: it.outputs || [], createdAt: it.createdAt, finishedAt: it.finishedAt || null, expiresAt: it.isPublic ? (it.expiresAt || null) : null });

  function list(login) {
    const entry = store.load(login);
    if (!isWorker) resumePending(login, entry);
    store.pruneExpiredPublic(entry);
    return entry.state.items.filter(item => item.mangaJob !== true && !(item.isPublic && item.status !== 'running' && item.expiresAt && item.expiresAt <= Date.now())).map(publicItem);
  }

  // ---- แชทภาพหลายเธรด: แต่ละแชทมีฟีดผลงานและ "ภาพล่าสุดที่ต่อกัน" ของตัวเอง ไม่ปนกัน ----
  const publicThread = (entry, t) => ({ id: t.id, name: t.name, createdAt: t.createdAt, updatedAt: t.updatedAt, count: entry.state.items.filter(i => i.threadId === t.id && i.mangaJob !== true).length });
  function threads(login) { const entry = store.load(login); store.pruneExpiredPublic(entry); return entry.state.threads.map(t => publicThread(entry, t)); }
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
    entry.state.items = entry.state.items.filter(i => i.threadId !== t.id);
    for (const it of gone) for (const o of it.outputs || []) store.removeMedia(entry, o.id, o.mime);
    entry.state.threads = entry.state.threads.filter(x => x !== t);
    store.sweepOrphanFiles(entry); store.persist(entry);
  }

  function upload(login, body = {}, access = {}) {
    const entry = store.load(login);
    const { name, data, slot = '', nsfwAllowed: requestedNsfw = false } = body || {};
    const perform = nsfwUploadAllowed => {
    store.pruneExpiredPublic(entry);
    if (access.public && !['face', 'target', 'reference'].includes(slot)) throw new StudioError('ช่องอัปโหลดสำหรับผู้ใช้ทั่วไปไม่ถูกต้อง', 400);
    const raw = String(data || '').replace(/^data:[^,]*,/, '');
    const imageLimit = access.public ? STUDIO_LIMITS.maxUploadBytes : STUDIO_LIMITS.maxAdminUploadBytes;
    const roughMax = slot === 'target' ? STUDIO_LIMITS.maxSwapVideoBytes : imageLimit;
    if (raw.length > Math.ceil(roughMax * 4 / 3) + 8) throw new StudioError(`ไฟล์ใหญ่เกิน ${Math.round(roughMax / 1048576)} MB`, 413);
    const buffer = Buffer.from(raw, 'base64');
    const mime = sniffMedia(buffer);
    const allowed = slot === 'target' ? SWAP_TARGET_MIMES : REF_MIMES;
    const maxBytes = slot === 'target' && mime?.startsWith('video/') ? STUDIO_LIMITS.maxSwapVideoBytes : imageLimit;
    if (buffer.length > maxBytes) throw new StudioError(`ไฟล์ใหญ่เกิน ${Math.round(maxBytes / 1048576)} MB`, 413);
    if (!allowed.has(mime)) throw new StudioError(slot === 'target' ? 'รองรับภาพ PNG, JPG, WebP หรือวิดีโอ MP4, WebM ในช่องภาพเป้าหมาย' : 'รองรับภาพอ้างอิงเฉพาะ PNG, JPG, WebP', 400);
    if (access.public && !mime?.startsWith('image/')) throw new StudioError('สลับหน้าในหน้าสาธารณะรับเฉพาะไฟล์ภาพ ไม่รับวิดีโอ', 400);
    const saveUpload = () => {
      const id = store.writeMedia(entry, buffer, mime);
      const now = Date.now();
      entry.state.uploads.push({
        id, mime, name: clip(name, 120), size: buffer.length, createdAt: now,
        ...(access.public ? {
          isPublicUpload: true, permission: slot === 'reference' ? 'reference' : 'swap',
          expiresAt: now + PUBLIC_CREDIT_POLICY.imageTtlMs
        } : {})
      });
      // Public uploads keep the rolling storage cap; private/admin uploads are retained
      // until normal age/reference cleanup instead of being dropped at an arbitrary count.
      if (access.public) store.pruneUploads(entry);
      store.persist(entry);
      return { id, mime, name: clip(name, 120), size: buffer.length };
    };
    if (!access.public || nsfwUploadAllowed) return saveUpload();
    return (async () => {
      if (typeof moderatePublicOutput !== 'function' || !access.provider?.base || !access.provider?.key) {
        throw new StudioError('ตัวตรวจความปลอดภัยไม่พร้อม — ไม่บันทึกไฟล์', 503);
      }
      let verdict;
      try { verdict = await moderatePublicOutput(buffer, { provider: access.provider, mime, purpose: 'upload' }); }
      catch { throw new StudioError('เรียกตัวตรวจความปลอดภัยไม่ได้ — ไม่บันทึกไฟล์', 503); }
      if (verdict?.allowed !== true) throw new StudioError('ภาพอัปโหลดถูกปิดกั้นโดยตัวตรวจความปลอดภัย — ไม่บันทึกไฟล์', 422);
      return saveUpload();
    })();
    };
    if (!access.public) return perform(false);
    return (async () => {
      if (!publicAccessStore || !access.visitorId) throw new StudioError('ไม่พบตัวตนผู้ใช้ทั่วไป กรุณารีโหลดหน้าเว็บ', 401);
      const entitlements = publicEntitlements(await publicAccessStore.getPublicAccess(), access.visitorId);
      const authorized = slot === 'reference'
        ? entitlements.image === true || entitlements.video === true
        : entitlements.swap === true;
      if (!authorized) throw new StudioError('รหัสเชิญนี้ยังไม่ได้รับสิทธิ์ใช้โหมดที่เลือก', 403);
      const nsfwUploadAllowed = slot === 'reference' && requestedNsfw === true && entitlements.nsfw === true;
      return perform(nsfwUploadAllowed);
    })();
  }

  function loadRefs(entry, ids, allowedMimes = REF_MIMES, { allowExpired = false } = {}) {
    const refs = [];
    for (const id of ids) {
      if (!ID_RE.test(id)) throw new StudioError('รหัสภาพอ้างอิงไม่ถูกต้อง', 400);
      const m = store.findMedia(entry, id);
      if (!m || (!allowExpired && m.isPublic && m.expiresAt && m.expiresAt <= Date.now()) || !allowedMimes.has(m.mime)) throw new StudioError('ไม่พบภาพอ้างอิงหรือชนิดไฟล์นี้ใช้กับ Provider ที่เลือกไม่ได้ — อัปโหลดใหม่', 404);
      refs.push({ id, mime: m.mime, buffer: fs.readFileSync(store.mediaFile(entry, id, m.mime)) });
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
    const publicMode = access.public === true;
    const adminBypass = publicMode && access.admin === true;
    const kind = b.kind === 'video' ? 'video' : b.kind === 'swap' ? 'swap' : 'image';
    const prompt = String(b.prompt ?? '').trim();
    if (kind !== 'swap' && !prompt) throw new StudioError('พิมพ์สิ่งที่ต้องการให้เจนก่อน', 400);
    if (kind === 'swap' && b.consent !== true) throw new StudioError('ต้องยืนยันก่อนว่าได้รับอนุญาตให้ใช้ใบหน้านี้ และจะไม่ใช้เพื่อหลอกลวง ปลอมตัว หรือทำให้ผู้อื่นเสียหาย', 400);
    if (prompt.length > STUDIO_LIMITS.maxPromptChars) throw new StudioError(`พรอมต์ยาวเกิน ${STUDIO_LIMITS.maxPromptChars} ตัวอักษร`, 400);
    let publicConfig = null, nsfwAllowed = false;
    let publicRootConfig = null;
    if (publicMode) {
      if (!['image', 'video', 'swap'].includes(kind)) throw new StudioError('หน้าสาธารณะเปิดเฉพาะภาพ วิดีโอ และสลับหน้า', 400);
      if (!adminBypass && kind !== 'swap' && (b.maskId || b.faceId || b.targetId)) {
        throw new StudioError('โหมดนี้รับได้เฉพาะภาพอ้างอิง ไม่รับมาสก์หรือภาพสลับหน้า', 400);
      }
      if (!adminBypass && kind === 'swap' && (b.maskId || (Array.isArray(b.refIds) && b.refIds.length))) {
        throw new StudioError('โหมดสลับหน้ารับเฉพาะภาพใบหน้าและภาพเป้าหมาย', 400);
      }
      if (!publicAccessStore || !access.visitorId) throw new StudioError('ไม่พบตัวตนผู้ใช้ทั่วไป กรุณารีโหลดหน้าเว็บ', 401);
      const accessState = await publicAccessStore.getPublicAccess();
      publicRootConfig = accessState.config;
      publicConfig = publicRootConfig?.modes?.[kind] || (kind === 'image' ? publicRootConfig : null);
      const entitlements = publicEntitlements(accessState, access.visitorId);
      if (!adminBypass && entitlements[kind] !== true) {
        throw new StudioError(`รหัสเชิญนี้ยังไม่ได้รับสิทธิ์${kind === 'image' ? 'สร้างภาพ' : kind === 'video' ? 'สร้างวิดีโอ' : 'สลับหน้า'}`, 403);
      }
      if (!publicConfig?.providerId || !publicConfig?.model) throw new StudioError('โหมดนี้ยังไม่ได้ตั้งค่าโมเดล', 503);
      nsfwAllowed = adminBypass || (kind !== 'swap' && entitlements.nsfw && b.nsfwAllowed === true);
      if (!adminBypass) {
        const safety = checkPublicPrompt(prompt, { nsfwAllowed });
        if (!safety.allowed) throw new StudioError(safety.reason === 'nsfw_disabled'
          ? 'พรอมต์นี้ต้องใช้สิทธิ์ NSFW จากรหัสเชิญก่อน' : 'พรอมต์นี้ไม่ผ่านข้อกำหนดความปลอดภัย', 403);
        if (!nsfwAllowed && typeof moderatePublicOutput !== 'function') {
          throw new StudioError('ตัวตรวจภาพสาธารณะยังไม่พร้อม — ไม่ส่งงานและไม่หักเครดิต', 503);
        }
      }
    }
    const model = String(publicMode ? publicConfig.model : (b.model ?? '')).trim().slice(0, 160);
    if (!model) throw new StudioError(kind === 'swap' ? 'เลือกโมเดลสลับหน้าก่อน' : 'เลือกโมเดลเจนภาพ/วิดีโอก่อน', 400);
    const settings = await loadSettings(publicMode ? (access.settingsLogin || login) : login);
    const providerInput = publicMode
      ? (settings.providers || []).find(provider => provider.id === publicConfig.providerId) || {}
      : (b.provider || {});
    if (publicMode && !providerInput.id) throw new StudioError('Provider สาธารณะที่ตั้งไว้ไม่มีอยู่แล้ว — ให้แอดมินเลือกใหม่', 503);
    const moderationInput = publicMode && !adminBypass
      ? (settings.providers || []).find(provider => provider.id === publicRootConfig?.moderationProviderId) || providerInput
      : null;
    const moderationProvider = moderationInput
      ? resolveProvider({ ...moderationInput, model: moderationInput.model || model }, settings.providers || [])
      : null;
    if (publicMode && !adminBypass && !nsfwAllowed && (!moderationProvider?.base || !moderationProvider?.key)) {
      throw new StudioError('Provider ตัวตรวจความปลอดภัยยังไม่พร้อม — ไม่ส่งงานและไม่หักเครดิต', 503);
    }
    const p = resolveProvider({ ...providerInput, model }, settings.providers || []);
    await assertPublic(p.base, allowPrivate);
    if (p.type === 'anthropic') throw new StudioError('Anthropic (Claude) ไม่มี API เจนภาพ/วิดีโอ — เลือก Provider แบบ OpenAI-compatible หรือ Gemini', 400);
    if (kind !== 'swap' && isSwapOnlyType(p.type)) throw new StudioError('Provider นี้ใช้ได้เฉพาะโหมดสลับหน้าใน Studio', 400);
    if (kind === 'swap') {
      const savedProvider = (settings.providers || []).find(v => v.id === providerInput.id);
      const incompatibility = swapBridgeError({ ...p, gpuEndpoint: savedProvider?.gpuEndpoint === true, envKey: savedProvider?.envKey || providerInput.envKey });
      if (incompatibility) throw new StudioError(incompatibility, 400);
    }
    if (p.key) keysSeen.add(p.key); // รองรับ OpenAI-compatible endpoint แบบ local ที่ไม่บังคับ Auth
    if (store.load(login).state.items.filter(item => item.status === 'running').length >= STUDIO_LIMITS.maxRunningPerUser) throw new StudioError(`มีงานกำลังรันครบ ${STUDIO_LIMITS.maxRunningPerUser} งาน — รอให้เสร็จก่อน`, 429);

    const entry = store.load(login);
    if (publicMode) store.pruneExpiredPublic(entry);
    const thread = b.threadId ? findThread(entry, b.threadId) : entry.state.threads[0];
    let refIds;
    if (kind === 'swap') {
      const faceId = String(b.faceId || ''), targetId = String(b.targetId || '');
      if (!faceId || !targetId) throw new StudioError('เลือกทั้ง "ใบหน้าต้นทาง" และ "ภาพเป้าหมาย" ก่อน', 400);
      if (faceId === targetId) throw new StudioError('ใบหน้าต้นทางกับภาพเป้าหมายต้องเป็นคนละภาพ', 400);
      refIds = [faceId, targetId];
    } else {
      const requestedRefs = [...new Set((Array.isArray(b.refIds) ? b.refIds : []).map(String))];
      if (publicMode && !adminBypass && requestedRefs.length > 1) throw new StudioError('แนบภาพอ้างอิงได้ครั้งละ 1 ภาพ', 400);
      refIds = requestedRefs
        .slice(0, publicMode && !adminBypass ? 1 : STUDIO_LIMITS.maxRefs);
    }
    const refs = kind === 'swap'
      ? [...loadRefs(entry, [refIds[0]]), ...loadRefs(entry, [refIds[1]], publicMode && !adminBypass ? REF_MIMES : p.type === 'facefusion' ? SWAP_TARGET_MIMES : REF_MIMES)]
      : loadRefs(entry, refIds); // swap: refs[0] = ใบหน้าต้นทาง, refs[1] = ภาพ/วิดีโอเป้าหมาย
    const n = kind === 'image' ? Math.max(1, Math.min(Number(b.n) | 0 || 1, STUDIO_LIMITS.maxImagesPerRequest)) : 1;
    const aspect = normalizeAspect(b.aspect);
    const params = kind !== 'swap' ? normalizeGenParams(b, { maxPixels: p.maxPixels, stepsMax: p.stepsMax, cfgMax: p.cfgMax, secondsMax: Math.min(Number(b.maxSeconds) || p.secondsMax || 180, p.secondsMax || 600) }) : {};
    const seconds = kind === 'video' ? normalizeSeconds(params.seconds ?? b.seconds, Math.min(Number(b.maxSeconds) || p.secondsMax || 180, p.secondsMax || 600)) : 0;
    if (publicMode && !adminBypass && kind === 'video' && seconds > 60) throw new StudioError('หน้าสาธารณะจำกัดวิดีโอไม่เกิน 60 วินาที', 400);
    if (kind !== 'video') delete params.seconds;
    if (kind !== 'image' || !refs.length) delete params.denoise; // Strength ใช้เฉพาะ Image-to-Image
    if (kind === 'image' && isLocalQwenModel(model)) {
      // The RunPod Bridge uses the Qwen AIO profile's own sampler/steps/CFG, not generic SDXL controls.
      for (const key of ['steps', 'cfg', 'negative', 'denoise']) delete params[key];
    }
    let mask = null;
    if (kind === 'image' && b.maskId) {
      if (!refs.length) throw new StudioError('Inpainting ต้องแนบภาพต้นฉบับอย่างน้อย 1 ภาพพร้อมมาสก์', 400);
      mask = loadRefs(entry, [String(b.maskId)])[0];
      if (b.fictionalAdultOnly !== true) {
        throw new StudioError('Inpainting รองรับเฉพาะตัวละครสมมติที่เป็นผู้ใหญ่ และต้องยืนยันก่อนส่งงาน', 400);
      }
    }
    const size = kind === 'image' ? (params.size || (p.type !== 'gemini' ? openaiImageSize(aspect, model, p.base) : '')) : kind === 'video' ? (params.size || openaiVideoSize(aspect)) : '';
    if (size) params.size = size;
    const preserve = kind === 'image' && refs.length > 0 && b.preserve === true; // คงใบหน้า/สิ่งเดิมอัตโนมัติ (เฉพาะ image-to-image)
    const providerName = clip(providerInput.name || b.provider?.name || p.base.replace(/^https?:\/\//, ''), 60);
    const note = kind === 'swap' ? clip(prompt, 500) : '';
    const item = { id: crypto.randomUUID(), kind, prompt: kind === 'swap' ? (note || 'สลับใบหน้า') : prompt, note, model, provider: providerName, aspect, n, seconds, size, params, preserve, threadId: thread.id, maskId: mask ? mask.id : '', refIds, refMimes: refs.map(r => r.mime), status: 'running', statusText: 'กำลังส่งงาน', outputs: [], createdAt: Date.now() };
    if (b.requestId) { item.clientRequestId = String(b.requestId); item.clientFingerprint = requestFingerprint(b); }
    if (kind === 'image' && bridgeImageCandidate(p)) {
      item.bridgeJob = { key: item.id, owner: bridgeOwner(login, bridgeOwnerNamespace), base: p.base,
        provider: { id: providerInput.id || '', name: providerInput.name || '', type: p.type, baseUrl: p.base, envKey: providerInput.envKey || '' },
        settingsLogin: publicMode ? (access.settingsLogin || login) : login,
        moderationProviderId: moderationInput?.id || '', nsfwAllowed: !!nsfwAllowed,
        memoryMode: p.memoryMode || 'auto', allowVaeTiling: p.allowVaeTiling === true };
    }
    if (publicMode && !adminBypass) {
      item.isPublic = true;
      item.publicVisitorId = access.visitorId;
      item.nsfwRestricted = nsfwAllowed;
      const reserved = await publicAccessStore.updatePublicAccess(state => {
        const latestConfig = state.config;
        const latestModeConfig = latestConfig?.modes?.[kind] || (kind === 'image' ? latestConfig : null);
        if (latestModeConfig?.providerId !== publicConfig.providerId || latestModeConfig?.model !== publicConfig.model) {
          throw new StudioError('การตั้งค่าระบบสาธารณะเปลี่ยนไป กรุณาลองใหม่', 409);
        }
        const latestEntitlements = publicEntitlements(state, access.visitorId);
        if (latestEntitlements[kind] !== true) {
          throw new StudioError('สิทธิ์ใช้โหมดนี้หมดอายุหรือถูกเพิกถอน — ไม่ส่งงาน', 403);
        }
        const latestNsfwAllowed = kind !== 'swap' && latestEntitlements.nsfw && b.nsfwAllowed === true;
        nsfwAllowed = latestNsfwAllowed;
        item.nsfwRestricted = latestNsfwAllowed;
        if (!checkPublicPrompt(prompt, { nsfwAllowed: latestNsfwAllowed }).allowed) {
          throw new StudioError('สิทธิ์หรือข้อกำหนดของพรอมต์เปลี่ยนไป กรุณาตรวจสอบแล้วลองใหม่', 403);
        }
        item.creditCost = publicJobCreditCost({ kind, imageCount: n, seconds });
        return reservePublicCredits(state, { visitorId: access.visitorId, jobId: item.id, imageCount: n, creditCost: item.creditCost, asyncPending: !!item.bridgeJob });
      });
      if (!reserved?.ok) {
        const noCredits = !(Number(reserved?.balance?.limit) > 0);
        const e = new StudioError(noCredits ? 'ยังไม่มีเครดิต — ต้องใช้รหัสเชิญจากแอดมินเพื่อรับเครดิตก่อน' : 'เครดิตไม่พอสำหรับงานนี้', 402);
        e.balance = reserved?.balance;
        throw e;
      }
    } else if (publicMode) item.isPublic = false;
    if (!access.ephemeral && kind !== 'swap' && /^แชทภาพ \d+$/.test(thread.name) && !entry.state.items.some(i => i.threadId === thread.id && i.mangaJob !== true)) thread.name = threadName(prompt, thread.name); // ตั้งชื่อแชทจากข้อความแรก
    if (access.ephemeral === true) item.mangaJob = true;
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
      // its public credit reservation has been released.
      try { store.persist(entry); if (isWorker) await checkpointMedia(); } catch { /* retain the initial persistence error */ }
      if (item.isPublic) await publicAccessStore.updatePublicAccess(state => releasePublicReservation(state, { visitorId: item.publicVisitorId, jobId: item.id })).catch(() => {});
      throw error;
    }
    const execution = executeItem(login, entry, item, p, { prompt: preserve ? buildPreservePrompt(prompt, { masked: !!mask }) : prompt, note, n, aspect, seconds, refs, params, mask }, { ...access, moderationProvider, nsfwAllowed });
    if (isWorker) { await execution; await checkpointMedia(); }
    return publicItem(item);
  }

  function executeItem(login, entry, item, p, options, access = {}) {
    if (closed || activeJobs.has(item.id)) return;
    const controller = new AbortController();
    activeJobs.set(item.id, { controller });
    running.set(login, (running.get(login) || 0) + 1);
    const { kind, model, prompt } = item, { refs } = options;
    const nsfwAllowed = item.isPublic ? item.nsfwRestricted === true : access.nsfwAllowed;
    const moderationProvider = access.moderationProvider;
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
          buffers = await bridgeImages.run(p, options, {
            state: item.bridgeJob, pollOnce: isWorker && !item.mangaJob,
            persist: async () => {
              store.persist(entry);
              if (isWorker) {
                try { await checkpointMedia(); }
                catch (error) { throw Object.assign(error, { code: 'STUDIO_PERSISTENCE_FAILED' }); }
              }
            },
            signal: controller.signal
          }, progress);
          if (buffers === null) { delete item.bridgeJob; store.persist(entry); }
        }
        if (buffers === null) buffers = await adapters.run(kind, p, options, progress);
        if (!buffers.length) throw new StudioError('Provider ไม่ส่งผลลัพธ์กลับมา — ตรวจชื่อโมเดล/สิทธิ์ของคีย์', 502);
        if (item.isPublic) {
          const latestEntitlements = publicEntitlements(await publicAccessStore.getPublicAccess(), item.publicVisitorId);
          if (latestEntitlements[kind] !== true) throw new StudioError('สิทธิ์ใช้โหมดนี้หมดอายุหรือถูกเพิกถอน — ไม่ส่งภาพและไม่หักเครดิต', 403);
          if (nsfwAllowed && !latestEntitlements.nsfw) throw new StudioError('สิทธิ์ผู้ใหญ่หมดอายุหรือถูกเพิกถอน — ไม่ส่งภาพและไม่หักเครดิต', 403);
        }
        if (kind === 'swap' && !item.isPublic) item.swapVerification = buffers.some(buf => refs.some(ref => Buffer.isBuffer(buf) && buf.equals(ref.buffer))) ? 'unchanged-input' : 'unverified';
        const prepared = [];
        for (const buf of buffers) {
          const mime = sniffMedia(buf);
          const wantsVideo = kind === 'video' || (kind === 'swap' && refs[1]?.mime?.startsWith('video/'));
          if (!(wantsVideo ? mime?.startsWith('video/') : mime?.startsWith('image/'))) throw new StudioError('ผลลัพธ์จาก Provider ไม่ใช่ไฟล์' + (wantsVideo ? 'วิดีโอ' : 'ภาพ') + 'ที่รองรับ', 502);
          if (item.isPublic && !nsfwAllowed) {
            const verdict = await moderatePublicOutput(buf, { model, prompt, provider: moderationProvider, mime, purpose: 'output' });
            if (verdict?.allowed !== true) throw new StudioError('ผลลัพธ์ถูกปิดกั้นโดยตัวตรวจความปลอดภัย — ไม่หักเครดิต', 422);
          }
          prepared.push({ buf, mime });
        }
        // Reuse durable staged files after a crash between writing media and binding credits.
        if (item.stagedOutputs?.length === prepared.length && item.stagedOutputs.every(output => fs.existsSync(store.mediaFile(entry, output.id, output.mime)))) generatedOutputs.push(...item.stagedOutputs);
        else for (const { buf, mime } of prepared) generatedOutputs.push({ id: store.writeMedia(entry, buf, mime), mime });
        item.stagedOutputs = generatedOutputs;
        item.finishedAt ||= Date.now();
        store.persist(entry);
        if (item.isPublic) {
          item.expiresAt = item.finishedAt + PUBLIC_CREDIT_POLICY.imageTtlMs;
          for (const output of generatedOutputs) output.expiresAt = item.expiresAt;
          const outputCosts = generatedOutputs.map(() => kind === 'image' ? PUBLIC_CREDIT_POLICY.creditsPerImage : item.creditCost);
          const bound = await publicAccessStore.updatePublicAccess(state => bindPublicOutputs(state, {
            visitorId: item.publicVisitorId, jobId: item.id, mediaIds: generatedOutputs.map(output => output.id), outputCosts, now: item.finishedAt
          }));
          if (!bound) throw new StudioError('จองเครดิตของภาพไม่สำเร็จ — ไม่หักเครดิต', 500);
        }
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
        if (item.isPublic) await publicAccessStore.updatePublicAccess(state => releasePublicReservation(state, { visitorId: item.publicVisitorId, jobId: item.id })).catch(() => {});
      } finally {
        activeJobs.delete(item.id);
        running.set(login, Math.max(0, (running.get(login) || 1) - 1));
        if (!paused) {
          item.finishedAt ||= Date.now();
          if (item.isPublic && !item.expiresAt) item.expiresAt = item.finishedAt + PUBLIC_CREDIT_POLICY.imageTtlMs;
        }
        try { store.persist(entry); } catch (error) { console.error('studio persist:', error.message); }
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
    if (closed) return;
    const pending=[];
    const candidates = isWorker ? [...entry.state.items].sort((a, b) => (Number(a.bridgeJob?.lastPollAttemptAt) || 0) - (Number(b.bridgeJob?.lastPollAttemptAt) || 0)) : entry.state.items;
    for (const item of candidates) {
      if ((itemId && item.id !== itemId) || item.status !== 'running' || !item.bridgeJob || (!item.bridgeJob.cancelRequested && Number(item.bridgeJob.nextResumeAt) > Date.now()) || activeJobs.has(item.id) || recovering.has(item.id)) continue;
      recovering.add(item.id);
      const task = (async () => {
        try {
          // Persist before provider lookup/network I/O so even an unavailable
          // first job cannot monopolize every subsequent Worker poll.
          await markWorkerPollAttempt(entry, item);
          const job = item.bridgeJob;
          if (isWorker && item.isPublic && !job.submissionStartedAt) {
            // A failed initial checkpoint may have committed before its reply
            // was lost. Never submit that stale unsent intent after cleanup has
            // released its credits. Already-submitted work must be reconciled.
            const accessState = await publicAccessStore.getPublicAccess();
            publicEntitlements(accessState, item.publicVisitorId);
            if (!accessState.visitors?.[item.publicVisitorId]?.credits?.reservations?.[item.id]) {
              item.status = 'error'; item.errorCode = 'PUBLIC_RESERVATION_MISSING';
              item.error = 'ไม่พบเครดิตที่จองไว้สำหรับงานนี้ — ไม่ส่งงาน GPU';
              item.statusText = ''; item.jobStage = 'failed'; item.jobProgress = null; item.finishedAt = Date.now();
              store.persist(entry); await checkpointMedia();
              return;
            }
          }
          const settings = await loadSettings(job.settingsLogin || login);
          const saved = (settings.providers || []).find(provider => provider.id === job.provider?.id);
          const input = saved || job.provider;
          if (!input) throw new StudioError('ไม่พบ Provider เดิมสำหรับกู้คืนงาน', 503);
          const p = resolveProvider({ ...input, model: item.model }, settings.providers || []);
          if (p.base !== job.base || !p.key) throw new StudioError('ตั้งค่า Endpoint และ Key ของ GPU เดิมก่อนติดตามงานต่อ', 503);
          await assertPublic(p.base, allowPrivate);
          keysSeen.add(p.key); p.memoryMode = job.memoryMode || 'auto'; p.allowVaeTiling = job.allowVaeTiling === true;
          const moderationInput = (settings.providers || []).find(provider => provider.id === job.moderationProviderId) || input;
          const moderationProvider = item.isPublic && !item.nsfwRestricted ? resolveProvider({ ...moderationInput, model: moderationInput.model || item.model }, settings.providers || []) : null;
          const refs = loadRefs(entry, item.refIds || [], REF_MIMES, { allowExpired: true }), mask = item.maskId ? loadRefs(entry, [item.maskId], REF_MIMES, { allowExpired: true })[0] : null;
          const options = { prompt: item.preserve ? buildPreservePrompt(item.prompt, { masked: !!mask }) : item.prompt, note: item.note, n: item.n, aspect: item.aspect, seconds: item.seconds, refs, params: item.params || {}, mask };
          const execution=executeItem(login, entry, item, p, options, { moderationProvider, nsfwAllowed: item.nsfwRestricted });
          if (isWorker) await execution;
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
    closed = true; clearInterval(sweepTimer); clearInterval(recoveryTimer); clearTimeout(startupTimer);
    for (const job of activeJobs.values()) job.controller.abort();
  }

  function remove(login, id) {
    const entry = store.load(login);
    const idx = entry.state.items.findIndex(i => i.id === id);
    if (idx < 0) throw new StudioError('ไม่พบรายการ', 404);
    if (entry.state.items[idx].mangaJob === true) throw new StudioError('งานนี้เป็นของ Manga Studio และจัดการจากหน้านั้นเท่านั้น', 403);
    if (entry.state.items[idx].status === 'running') throw new StudioError('งานกำลังรันอยู่ — รอให้เสร็จก่อนลบ', 409);
    const [gone] = entry.state.items.splice(idx, 1);
    for (const o of gone.outputs || []) store.removeMedia(entry, o.id, o.mime);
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
    for (const output of item.outputs || []) store.removeMedia(entry, output.id, output.mime);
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
    const gone = entry.state.items.filter(i => i.status !== 'running' && i.mangaJob !== true);
    if (!gone.length) return { removed: 0, skippedRunning: entry.state.items.length };
    const goneIds = new Set(gone.map(i => i.id));
    entry.state.items = entry.state.items.filter(i => !goneIds.has(i.id));
    for (const it of gone) for (const o of it.outputs || []) store.removeMedia(entry, o.id, o.mime);
    store.sweepOrphanFiles(entry);
    store.persist(entry);
    return { removed: gone.length, skippedRunning: entry.state.items.length };
  }

  function media(login, id) {
    const entry = store.load(login);
    store.pruneExpiredPublic(entry);
    if (!ID_RE.test(id)) return null;
    const m = store.findMedia(entry, id);
    if (!m || (m.isPublic && m.expiresAt && m.expiresAt <= Date.now())) return null;
    const file = store.mediaFile(entry, id, m.mime);
    return fs.existsSync(file) ? {
      file, mime: m.mime, isPublic: m.isPublic === true, permission: m.permission || null,
      nsfwRestricted: m.nsfwRestricted === true, expiresAt: m.expiresAt || null
    } : null;
  }

  // Vault credentials never leave this server. The Worker is the quota authority.
  function vaultEndpoint() {
    const token = String(imageVaultToken || '').trim();
    let endpoint;
    try {
      endpoint = new URL(imageVaultUrl || '');
      if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/' || !token) throw new Error();
    } catch { throw new StudioError('ยังไม่ได้ตั้งค่า IMAGE_VAULT_URL หรือ IMAGE_VAULT_TOKEN ให้ถูกต้อง', 503); }
    return {endpoint, token};
  }
  const vaultOwner = login => crypto.createHash('sha256').update(String(login)).digest('hex').slice(0,32);
  async function vaultJson(response, maxBytes = 2 * 1024 * 1024) {
    if (Number(response.headers.get('content-length')) > maxBytes) {
      await response.body?.cancel().catch(()=>{});
      throw new StudioError('ข้อมูลตอบกลับจากคลังภาพใหญ่เกินกำหนด', 502);
    }
    const chunks=[]; let size=0;
    try {
      if (!response.body) throw new Error('empty');
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > maxBytes) throw new Error('oversized');
        chunks.push(Buffer.from(chunk));
      }
      return JSON.parse(Buffer.concat(chunks,size).toString('utf8'));
    } catch { throw new StudioError('ข้อมูลตอบกลับจากคลังภาพไม่ถูกต้องหรือใหญ่เกินกำหนด',502); }
  }
  async function vaultGet(pathname) {
    const {endpoint,token}=vaultEndpoint();
    let response;
    const target = new URL(pathname,endpoint);
    if (target.origin !== endpoint.origin || !target.pathname.startsWith('/internal/v1/')) throw new StudioError('ปลายทางคลังภาพไม่ถูกต้อง',502);
    try { response=await fetchImpl(target.href,{method:'GET',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(45_000),headers:{Authorization:`Bearer ${token}`}}); }
    catch { throw new StudioError('ติดต่อคลังภาพไม่ได้ กรุณาลองใหม่',502); }
    if (!response.ok) { await response.body?.cancel().catch(()=>{}); throw new StudioError(response.status===404?'ไม่พบไฟล์หรือ API คลังภาพ กรุณาตรวจรุ่น Worker':response.status===401||response.status===403?'คลังภาพปฏิเสธ token':'คลังภาพตอบผิดพลาด (HTTP '+response.status+')',response.status===404?404:502); }
    return response;
  }
  async function vaultStorage() {
    const response=await vaultGet('/internal/v1/storage');
    const j=await vaultJson(response,16*1024);
    if (!j || !['usedBytes','limitBytes','remainingBytes'].every(k=>Number.isSafeInteger(j[k]) && j[k]>=0) || j.remainingBytes!==Math.max(0,j.limitBytes-j.usedBytes)) throw new StudioError('ข้อมูลพื้นที่คลังภาพไม่ถูกต้อง',502);
    return {usedBytes:j.usedBytes,limitBytes:j.limitBytes,remainingBytes:j.remainingBytes};
  }
  function archiveStatus(login) {
    const entry=store.load(login);
    return Object.fromEntries([...entry.state.uploads,...entry.state.items.flatMap(i=>i.outputs||[])].filter(m=>m.vault?.archivedAt).map(m=>[m.id,m.vault]));
  }
  async function vaultList(login,cursor='') {
    const q=new URLSearchParams({limit:'50',media:'all'}); if(cursor)q.set('cursor',String(cursor));
    const j=await vaultJson(await vaultGet(`/internal/v1/users/${vaultOwner(login)}/images?${q}`));
    if(!Array.isArray(j?.items)||j.items.length>50)throw new StudioError('รายการคลังภาพไม่ถูกต้อง',502);
    return {items:j.items.filter(m=>m&&typeof m.id==='string'&&ID_RE.test(m.id)&&Object.hasOwn(MEDIA_EXT,m.mime)&&Number.isSafeInteger(m.sizeBytes)&&m.sizeBytes>0&&m.sizeBytes<=50*1024*1024).map(m=>({id:m.id,mime:m.mime,name:clip(m.name,180),sizeBytes:m.sizeBytes,createdAt:m.createdAt})),cursor:typeof j.cursor==='string'?j.cursor:null};
  }
  async function vaultThumbnail(login, id) {
    if (!ID_RE.test(id)) throw new StudioError('ID ไม่ถูกต้อง', 400);
    const response = await vaultGet(`/internal/v1/users/${vaultOwner(login)}/images/${id}/thumbnail`);
    const limit = 512 * 1024;
    if (response.headers.get('content-type')?.split(';')[0] !== 'image/webp' ||
        Number(response.headers.get('content-length')) > limit || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new StudioError('ภาพย่อไม่ถูกต้อง', 502);
    }
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > limit) throw new StudioError('ภาพย่อใหญ่เกินกำหนด', 502);
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks, size);
    if (sniffMedia(bytes) !== 'image/webp') throw new StudioError('ภาพย่อไม่ถูกต้อง', 502);
    return bytes;
  }
  async function vaultImport(login,id) {
    if(!ID_RE.test(id))throw new StudioError('ID ไม่ถูกต้อง',400);
    const response=await vaultGet(`/internal/v1/users/${vaultOwner(login)}/images/${id}/file`);
    const mime=(response.headers.get('content-type')||'').split(';')[0];
    const max=50*1024*1024;
    if(!REF_MIMES.has(mime)) { await response.body?.cancel().catch(()=>{}); throw new StudioError('นำกลับเป็นภาพอ้างอิงได้เฉพาะ PNG, JPEG, WebP',415); }
    if(Number(response.headers.get('content-length'))>max){await response.body?.cancel().catch(()=>{});throw new StudioError('ไฟล์ใหญ่เกิน 50 MiB',413);}
    const chunks=[];let size=0;
    try { for await(const chunk of response.body){size+=chunk.byteLength;if(size>max)throw new StudioError('ไฟล์ใหญ่เกิน 50 MiB',413);chunks.push(Buffer.from(chunk));} }
    catch(e){if(e instanceof StudioError)throw e;throw new StudioError('ดาวน์โหลดไฟล์ไม่สำเร็จ',502);}
    const bytes=Buffer.concat(chunks,size);
    if(sniffMedia(bytes)!==mime)throw new StudioError('ชนิดไฟล์ไม่ตรง',415);
    const entry=store.load(login);
    // A new local upload ID avoids changing existing Studio files or the remote original.
    const saved=await upload(login,{name:`cloud-${id}.${MEDIA_EXT[mime]}`,data:bytes.toString('base64'),slot:'reference'});
    return saved;
  }
  // Archive copies bytes only; never deletes Studio media.
  const archivesInFlight = new Map();
  async function archive(login, id) {
    if (!ID_RE.test(id)) throw new StudioError('ไม่พบภาพ', 404);
    const key = `${login}:${id}`;
    if (archivesInFlight.has(key)) return archivesInFlight.get(key);
    const work = archiveImage(login, id);
    archivesInFlight.set(key, work);
    try { return await work; } finally { archivesInFlight.delete(key); }
  }
  async function archiveImage(login, id) {
    const m = media(login, id);
    if (!m || m.isPublic) throw new StudioError('ไม่พบภาพของบัญชีนี้', 404);
    if (!Object.hasOwn(MEDIA_EXT,m.mime)) throw new StudioError('ชนิดไฟล์นี้ไม่รองรับในคลังภาพ',415);
    const {endpoint,token}=vaultEndpoint();
    const entry = store.load(login);
    const upload = entry.state.uploads.find(u => u.id === id);
    const item = entry.state.items.find(i => (i.outputs || []).some(o => o.id === id));
    const output = item?.outputs.find(o => o.id === id);
    // The Worker uses milliseconds in its R2 key; do not use Date.now() on retries.
    const createdAt = Number(upload?.createdAt || output?.createdAt || item?.finishedAt || item?.createdAt);
    if (!Number.isSafeInteger(createdAt) || createdAt <= 0) throw new StudioError('ไม่พบเวลาสร้างภาพเดิม ไม่สามารถเก็บโดยไม่เสี่ยงสร้างภาพซ้ำ', 422);
    const meta = { name: clip(upload?.name || `studio-${id}.${MEDIA_EXT[m.mime]}`, 180), createdAt };
    const maxBytes = 50 * 1024 * 1024;
    let handle, bytes;
    try {
      handle = await fs.promises.open(m.file, 'r');
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size < 1) throw new StudioError('ไฟล์ภาพไม่ถูกต้อง', 422);
      if (stat.size > maxBytes) throw new StudioError('ไฟล์ใหญ่เกิน 50 MiB ของคลังภาพ', 413);
      // Fixed allocation after stat; never read an unbounded file into memory.
      bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw new StudioError('ไฟล์ภาพเปลี่ยนระหว่างอ่าน กรุณาลองใหม่', 409);
        offset += bytesRead;
      }
      if ((await handle.stat()).size !== stat.size) throw new StudioError('ไฟล์ภาพเปลี่ยนระหว่างอ่าน กรุณาลองใหม่', 409);
    } catch (e) {
      if (e instanceof StudioError) throw e;
      throw new StudioError('ไม่สามารถอ่านไฟล์ภาพใน Studio', 404);
    } finally { if (handle) await handle.close().catch(() => {}); }
    if (sniffMedia(bytes) !== m.mime) throw new StudioError('ชนิดไฟล์ภาพไม่ตรงกับข้อมูล Studio', 415);
    const userId = crypto.createHash('sha256').update(String(login)).digest('hex').slice(0, 32);
    const url = new URL(`/internal/v1/users/${userId}/images/${id}`, endpoint);
    const signal = AbortSignal.timeout(45_000);
    let response;
    try {
      response = await fetchImpl(url.href, {
        method: 'PUT', redirect: 'error', cache: 'no-store', signal,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': m.mime,
          'x-image-meta': Buffer.from(JSON.stringify(meta)).toString('base64url') }, body: bytes
      });
    } catch {
      throw new StudioError(signal.aborted ? 'คลังภาพตอบช้าเกินกำหนด กรุณาลองใหม่' : 'ติดต่อคลังภาพไม่ได้ กรุณาลองใหม่', 502);
    }
    if (response.status !== 201) {
      await response.body?.cancel().catch(() => {});
      if ([401, 403].includes(response.status)) throw new StudioError('คลังภาพปฏิเสธ token ตรวจสอบ IMAGE_VAULT_TOKEN', 502);
      if (response.status === 507) throw new StudioError('พื้นที่ Cloud เต็มหรือไม่พอ (จำกัด 9.99 GB) · ไฟล์ต้นฉบับยังอยู่',507);
      if (response.status === 413) throw new StudioError('ไฟล์ใหญ่เกินขีดจำกัดของคลังภาพ', 413);
      throw new StudioError(`คลังภาพบันทึกไม่สำเร็จ (HTTP ${response.status})`, 502);
    }
    const saved = await vaultJson(response,16*1024);
    if (saved?.id !== id || saved?.sizeBytes !== bytes.length) throw new StudioError('คลังภาพยืนยัน ID หรือขนาดไฟล์ไม่ตรง กรุณาลองใหม่', 502);
    const record=upload || output;
    if(record) { record.vault={archivedAt:Number(saved.archivedAt)||Date.now(),sizeBytes:bytes.length}; store.persist(entry); }
    return { ok: true, id, sizeBytes: bytes.length, archivedAt:record?.vault?.archivedAt || Date.now() };
  }

  async function mediaDelivered(login, visitorId, id) {
    const entry = store.load(login), media = store.findMedia(entry, id);
    if (!media?.isPublic || !visitorId) return false;
    const owner = entry.state.items.find(item => item.isPublic && item.publicVisitorId === visitorId && (item.outputs || []).some(output => output.id === id));
    if (!owner) return false;
    return publicAccessStore.updatePublicAccess(state => settleDeliveredPublicOutput(state, { visitorId, mediaId: id }));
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
          let sizeBytes = null;
          try { sizeBytes = fs.statSync(file).size; } catch {}
          return { id: String(id).slice(0, 40), mime: m.mime, sizeBytes, available: fs.existsSync(file), role: id === it.maskId ? 'mask' : 'reference' };
        });
      }
      return row;
    });
  }

  return { list, recover: resumePending, threads, createThread, renameThread, removeThread, upload, generate, cancel, close, remove, removeAll, media, archive, archiveStatus, vaultStorage, vaultList, vaultThumbnail, vaultImport, mediaDelivered, diagnosticItems, finalizeMangaJob, discardMangaUploads };
}

// ---------- Express routes ----------
export function registerStudioRoutes(app, deps) {
  const studio = createStudio(deps);
  const fail = (res, e) => res.status(Number.isInteger(e?.status) && e.status >= 400 && e.status < 600 ? e.status : 400).json({ error: e?.message || 'เกิดข้อผิดพลาด', ...(e?.balance ? { credits: e.balance } : {}) });
  const visitorLogin = req => `public:${req.publicVisitorId}`;
  const publicModerationProvider = async access => {
    const settings = await deps.loadSettings(deps.publicSettingsLogin || access.settingsLogin);
    const providers = settings.providers || [];
    const config = access.config || {};
    const source = providers.find(provider => provider.id === config.moderationProviderId)
      || providers.find(provider => provider.id === config.providerId)
      || providers.find(provider => provider.id === config.modes?.image?.providerId);
    if (!source) return null;
    return deps.resolveProvider({
      ...source,
      model: source.model || config.model || config.modes?.image?.model || 'gpt-image-1'
    }, providers);
  };
  app.get('/api/studio/items', async (req, res) => { try { if(isWorker)await studio.recover(req.login); res.set('Cache-Control', 'no-store').json({ items: studio.list(req.login), threads: studio.threads(req.login), ...(req.admin===true?{archives:studio.archiveStatus(req.login)}:{}) }); } catch (e) { fail(res, e); } });
  app.post('/api/studio/threads', (req, res) => { try { res.json({ thread: studio.createThread(req.login, req.body?.name) }); } catch (e) { fail(res, e); } });
  app.post('/api/studio/threads/:id/rename', (req, res) => { try { res.json({ thread: studio.renameThread(req.login, req.params.id, req.body?.name) }); } catch (e) { fail(res, e); } });
  app.delete('/api/studio/threads/:id', (req, res) => { try { studio.removeThread(req.login, req.params.id); res.json({ ok: true }); } catch (e) { fail(res, e); } });
  app.post('/api/studio/upload', async (req, res) => { try { res.json(await studio.upload(req.login, req.body || {})); } catch (e) { fail(res, e); } });
  app.post('/api/studio/generate', async (req, res) => { try { res.json({ item: await studio.generate(req.login, req.body) }); } catch (e) { fail(res, e); } });
  app.delete('/api/studio/items', (req, res) => { try { res.set('Cache-Control', 'no-store').json({ ok: true, ...studio.removeAll(req.login) }); } catch (e) { fail(res, e); } });
  app.post('/api/studio/items/:id/cancel', async (req, res) => { try { res.set('Cache-Control', 'no-store').json({ item: await studio.cancel(req.login, req.params.id) }); } catch (e) { fail(res, e); } });
  app.delete('/api/studio/items/:id', (req, res) => { try { studio.remove(req.login, req.params.id); res.json({ ok: true }); } catch (e) { fail(res, e); } });
  for (const [method,route,handler] of [
    ['get','/api/studio/vault/storage',req=>studio.vaultStorage()],
    ['get','/api/studio/vault/items',req=>studio.vaultList(req.login,req.query?.cursor)],
    ['post','/api/studio/vault/:id/import',req=>studio.vaultImport(req.login,req.params.id)]
  ]) app[method](route,async(req,res)=>{
    res.set('Cache-Control','no-store');
    if(req.admin!==true||!req.login)return res.status(403).json({error:'เฉพาะแอดมินเท่านั้น'});
    try{res.json(await handler(req));}catch(e){fail(res,e instanceof StudioError?e:new StudioError('คลังภาพไม่พร้อม กรุณาลองใหม่',502));}
  });
  app.get('/api/studio/vault/:id/thumbnail', async (req, res) => {
    res.set({'Cache-Control':'private, no-store', 'Cross-Origin-Resource-Policy':'same-origin',
      'X-Content-Type-Options':'nosniff', 'Referrer-Policy':'no-referrer'});
    if (req.admin !== true || !req.login) return res.status(403).json({error:'เฉพาะแอดมินเท่านั้น'});
    try {
      const bytes = await studio.vaultThumbnail(req.login, req.params.id);
      res.type('image/webp').send(bytes);
    } catch (e) {
      fail(res, e instanceof StudioError ? e : new StudioError('โหลดภาพย่อไม่สำเร็จ', 502));
    }
  });
  app.post('/api/studio/media/:id/archive', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (req.admin !== true || !req.login) return res.status(403).json({ error: 'เฉพาะแอดมินเท่านั้น' });
    try { res.json(await studio.archive(req.login, req.params.id)); }
    catch (e) { fail(res, e instanceof StudioError ? e : new StudioError('เก็บภาพบนคลาวด์ไม่สำเร็จ กรุณาลองใหม่', 500)); }
  });
  app.get('/api/studio/media/:id', (req, res) => {
    try {
      const m = studio.media(req.login, req.params.id);
      if (!m) return res.status(404).json({ error: 'ไม่พบไฟล์' });
      res.set({ 'Content-Type': m.mime, 'Cache-Control': 'private, no-store, max-age=0', 'Cross-Origin-Resource-Policy': 'same-origin', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" });
      if (req.query.download === '1') res.attachment(`studio-${req.params.id.slice(0, 8)}.${MEDIA_EXT[m.mime]}`);
      res.sendFile(path.resolve(m.file), { dotfiles: 'allow', headers: {} });
    } catch (e) { fail(res, e); }
  });
  app.get('/api/public/studio/items', async (req, res) => {
    try { if(isWorker)await studio.recover(visitorLogin(req)); res.set('Cache-Control', 'no-store').json({ items: studio.list(visitorLogin(req)) }); }
    catch (e) { fail(res, e); }
  });
  app.delete('/api/public/studio/items', (req, res) => {
    try { res.set('Cache-Control', 'no-store').json({ ok: true, ...studio.removeAll(visitorLogin(req)) }); }
    catch (e) { fail(res, e); }
  });
  app.post('/api/public/studio/items/:id/cancel', async (req, res) => { try { res.set('Cache-Control', 'no-store').json({ item: await studio.cancel(visitorLogin(req), req.params.id) }); } catch (e) { fail(res, e); } });
  app.delete('/api/public/studio/items/:id', (req, res) => {
    try { studio.remove(visitorLogin(req), req.params.id); res.set('Cache-Control', 'no-store').json({ ok: true }); }
    catch (e) { fail(res, e); }
  });
  app.post('/api/public/studio/generate', async (req, res) => {
    try {
      const login = visitorLogin(req);
      const item = await studio.generate(login, req.body || {}, {
        public: true, visitorId: req.publicVisitorId,
        settingsLogin: deps.publicSettingsLogin || req.login
      });
      res.set('Cache-Control', 'no-store').json({ item });
    } catch (e) { fail(res, e); }
  });
  app.post('/api/public/studio/upload', async (req, res) => {
    try {
      const visitorId = req.publicVisitorId, login = visitorLogin(req);
      const access = await deps.publicAccessStore.getPublicAccess();
      const slot = String(req.body?.slot || '');
      const entitlements = publicEntitlements(access, visitorId);
      const authorized = slot === 'reference'
        ? entitlements.image === true || entitlements.video === true
        : entitlements.swap === true;
      if (!authorized) return res.status(403).json({ error: 'รหัสเชิญนี้ยังไม่ได้รับสิทธิ์ใช้โหมดที่เลือก' });
      const swapConfig = access.config?.modes?.swap;
      const imageConfig = access.config?.modes?.image;
      const videoConfig = access.config?.modes?.video;
      const referenceReady = !!(imageConfig?.providerId && imageConfig?.model) || !!(videoConfig?.providerId && videoConfig?.model);
      const swapReady = !!(swapConfig?.providerId && swapConfig?.model);
      if (slot === 'reference' ? !referenceReady : !swapReady) {
        return res.status(503).json({ error: slot === 'reference' ? 'ยังไม่ได้ตั้งค่าโมเดลภาพหรือวิดีโอ' : 'ยังไม่ได้ตั้งค่าโมเดลสลับหน้า' });
      }
      const requestedNsfw = req.body?.nsfwAllowed === true && entitlements.nsfw === true && slot === 'reference';
      const moderationProvider = requestedNsfw ? null : await publicModerationProvider(access);
      const uploaded = await studio.upload(login, req.body || {}, {
        public: true, visitorId, settingsLogin: deps.publicSettingsLogin || req.login,
        nsfwAllowed: requestedNsfw, provider: moderationProvider
      });
      res.set('Cache-Control', 'no-store').status(201).json(uploaded);
    } catch (e) { fail(res, e); }
  });
  app.get('/api/public/studio/media/:id', async (req, res) => {
    try {
      const login = visitorLogin(req);
      const media = studio.media(login, req.params.id);
      if (!media || !media.isPublic) return res.status(404).json({ error: 'ไม่พบไฟล์หรือภาพหมดอายุแล้ว' });
      const entitlements = publicEntitlements(await deps.publicAccessStore.getPublicAccess(), req.publicVisitorId);
      const permissionGranted = media.permission === 'reference'
        ? entitlements.image === true || entitlements.video === true
        : media.permission === 'image' || media.permission === 'video' || media.permission === 'swap'
          ? entitlements[media.permission] === true
          : false;
      if (!permissionGranted) return res.status(403).json({ error: 'สิทธิ์ใช้โหมดนี้หมดอายุหรือถูกเพิกถอน' });
      if (media.nsfwRestricted && !entitlements.nsfw) {
        return res.status(403).json({ error: 'สิทธิ์ผู้ใหญ่หมดอายุหรือถูกเพิกถอน' });
      }
      res.set({
        'Content-Type': media.mime, 'Cache-Control': 'private, no-store, max-age=0',
        'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox"
      });
      if(isWorker) afterMediaResponse(()=>studio.mediaDelivered(login, req.publicVisitorId, req.params.id));
      else res.once('finish', () => {
        if (res.statusCode < 400) studio.mediaDelivered(login, req.publicVisitorId, req.params.id).catch(() => {});
      });
      if (req.query.download === '1') res.attachment(`studio-${req.params.id.slice(0, 8)}.${MEDIA_EXT[media.mime]}`);
      res.sendFile(path.resolve(media.file), { dotfiles: 'allow', headers: {} });
    } catch (e) { fail(res, e); }
  });
  return studio;
}
