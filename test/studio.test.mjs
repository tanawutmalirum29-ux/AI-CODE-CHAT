import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStudio } from '../studio.js';
import { classifyMediaModel, mediaModelsOf, pickStudioModel, openaiImageSize, openaiVideoSize, normalizeAspect, normalizeCustomSize, sniffMedia, STUDIO_LIMITS } from '../public/studio-utils.mjs';
import { createPublicAccessState, createPublicInvite, redeemPublicInvite } from '../public-access.mjs';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42'), Buffer.alloc(32, 2)]);
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function setup(handler, type = 'openai') {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-'));
  const calls = [];
  const fetchImpl = async (url, init = {}) => { calls.push({ url: String(url), init }); return handler(String(url), init, calls); };
  const studio = createStudio({
    dataDir, fetchImpl, allowPrivate: false, pollMs: 5,
    loadSettings: async () => ({ providers: [] }),
    resolveProvider: (p) => ({ type, base: type === 'gemini' ? 'https://generativelanguage.googleapis.com/v1beta' : type === 'facefusion' ? 'https://api.example.com' : 'https://api.example.com/v1', key: 'sk-test-secret-key', model: p.model }),
    assertPublic: async () => {}
  });
  return { studio, calls, dataDir };
}
const waitDone = async (studio, login, id) => {
  for (let i = 0; i < 200; i++) { const it = studio.list(login).find(x => x.id === id); if (it && it.status !== 'running') return it; await new Promise(r => setTimeout(r, 10)); }
  throw new Error('job did not finish');
};

test('model classification separates image and video models from chat models', () => {
  assert.equal(classifyMediaModel('gpt-image-1'), 'image');
  assert.equal(classifyMediaModel('models/gemini-2.5-flash-image'), 'image');
  assert.equal(classifyMediaModel('imagen-4.0-generate-001'), 'image');
  assert.equal(classifyMediaModel('qwen-rapid-aio-nsfw-v23'), 'image');
  assert.equal(classifyMediaModel('sora-2'), 'video');
  assert.equal(classifyMediaModel('veo-3.0-fast-generate-001'), 'video');
  assert.equal(classifyMediaModel('claude-sonnet-5-5'), 'chat');
  assert.equal(classifyMediaModel('qwen3-coder'), 'chat');
  assert.equal(classifyMediaModel('vendor-mystery-thing'), 'other');
  assert.deepEqual(mediaModelsOf('video', ['sora-2', 'gpt-image-1', 'sora-2']), ['sora-2']);
  assert.equal(pickStudioModel('image', ['imagen-4', 'gpt-image-1']), 'gpt-image-1');
  assert.equal(pickStudioModel('image', ['dreamshaper-xl', 'qwen-rapid-aio-nsfw-v23']), 'qwen-rapid-aio-nsfw-v23');
  assert.equal(pickStudioModel('video', ['veo-3.0-generate-001', 'veo-3.0-fast-generate-001']), 'veo-3.0-fast-generate-001');
});


test('metadata > per-provider override > regex; unknown models remain selectable in Other', () => {
  const metadata = { id: 'future-vid-model', kind: 'image', modalities: ['video'] };
  assert.equal(classifyMediaModel(metadata, { 'future-vid-model': 'video' }), 'image', 'metadata has first priority');
  assert.equal(classifyMediaModel({ id: 'my-engine' }, { 'my-engine': 'video' }), 'video', 'provider override beats heuristics');
  assert.equal(classifyMediaModel({ id: 'future-flux-v2' }, { 'future-flux-v2': 'video' }), 'video', 'override beats fallback model-name regex');
  assert.equal(classifyMediaModel({ id: 'future-model-a' }), 'other');
  assert.equal(classifyMediaModel({ id: 'text-gen-x', modality: 'text' }), 'chat');
  assert.equal(classifyMediaModel({ id: 'embedding-x', capabilities: ['embedding'] }), 'other');
  assert.equal(classifyMediaModel({ id: 'undocumented-a', capabilities: ['audio'] }), 'other');
  assert.equal(classifyMediaModel('text-embedding-3-large'), 'other');
  assert.equal(classifyMediaModel('whisper-large-v3'), 'other');
  for (const id of ['sd3-medium', 'sd15-pruned', 'sdxl-base', 'flux-dev']) assert.equal(classifyMediaModel(id), 'image', id);
  for (const id of ['wan2.2', 'ltx-video', 'hunyuan-video', 'cogvideo', 'mochi-1', 'animatediff', 'svd']) assert.equal(classifyMediaModel(id), 'video', id);
  assert.deepEqual(mediaModelsOf('other', ['known-unknown-a', 'flux-dev', 'wan2.2']), ['known-unknown-a']);
});

test('size helpers map aspect ratios safely', () => {
  assert.equal(normalizeAspect('bogus'), 'auto');
  assert.equal(openaiImageSize('auto', 'gpt-image-1'), '');
  assert.equal(openaiImageSize('16:9', 'gpt-image-1'), '1536x1024');
  assert.equal(openaiImageSize('16:9', 'dall-e-3'), '1792x1024');
  assert.equal(openaiImageSize('9:16', 'gpt-image-1'), '1024x1536');
  assert.equal(openaiImageSize('16:9', 'qwen-rapid-aio-nsfw-v23'), '1536x864');
  assert.equal(openaiImageSize('9:16', 'qwen-rapid-aio-nsfw-v23'), '864x1536');
  assert.equal(openaiImageSize('auto', 'qwen-rapid-aio-nsfw-v23'), '');
  assert.equal(openaiVideoSize('9:16'), '720x1280');
  assert.equal(openaiVideoSize('auto'), '');
  assert.equal(openaiVideoSize('1:1'), '1024x1024');
  assert.equal(normalizeCustomSize('2048 x 1024'), '2048x1024');
  assert.equal(normalizeCustomSize('8192x8192'), '');
  assert.equal(normalizeCustomSize('1024x1024', 500000), '');
  assert.equal(sniffMedia(PNG), 'image/png');
  assert.equal(sniffMedia(MP4), 'video/mp4');
  assert.equal(sniffMedia(Buffer.from('<script>alert(1)</script>')), null);
});

test('upload accepts real images only and stores per-user', () => {
  const { studio } = setup(() => json({}));
  const ok = studio.upload('u1', { name: 'a.png', data: 'data:image/png;base64,' + PNG.toString('base64') });
  assert.match(ok.id, /^[0-9a-f-]{36}$/);
  assert.ok(studio.media('u1', ok.id));
  assert.equal(studio.media('u2', ok.id), null, 'another user must not read the file');
  assert.throws(() => studio.upload('u1', { name: 'x.png', data: Buffer.from('<html>').toString('base64') }), /PNG, JPG, WebP/);
  assert.throws(() => studio.upload('u1', { name: 'x.png', data: Buffer.from(MP4).toString('base64') }), /PNG, JPG, WebP/);
  assert.equal(studio.media('u1', '../../etc/passwd'), null);
});

test('admin uploads allow larger images and do not prune at the public upload-count cap', () => {
  const { studio } = setup(() => json({}));
  const largePng = Buffer.concat([PNG, Buffer.alloc(STUDIO_LIMITS.maxUploadBytes + 1)]);
  const large = studio.upload('admin', { name: 'large.png', data: largePng.toString('base64') });
  assert.ok(studio.media('admin', large.id), 'admin accepts an image just above the public 12 MB cap');
  let first = large;
  for (let i = 0; i < STUDIO_LIMITS.maxUploadsPerUser; i++) {
    studio.upload('admin', { name: `reference-${i}.png`, data: PNG.toString('base64') });
  }
  assert.ok(studio.media('admin', first.id), 'admin uploads are not pruned when the public count cap is crossed');
});

test('Video uploads validate the bytes independently of the attachment slot', () => {
  const { studio } = setup(() => json({}));
  const video = studio.upload('u1', { name: 'target.mp4', slot: 'target', data: MP4.toString('base64') });
  assert.equal(video.mime, 'video/mp4');
  assert.equal(studio.media('u1', video.id).mime, 'video/mp4');
  for (const slot of ['face','chat','reference','mask']) {
    assert.equal(studio.upload('u1',{name:'clip.mp4',slot,data:MP4}).mime,'video/mp4');
    assert.throws(()=>studio.upload('u1',{name:'clip.mp4',slot,mime:'video/mp4',data:PNG}),{status:415});
  }
});

test('ephemeral Manga jobs stay out of Studio history and survive ordinary history cleanup until finalized', async () => {
  const { studio } = setup(() => json({ data: [{ b64_json: PNG.toString('base64') }] }));
  const completed = new Promise(resolve => {
    // The completion callback runs after the adapter result is persisted.
    studio.generate('manga-admin', { kind: 'image', prompt: 'manga scene', model: 'gpt-image-1', provider: {} }, {
      ephemeral: true, onSettled: resolve
    }).then(item => {
      assert.equal(studio.list('manga-admin').some(row => row.id === item.id), false);
      assert.throws(() => studio.remove('manga-admin', item.id), /Manga Studio/);
      assert.equal(studio.removeAll('manga-admin').removed, 0);
    }).catch(error => resolve({ error }));
  });
  const { item } = await completed;
  assert.equal(item.status, 'done');
  assert.equal(studio.list('manga-admin').length, 0);
  assert.ok(studio.media('manga-admin', item.outputs[0].id), 'temporary result remains available to the Manga copy callback');
  assert.equal(studio.finalizeMangaJob('manga-admin', item.id), true);
  assert.equal(studio.media('manga-admin', item.outputs[0].id), null, 'finalization removes only temporary Studio media');
  assert.equal(studio.finalizeMangaJob('manga-admin', item.id), false);
});

test('OpenAI-compatible image generation without references uses /images/generations', async () => {
  const { studio, calls } = setup(() => json({ data: [{ b64_json: PNG.toString('base64') }] }));
  const item = await studio.generate('u1', { kind: 'image', prompt: 'แมวใส่หมวก', model: 'gpt-image-1', aspect: '16:9', n: 1, provider: { name: 'X' } });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.status, 'done');
  assert.equal(done.outputs.length, 1);
  assert.match(calls[0].url, /\/images\/generations$/);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.size, '1536x1024');
  assert.equal(body.model, 'gpt-image-1');
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test-secret-key');
  assert.ok(studio.media('u1', done.outputs[0].id));
});

test('OpenAI-compatible image output accepts URL results as well as b64_json', async () => {
  const { studio, calls } = setup(url => url.endsWith('/images/generations')
    ? json({ data: [{ url: 'https://cdn.example.test/generated.png' }] })
    : new Response(PNG, { headers: { 'content-type': 'image/png' } }));
  const item = await studio.generate('u1', { kind: 'image', prompt: 'url image', model: 'image-provider-x', provider: {} });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.status, 'done');
  assert.equal(done.outputs[0].mime, 'image/png');
  assert.ok(calls.some(call => call.url === 'https://cdn.example.test/generated.png'));
});

test('OpenAI-compatible video accepts an immediate MP4 response without polling and sends only supplied parameters', async () => {
  const { studio, calls } = setup(url => url.endsWith('/videos')
    ? new Response(MP4, { headers: { 'content-type': 'video/mp4' } })
    : json({ error: 'unexpected poll' }, 500));
  const item = await studio.generate('u1', { kind: 'video', prompt: 'small landscape', model: 'video-any', aspect: '16:9', seconds: 7, steps: 24, cfg: 5.5, seed: 17, negative: 'blur', provider: {} });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.status, 'done');
  assert.equal(done.outputs[0].mime, 'video/mp4');
  assert.equal(calls.length, 1, 'immediate provider response must not poll');
  const form = calls[0].init.body;
  assert.equal(form.get('model'), 'video-any');
  assert.equal(form.get('size'), '1280x720');
  assert.equal(form.get('seconds'), '7');
  assert.equal(form.get('steps'), '24');
  assert.equal(form.get('cfg_scale'), '5.5');
  assert.equal(form.get('seed'), '17');
  assert.equal(form.get('negative_prompt'), 'blur');
  assert.equal(form.get('strength'), null);
});

test('OpenAI-compatible video accepts a direct URL in a JSON response', async () => {
  const { studio, calls } = setup(url => url.endsWith('/videos')
    ? json({ data: [{ url: 'https://cdn.example.test/video.mp4' }] })
    : new Response(MP4, { headers: { 'content-type': 'video/mp4' } }));
  const item = await studio.generate('u1', { kind: 'video', prompt: 'clip', model: 'direct-video', provider: {} });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.status, 'done');
  assert.equal(done.outputs[0].mime, 'video/mp4');
  assert.ok(calls.some(call => call.url === 'https://cdn.example.test/video.mp4'));
});

test('video polling only displays actual numeric progress, never null as zero percent', async () => {
  let polls = 0;
  const messages = [];
  const { studio } = setup(url => {
    if (url.endsWith('/videos')) return json({ id: 'video-job', status: 'queued' });
    if (url.endsWith('/content')) return new Response(MP4, { headers: { 'content-type': 'video/mp4' } });
    polls++;
    if (polls > 1) messages.push(studio.list('u1')[0].statusText);
    return json({ status: polls === 4 ? 'completed' : 'processing', progress: [null, '12', 42][polls - 1] });
  });
  try {
    const item = await studio.generate('u1', { kind: 'video', prompt: 'clip', model: 'video-any', provider: {} });
    const done = await waitDone(studio, 'u1', item.id);
    assert.equal(done.status, 'done');
    assert.deepEqual(messages, ['กำลังเจนวิดีโอ', 'กำลังเจนวิดีโอ', 'กำลังเจนวิดีโอ 42%']);
  } finally { studio.close(); }
});

test('reference images switch to /images/edits multipart', async () => {
  const { studio, calls } = setup(() => json({ data: [{ b64_json: PNG.toString('base64') }] }));
  const up = studio.upload('u1', { name: 'ref.png', data: PNG.toString('base64') });
  const item = await studio.generate('u1', { kind: 'image', prompt: 'เปลี่ยนพื้นหลัง', model: 'gpt-image-1', refIds: [up.id], provider: {} });
  await waitDone(studio, 'u1', item.id);
  assert.match(calls[0].url, /\/images\/edits$/);
  assert.ok(calls[0].init.body instanceof FormData);
  assert.equal(calls[0].init.body.get('prompt'), 'เปลี่ยนพื้นหลัง');
  assert.ok(calls[0].init.body.get('image'));
});

test('gateway without /images falls back to chat/completions with modalities', async () => {
  const dataUrl = 'data:image/png;base64,' + PNG.toString('base64');
  const { studio, calls } = setup(url => url.endsWith('/images/generations') ? json({ error: 'nf' }, 404) : json({ choices: [{ message: { images: [{ image_url: { url: dataUrl } }] } }] }));
  const item = await studio.generate('u1', { kind: 'image', prompt: 'x', model: 'some-image-model', provider: {} });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.status, 'done');
  assert.match(calls[1].url, /\/chat\/completions$/);
  assert.deepEqual(JSON.parse(calls[1].init.body).modalities, ['image', 'text']);
});

test('Gemini image model sends reference as inlineData and reads inlineData result', async () => {
  const { studio, calls } = setup(() => json({ candidates: [{ content: { parts: [{ text: 'ok' }, { inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } }] } }] }), 'gemini');
  const up = studio.upload('u1', { name: 'ref.png', data: PNG.toString('base64') });
  const item = await studio.generate('u1', { kind: 'image', prompt: 'p', model: 'gemini-2.5-flash-image', refIds: [up.id], aspect: '1:1', provider: {} });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.status, 'done');
  assert.match(calls[0].url, /models\/gemini-2\.5-flash-image:generateContent$/);
  assert.equal(calls[0].init.headers['x-goog-api-key'], 'sk-test-secret-key');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.contents[0].parts[1].inlineData.mimeType, 'image/png');
  assert.equal(body.generationConfig.imageConfig.aspectRatio, '1:1');
});

test('Veo video: submit, poll, download with key only on same host', async () => {
  let polls = 0;
  const { studio, calls } = setup(async (url) => {
    if (url.endsWith(':predictLongRunning')) return json({ name: 'operations/abc' });
    if (url.endsWith('/operations/abc')) { polls++; return json({ name: 'operations/abc', done: polls >= 2, response: { generateVideoResponse: { generatedSamples: [{ video: { uri: 'https://generativelanguage.googleapis.com/v1beta/files/v1:download?alt=media' } }] } } }); }
    if (url.includes('/files/')) return new Response(MP4, { status: 200, headers: { 'content-length': String(MP4.length) } });
    return json({}, 500);
  }, 'gemini');
  const item = await studio.generate('u1', { kind: 'video', prompt: 'ทะเลตอนเย็น', model: 'veo-3.0-fast-generate-001', aspect: '9:16', provider: {} });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.outputs[0].mime, 'video/mp4');
  assert.equal(JSON.parse(calls[0].init.body).parameters.aspectRatio, '9:16');
  assert.ok(polls >= 1);
});

test('provider errors are surfaced and the API key never leaks', async () => {
  const { studio } = setup(() => new Response('bad key sk-test-secret-key rejected', { status: 401 }));
  const item = await studio.generate('u1', { kind: 'image', prompt: 'x', model: 'gpt-image-1', provider: {} });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.status, 'error');
  assert.match(done.error, /401/);
  assert.ok(!done.error.includes('sk-test-secret-key'));
});

test('non-media provider output is rejected', async () => {
  const { studio } = setup(() => json({ data: [{ b64_json: Buffer.from('<html>evil</html>').toString('base64') }] }));
  const item = await studio.generate('u1', { kind: 'image', prompt: 'x', model: 'gpt-image-1', provider: {} });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.status, 'error');
});

test('validation: empty prompt, missing model, anthropic, foreign reference, running limit, delete', async () => {
  const { studio } = setup(() => new Promise(() => {})); // งานค้างตลอด
  await assert.rejects(studio.generate('u1', { kind: 'image', prompt: '  ', model: 'm', provider: {} }), /พิมพ์/);
  await assert.rejects(studio.generate('u1', { kind: 'image', prompt: 'x', model: '', provider: {} }), /โมเดล/);
  const other = studio.upload('u2', { name: 'r.png', data: PNG.toString('base64') });
  await assert.rejects(studio.generate('u1', { kind: 'image', prompt: 'x', model: 'm', refIds: [other.id], provider: {} }), /ไม่พบภาพอ้างอิง/);
  const first = await studio.generate('u1', { kind: 'image', prompt: 'a', model: 'm', provider: {} });
  await studio.generate('u1', { kind: 'image', prompt: 'b', model: 'm', provider: {} });
  await studio.generate('u1', { kind: 'image', prompt: 'c', model: 'm', provider: {} });
  await assert.rejects(studio.generate('u1', { kind: 'image', prompt: 'd', model: 'm', provider: {} }), /กำลังรัน/);
  assert.throws(() => studio.remove('u1', first.id), /กำลังรันอยู่/);
});

test('anthropic providers are refused for media generation', async () => {
  const { studio } = setup(() => json({}), 'anthropic');
  await assert.rejects(studio.generate('u1', { kind: 'image', prompt: 'x', model: 'm', provider: {} }), /Anthropic/);
});

test('delete removes item and its output files', async () => {
  const { studio, dataDir } = setup(() => json({ data: [{ b64_json: PNG.toString('base64') }] }));
  const item = await studio.generate('u1', { kind: 'image', prompt: 'x', model: 'gpt-image-1', provider: {} });
  const done = await waitDone(studio, 'u1', item.id);
  const file = studio.media('u1', done.outputs[0].id).file;
  assert.ok(fs.existsSync(file));
  studio.remove('u1', item.id);
  assert.ok(!fs.existsSync(file));
  assert.equal(studio.list('u1').length, 0);
  assert.ok(fs.existsSync(path.join(dataDir, 'studio')));
});

test('routes: upload/items/media/generate/delete work through the express handlers', async () => {
  const { registerStudioRoutes } = await import('../studio.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-routes-'));
  const routes = {};
  const app = ['get', 'post', 'delete'].reduce((a, m) => (a[m] = (p, h) => { routes[m.toUpperCase() + ' ' + p] = h; }, a), {});
  registerStudioRoutes(app, {
    dataDir, allowPrivate: false, pollMs: 5,
    fetchImpl: async () => json({ data: [{ b64_json: PNG.toString('base64') }] }),
    loadSettings: async () => ({ providers: [] }),
    resolveProvider: p => ({ type: 'openai', base: 'https://api.example.com/v1', key: 'sk-route-test-key', model: p.model }),
    assertPublic: async () => {}
  });
  const call = (key, req) => new Promise(resolve => {
    const res = { code: 200, headers: {}, set(h, v) { Object.assign(this.headers, typeof h === 'string' ? { [h]: v } : h); return this; }, status(c) { this.code = c; return this; }, json(b) { resolve({ code: this.code, body: b, headers: this.headers }); return this; }, attachment() { return this; }, sendFile(f) { resolve({ code: 200, file: f, headers: this.headers }); } };
    Promise.resolve(routes[key]({ login: 'guest_1', body: {}, params: {}, query: {}, ...req }, res)).catch(e => resolve({ error: e }));
  });
  const up = await call('POST /api/studio/upload', { body: { name: 'a.png', data: PNG.toString('base64') } });
  assert.equal(up.code, 200);
  const bad = await call('POST /api/studio/upload', { body: { name: 'a.png', data: Buffer.from('nope-nope-nope').toString('base64') } });
  assert.equal(bad.code, 400);
  const gen = await call('POST /api/studio/generate', { body: { kind: 'image', prompt: 'x', model: 'gpt-image-1', refIds: [up.body.id], provider: {} } });
  assert.equal(gen.code, 200);
  await new Promise(r => setTimeout(r, 60));
  const list = await call('GET /api/studio/items', {});
  assert.equal(list.body.items[0].status, 'done');
  const media = await call('GET /api/studio/media/:id', { params: { id: list.body.items[0].outputs[0].id } });
  assert.equal(media.headers['Content-Type'], 'image/png');
  assert.equal(media.headers['X-Content-Type-Options'], 'nosniff');
  const stranger = await call('GET /api/studio/media/:id', { login: 'guest_2', params: { id: list.body.items[0].outputs[0].id } });
  assert.equal(stranger.code, 404);
  const del = await call('DELETE /api/studio/items/:id', { params: { id: list.body.items[0].id } });
  assert.equal(del.body.ok, true);
});

test('public image generation and media access require active mode rights and moderation', async () => {
  const { registerStudioRoutes } = await import('../studio.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-studio-route-'));
  const routes = {};
  const app = ['get', 'post', 'delete'].reduce((a, method) => (a[method] = (url, handler) => { routes[method.toUpperCase() + ' ' + url] = handler; }, a), {});
  let publicState = createPublicAccessState();
  publicState.config = {
    enabled: true, moderationProviderId: 'missing-scanner',
    modes: { image: { providerId: 'generator', model: 'gpt-image-1' }, video: {}, swap: {} }
  };
  // ผู้ใช้ทั่วไปเริ่มที่ 0 เครดิต: visitor-1 ได้เครดิตจากรหัสเชิญของแอดมิน
  createPublicInvite(publicState, {
    id: 'credit-invite', codeHash: 'd'.repeat(43), dailyBonusCredits: 15,
    permissions: { image: true }, durationMs: 3_600_000, redeemUntil: Date.now() + 60_000
  });
  redeemPublicInvite(publicState, { visitorId: 'visitor-1', codeHash: 'd'.repeat(43) });
  let moderationCalls = 0;
  const generationCalls = [];
  registerStudioRoutes(app, {
    dataDir, allowPrivate: false, publicSettingsLogin: 'admin',
    publicAccessStore: {
      getPublicAccess: async () => structuredClone(publicState),
      updatePublicAccess: async mutate => mutate(publicState)
    },
    moderatePublicOutput: async () => { moderationCalls++; return { allowed: true }; },
    loadSettings: async () => ({ providers: [
      { id: 'generator', name: 'Generator', type: 'openai', model: 'gpt-image-1', apiKey: 'generator-test-key' }
    ] }),
    resolveProvider: p => ({ ...p, base: `https://${p.id}.example/v1`, key: p.apiKey }),
    fetchImpl: async (url, init = {}) => {
      generationCalls.push({ url: String(url), init });
      return json({ data: [{ b64_json: PNG.toString('base64') }] });
    },
    assertPublic: async () => {}
  });
  const call = (key, req) => new Promise(resolve => {
    const res = {
      code: 200, headers: {},
      set(h, v) { Object.assign(this.headers, typeof h === 'string' ? { [h]: v } : h); return this; },
      status(c) { this.code = c; return this; },
      json(body) { resolve({ code: this.code, body, headers: this.headers }); return this; },
      once() { return this; },
      attachment() { return this; },
      sendFile(file) { resolve({ code: 200, file, headers: this.headers }); }
    };
    Promise.resolve(routes[key]({ body: {}, params: {}, query: {}, ...req }, res)).catch(error => resolve({ error }));
  });
  const upload = await call('POST /api/public/studio/upload', {
    publicVisitorId: 'visitor-1', body: { name: 'reference.png', slot: 'reference', data: PNG.toString('base64') }
  });
  assert.equal(upload.code, 201);
  assert.equal(moderationCalls, 1);
  const generation = await call('POST /api/public/studio/generate', {
    publicVisitorId: 'visitor-1',
    body: { kind: 'image', prompt: 'edit using the reference', refIds: [upload.body.id] }
  });
  assert.equal(generation.code, 200);
  let item;
  for (let i = 0; i < 100; i++) {
    const items = await call('GET /api/public/studio/items', { publicVisitorId: 'visitor-1' });
    item = items.body.items.find(row => row.id === generation.body.item.id);
    if (item?.status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(item.status, 'done', item.error);
  assert.equal(generationCalls.length, 1);
  assert.match(generationCalls[0].url, /\/images\/edits$/);
  assert.ok(generationCalls[0].init.body instanceof FormData);
  assert.equal(moderationCalls, 2);
  const visibleToOwner = await call('GET /api/public/studio/media/:id', {
    publicVisitorId: 'visitor-1', params: { id: item.outputs[0].id }
  });
  assert.equal(visibleToOwner.code, 200);
  const hiddenFromOtherVisitor = await call('GET /api/public/studio/media/:id', {
    publicVisitorId: 'visitor-2', params: { id: item.outputs[0].id }
  });
  assert.equal(hiddenFromOtherVisitor.code, 404);
  publicState.visitors['visitor-1'].grants['credit-invite'].permissions.image = false;
  const revokedOutput = await call('GET /api/public/studio/media/:id', {
    publicVisitorId: 'visitor-1', params: { id: item.outputs[0].id }
  });
  assert.equal(revokedOutput.code, 403);
  const revokedUpload = await call('GET /api/public/studio/media/:id', {
    publicVisitorId: 'visitor-1', params: { id: upload.body.id }
  });
  assert.equal(revokedUpload.code, 403);
});

// ---------- v1.30: โหมดสลับหน้า ----------
import { swapProfileFor, swapModelsOf, buildSwapPrompt, isSwapOnlyType } from '../public/studio-utils.mjs';
const PNG2 = Buffer.concat([PNG, Buffer.alloc(8, 9)]);
const upTwo = studio => [studio.upload('u1', { name: 'face.png', data: PNG.toString('base64') }), studio.upload('u1', { name: 'target.png', data: PNG2.toString('base64') })];
const png = () => new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });

test('swap helpers: field profiles, model lists and prompt', () => {
  assert.deepEqual(swapProfileFor('replicate', 'codeplugtech/face-swap'), { target: 'input_image', face: 'swap_image' });
  assert.deepEqual(swapProfileFor('replicate', 'codeplugtech/face-swap:278a81e7ebb22db98bcba54de985d22cc1abeead2754eb1f2af717247be69b34'), { target: 'input_image', face: 'swap_image' });
  assert.deepEqual(swapProfileFor('fal', 'fal-ai/face-swap'), { target: 'base_image_url', face: 'swap_image_url' });
  assert.deepEqual(swapProfileFor('fal', 'half-moon-ai/ai-face-swap/faceswapimage'), { target: 'target_image_url', face: 'source_face_url' });
  assert.ok(swapModelsOf('replicate', []).includes('codeplugtech/face-swap'));
  assert.deepEqual(swapModelsOf('openai', ['gpt-image-1', 'gpt-5']), ['gpt-image-1']);
  assert.ok(isSwapOnlyType('fal') && isSwapOnlyType('replicate') && !isSwapOnlyType('openai'));
  assert.match(buildSwapPrompt('keep hair'), /FIRST image[\s\S]*keep hair/);
});

test('swap requires consent, two different images and a model', async () => {
  const { studio } = setup(() => json({}), 'replicate');
  const [face, target] = upTwo(studio);
  const base = { kind: 'swap', model: 'codeplugtech/face-swap', faceId: face.id, targetId: target.id, provider: {} };
  await assert.rejects(() => studio.generate('u1', base), /ยืนยัน/);
  await assert.rejects(() => studio.generate('u1', { ...base, consent: true, targetId: face.id }), /คนละภาพ/);
  await assert.rejects(() => studio.generate('u1', { ...base, consent: true, targetId: '' }), /ภาพเป้าหมาย/);
  await assert.rejects(() => studio.generate('u1', { ...base, consent: true, model: '' }), /โมเดล/);
});

test('FaceFusion Cloud GPU swap sends source face and image target to the worker', async () => {
  const { studio, calls } = setup((url, init) => {
    assert.equal(url, 'https://api.example.com/v1/swap');
    assert.equal(init.method, 'POST');
    return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(PNG.length) } });
  }, 'facefusion');
  const face = studio.upload('u1', { name: 'face.png', slot: 'face', data: PNG.toString('base64') });
  const target = studio.upload('u1', { name: 'target.png', slot: 'target', data: PNG.toString('base64') });
  const item = await studio.generate('u1', { kind: 'swap', model: 'hyperswap_1a_256', faceId: face.id, targetId: target.id, consent: true, provider: { name: 'FaceFusion Cloud' } });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(done.refMimes, ['image/png', 'image/png']);
  assert.equal(done.outputs[0].mime, 'image/png');
  const fd = calls[0].init.body;
  assert.ok(fd instanceof FormData);
  assert.ok(fd.get('source_face'));
  assert.ok(fd.get('target_media'));
  assert.equal(fd.get('face_swapper_model'), 'hyperswap_1a_256');
  assert.equal(fd.get('face_selector_mode'), 'reference');
  assert.equal(calls[0].init.headers['x-api-key'], 'sk-test-secret-key');
});

test('FaceFusion Cloud GPU swap accepts a video target and preserves the video output', async () => {
  const { studio, calls } = setup((url, init) => new Response(MP4, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(MP4.length) } }), 'facefusion');
  const face = studio.upload('u1', { name: 'face.png', slot: 'face', data: PNG.toString('base64') });
  const target = studio.upload('u1', { name: 'target.mp4', slot: 'target', data: MP4.toString('base64') });
  const item = await studio.generate('u1', { kind: 'swap', model: 'inswapper_128', faceId: face.id, targetId: target.id, consent: true, provider: { name: 'FaceFusion Cloud' } });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(done.refMimes, ['image/png', 'video/mp4']);
  assert.equal(done.outputs[0].mime, 'video/mp4');
  assert.equal(calls[0].init.body.get('target_media').type, 'video/mp4');
});

test('Replicate swap: resolves latest version, sends target/face fields, polls and downloads', async () => {
  const { studio, calls } = setup((url, init) => {
    if (url.endsWith('/models/codeplugtech/face-swap')) return json({ latest_version: { id: 'a'.repeat(64) } });
    if (url.endsWith('/predictions') && init.method === 'POST') return json({ id: 'p1', status: 'processing', urls: { get: 'https://api.example.com/v1/predictions/p1' } });
    if (url.endsWith('/predictions/p1')) return json({ id: 'p1', status: 'succeeded', output: 'https://replicate.delivery/out.png' });
    if (url === 'https://replicate.delivery/out.png') return png();
    return json({ error: 'unexpected ' + url }, 500);
  }, 'replicate');
  const [face, target] = upTwo(studio);
  const item = await studio.generate('u1', { kind: 'swap', model: 'codeplugtech/face-swap', faceId: face.id, targetId: target.id, consent: true, provider: { name: 'Replicate' } });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.kind, 'swap');
  assert.deepEqual(done.refIds, [face.id, target.id]);
  const create = calls.find(c => c.url.endsWith('/predictions') && c.init.method === 'POST');
  const body = JSON.parse(create.init.body);
  assert.equal(body.version, 'a'.repeat(64));
  assert.match(body.input.input_image, /^data:image\/png;base64,/);
  assert.match(body.input.swap_image, /^data:image\/png;base64,/);
  assert.notEqual(body.input.input_image, body.input.swap_image, 'target and face must not be mixed up');
  assert.equal(create.init.headers.authorization, 'Bearer sk-test-secret-key');
  assert.ok(studio.media('u1', done.outputs[0].id));
});

test('Replicate swap: failed prediction surfaces the error without leaking the key', async () => {
  const { studio } = setup((url, init) => {
    if (url.includes('/models/')) return json({ latest_version: { id: 'b'.repeat(64) } });
    if (init.method === 'POST') return json({ id: 'p2', status: 'failed', error: 'No face detected sk-test-secret-key' });
    return json({}, 500);
  }, 'replicate');
  const [face, target] = upTwo(studio);
  const item = await studio.generate('u1', { kind: 'swap', model: 'noahgsolomon/face-swap', faceId: face.id, targetId: target.id, consent: true, provider: {} });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.status, 'error');
  assert.match(done.error, /No face detected/);
  assert.ok(!done.error.includes('sk-test-secret-key'));
});

test('Replicate swap rejects malformed model names', async () => {
  const { studio } = setup(() => json({}), 'replicate');
  const [face, target] = upTwo(studio);
  const item = await studio.generate('u1', { kind: 'swap', model: 'not a model!', faceId: face.id, targetId: target.id, consent: true, provider: {} });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.status, 'error');
  assert.match(done.error, /owner\/name/);
});

test('fal swap: queue submit → status → result, uses Key auth and the model-specific fields', async () => {
  let polls = 0;
  const { studio, calls } = setup((url, init) => {
    if (url === 'https://api.example.com/v1/fal-ai/face-swap' && init.method === 'POST') return json({ request_id: 'r1', status_url: 'https://api.example.com/v1/fal-ai/face-swap/requests/r1/status', response_url: 'https://api.example.com/v1/fal-ai/face-swap/requests/r1' });
    if (url.endsWith('/requests/r1/status')) return json({ status: ++polls < 2 ? 'IN_QUEUE' : 'COMPLETED' });
    if (url.endsWith('/requests/r1')) return json({ image: { url: 'https://v3.fal.media/files/out.png' } });
    if (url === 'https://v3.fal.media/files/out.png') return png();
    return json({ error: 'unexpected ' + url }, 500);
  }, 'fal');
  const [face, target] = upTwo(studio);
  const item = await studio.generate('u1', { kind: 'swap', model: 'fal-ai/face-swap', faceId: face.id, targetId: target.id, consent: true, provider: { name: 'fal' } });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.status, 'done', done.error);
  const submit = calls[0], body = JSON.parse(submit.init.body);
  assert.equal(submit.init.headers.authorization, 'Key sk-test-secret-key');
  assert.match(body.base_image_url, /^data:image\/png;base64,/);
  assert.match(body.swap_image_url, /^data:image\/png;base64,/);
  assert.ok(polls >= 2);
});

test('fal swap refuses status/response URLs on a different host (no key exfiltration)', async () => {
  const { studio, calls } = setup((url, init) => {
    if (init.method === 'POST') return json({ request_id: 'r9', status_url: 'https://evil.example.net/s', response_url: 'https://evil.example.net/r' });
    return json({}, 500);
  }, 'fal');
  const [face, target] = upTwo(studio);
  const item = await studio.generate('u1', { kind: 'swap', model: 'fal-ai/face-swap', faceId: face.id, targetId: target.id, consent: true, provider: {} });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.status, 'error');
  assert.ok(!calls.some(c => c.url.includes('evil.example.net')), 'must not call the foreign host with the key');
});

test('generative swap via OpenAI-compatible /images/edits sends face first, target second and a swap prompt', async () => {
  const { studio, calls } = setup(() => json({ data: [{ b64_json: PNG.toString('base64') }] }));
  const [face, target] = upTwo(studio);
  const item = await studio.generate('u1', { kind: 'swap', prompt: 'keep hair', model: 'gpt-image-1', faceId: face.id, targetId: target.id, consent: true, provider: {} });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.status, 'done', done.error);
  assert.match(calls[0].url, /\/images\/edits$/);
  const fd = calls[0].init.body;
  assert.equal(fd.getAll('image[]').length, 2);
  assert.match(fd.get('prompt'), /SECOND image[\s\S]*keep hair/);
});

test('generative swap via Gemini sends both images as inlineData', async () => {
  const { studio, calls } = setup(() => json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } }] } }] }), 'gemini');
  const [face, target] = upTwo(studio);
  const item = await studio.generate('u1', { kind: 'swap', model: 'gemini-2.5-flash-image', faceId: face.id, targetId: target.id, consent: true, provider: {} });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.status, 'done', done.error);
  const parts = JSON.parse(calls[0].init.body).contents[0].parts;
  assert.equal(parts.filter(p => p.inlineData).length, 2);
  assert.match(parts[0].text, /FIRST image/);
});

test('swap-only providers cannot be used for normal image generation', async () => {
  const { studio } = setup(() => json({}), 'fal');
  await assert.rejects(() => studio.generate('u1', { kind: 'image', prompt: 'x', model: 'm', provider: {} }), /เฉพาะโหมดสลับหน้า/);
});

// ---------- v1.32 RunPod / ComfyUI (Phase 1) ----------
import { LOCAL_SD_RE, isLocalSdModel, isLocalQwenModel, isRunPodBase, normalizeGenParams, SDXL_SIZES, STUDIO_GEN_LIMITS } from '../public/studio-utils.mjs';

function setupRunPod(handler, { key = 'rp-image-secret-key' } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-rp-'));
  const calls = [];
  const fetchImpl = async (url, init = {}) => { if (String(url).endsWith('/capabilities')) return json({ error: 'legacy bridge' }, 404); calls.push({ url: String(url), init }); return handler(String(url), init, calls); };
  const studio = createStudio({
    dataDir, fetchImpl, allowPrivate: false, pollMs: 5,
    loadSettings: async () => ({ providers: [] }),
    resolveProvider: p => ({ type: 'openai', base: 'https://abc123-8001.proxy.runpod.net/v1', key, model: p.model }),
    assertPublic: async () => {}
  });
  return { studio, calls };
}

test('RunPod: local SDXL checkpoints are classified as image models and coding models are not', () => {
  for (const id of ['juggernautXL_ragnarokBy.safetensors', 'ponyDiffusionV6XL_v6StartWithThisOne.safetensors', 'dreamshaper_xl', 'sd_xl_base_1.0-sdxl', 'stable-diffusion-xl-base', 'flux1-dev']) {
    assert.equal(classifyMediaModel(id), 'image', id);
  }
  for (const id of ['Qwen/Qwen3-Coder-30B-A3B-Instruct', 'qwen3-coder', 'deepseek-coder-v2', 'llama-3.1-70b', 'gpt-4o']) {
    assert.equal(classifyMediaModel(id), 'chat', id);
  }
  const mixed = ['Qwen/Qwen3-Coder-30B-A3B-Instruct', 'juggernautXL_ragnarokBy.safetensors', 'ponyDiffusionV6XL.safetensors'];
  assert.deepEqual(mediaModelsOf('image', mixed), ['juggernautXL_ragnarokBy.safetensors', 'ponyDiffusionV6XL.safetensors']);
  assert.deepEqual(mediaModelsOf('video', mixed), []);
  assert.ok(isLocalSdModel('Juggernaut-XL') && !isLocalSdModel('gpt-image-1'));
  assert.ok(isLocalQwenModel('qwen-rapid-aio-nsfw-v23') && !isLocalQwenModel('qwen3-coder'));
  assert.ok(LOCAL_SD_RE.test('PonyRealism'));
});

test('RunPod: base detection and SDXL sizes do not change OpenAI/dall-e sizing', () => {
  assert.ok(isRunPodBase('https://abc-8001.proxy.runpod.net/v1'));
  assert.ok(isRunPodBase('https://abc-8188.proxy.runpod.net/v1'));
  assert.ok(isRunPodBase('https://abc-3000.proxy.runpod.net/v1'));
  assert.ok(!isRunPodBase('https://evilrunpod.net.attacker.com/v1'));
  assert.ok(!isRunPodBase('https://api.openai.com/v1'));
  assert.ok(!isRunPodBase('not a url'));
  assert.equal(openaiImageSize('1:1', 'juggernautXL', 'https://abc-8001.proxy.runpod.net/v1'), '1024x1024');
  assert.equal(openaiImageSize('auto', 'juggernautXL', 'https://abc-8001.proxy.runpod.net/v1'), '', 'auto keeps source aspect; Bridge computes the dimensions');
  assert.equal(openaiImageSize('16:9', 'x', 'https://abc-8188.proxy.runpod.net/v1'), '1536x1024');
  assert.equal(openaiImageSize('9:16', 'ponyDiffusionV6XL'), '768x1344');
  // เดิมต้องไม่เปลี่ยน
  assert.equal(openaiImageSize('16:9', 'gpt-image-1'), '1536x1024');
  assert.equal(openaiImageSize('16:9', 'dall-e-3'), '1792x1024');
  assert.equal(openaiImageSize('auto', 'gpt-image-1'), '');
  for (const size of Object.values(SDXL_SIZES)) { const [w, h] = size.split('x').map(Number); assert.ok(w % 8 === 0 && h % 8 === 0 && Math.max(w, h) <= 1344); }
});

test('normalizeGenParams clamps values and drops blanks', () => {
  assert.deepEqual(normalizeGenParams({}), {});
  assert.deepEqual(normalizeGenParams({ steps: '', cfg: '', seed: '', denoise: '', negative: '  ' }), {});
  assert.deepEqual(normalizeGenParams({ steps: '30', cfg: '7.5', seed: '0', denoise: '0.55', negative: ' lowres ' }), { steps: 30, cfg: 7.5, seed: 0, denoise: 0.55, negative: 'lowres' });
  const big = normalizeGenParams({ steps: 9999, cfg: 999, seed: 1e20, denoise: 5, negative: 'x'.repeat(5000) });
  assert.equal(big.steps, STUDIO_GEN_LIMITS.steps.max);
  assert.equal(big.cfg, STUDIO_GEN_LIMITS.cfg.max);
  assert.equal(big.seed, STUDIO_GEN_LIMITS.seedMax);
  assert.equal(big.denoise, 1);
  assert.equal(big.negative.length, STUDIO_GEN_LIMITS.negativeChars);
  assert.deepEqual(normalizeGenParams({ steps: -3, cfg: 0, seed: -1, denoise: 0, steps2: 1 }), {});
  assert.deepEqual(normalizeGenParams({ steps: 'abc', seed: 'NaN' }), {});
});

test('RunPod text-to-image sends SDXL size, negative prompt, steps, cfg and seed to /images/generations', async () => {
  const { studio, calls } = setupRunPod(() => json({ data: [{ b64_json: PNG.toString('base64') }] }));
  const item = await studio.generate('u1', { kind: 'image', prompt: 'portrait', model: 'juggernautXL_ragnarokBy.safetensors', aspect: '16:9', n: 2, negative: 'blurry', steps: 30, cfg: 6, seed: 12345, denoise: 0.7, provider: { name: 'RunPod Image' } });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.status, 'done');
  assert.match(calls[0].url, /^https:\/\/abc123-8001\.proxy\.runpod\.net\/v1\/images\/generations$/);
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body, { model: 'juggernautXL_ragnarokBy.safetensors', prompt: 'portrait', n: 2, size: '1344x768', negative_prompt: 'blurry', steps: 30, cfg_scale: 6, seed: 12345 });
  assert.ok(!('strength' in body), 'denoise applies to image-to-image only');
  assert.equal(done.size, '1344x768');
  assert.deepEqual(done.params, { steps: 30, cfg: 6, seed: 12345, negative: 'blurry', size: '1344x768' });
  assert.equal(done.provider, 'RunPod Image');
});

test('RunPod image-to-image sends strength + extras multipart; inpaint adds mask', async () => {
  const { studio, calls } = setupRunPod(() => json({ data: [{ b64_json: PNG.toString('base64') }] }));
  const src = studio.upload('u1', { name: 'src.png', data: PNG.toString('base64') });
  const mask = studio.upload('u1', { name: 'mask.png', data: PNG.toString('base64') });
  const a = await studio.generate('u1', { kind: 'image', prompt: 'red dress', model: 'ponyDiffusionV6XL', refIds: [src.id], denoise: 0.6, steps: 25, seed: 7, provider: {} });
  const doneA = await waitDone(studio, 'u1', a.id);
  assert.equal(doneA.status, 'done');
  assert.match(calls[0].url, /\/v1\/images\/edits$/);
  const fdA = calls[0].init.body;
  assert.equal(fdA.get('strength'), '0.6');
  assert.equal(fdA.get('steps'), '25');
  assert.equal(fdA.get('seed'), '7');
  assert.equal(fdA.get('size'), null, 'auto must not force local SDXL/Pony to square size');
  assert.equal(fdA.get('mask'), null);
  assert.equal(doneA.params.denoise, 0.6);

  const b = await studio.generate('u1', { kind: 'image', prompt: 'new hat', model: 'ponyDiffusionV6XL', refIds: [src.id], maskId: mask.id, fictionalAdultOnly: true, provider: {} });
  const doneB = await waitDone(studio, 'u1', b.id);
  assert.equal(doneB.status, 'done');
  const fdB = calls[1].init.body;
  assert.ok(fdB.get('mask'), 'mask file is sent');
  assert.ok(fdB.get('image'));
  assert.equal(doneB.maskId, mask.id);
});

test('RunPod Qwen uses server model-card defaults instead of SDXL controls', async () => {
  const { studio, calls } = setupRunPod(() => json({ data: [{ b64_json: PNG.toString('base64') }] }));
  const generated = await studio.generate('u1', {
    kind: 'image', prompt: 'เปลี่ยนสีเสื้อเป็นสีแดง', model: 'qwen-rapid-aio-nsfw-v23',
    aspect: '9:16', steps: 30, cfg: 6, negative: 'blurry', denoise: 0.7, seed: 123,
    provider: { name: 'RunPod Image' },
  });
  const done = await waitDone(studio, 'u1', generated.id);
  assert.equal(done.status, 'done');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    model: 'qwen-rapid-aio-nsfw-v23', prompt: 'เปลี่ยนสีเสื้อเป็นสีแดง', size: '864x1536', seed: 123,
  });
  assert.deepEqual(done.params, { seed: 123, size: '864x1536' });

  const src = studio.upload('u1', { name: 'src.png', data: PNG.toString('base64') });
  const mask = studio.upload('u1', { name: 'mask.png', data: PNG.toString('base64') });
  const edited = await studio.generate('u1', {
    kind: 'image', prompt: 'เปลี่ยนสีเสื้อเป็นสีแดง', model: 'qwen-rapid-aio-nsfw-v23',
    refIds: [src.id], maskId: mask.id, fictionalAdultOnly: true, steps: 30, cfg: 6,
    negative: 'blurry', denoise: 0.7, provider: { name: 'RunPod Image' },
  });
  const editDone = await waitDone(studio, 'u1', edited.id);
  assert.equal(editDone.status, 'done');
  const form = calls[1].init.body;
  assert.equal(form.get('model'), 'qwen-rapid-aio-nsfw-v23');
  assert.equal(form.get('steps'), null);
  assert.equal(form.get('cfg_scale'), null);
  assert.equal(form.get('negative_prompt'), null);
  assert.equal(form.get('strength'), null);
  assert.ok(form.get('image') && form.get('mask'));
  assert.deepEqual(editDone.params, {});
});

test('inpainting needs a source image and a valid mask id', async () => {
  const { studio } = setupRunPod(() => json({ data: [{ b64_json: PNG.toString('base64') }] }));
  const mask = studio.upload('u1', { name: 'mask.png', data: PNG.toString('base64') });
  await assert.rejects(() => studio.generate('u1', { kind: 'image', prompt: 'x', model: 'juggernautXL', maskId: mask.id, provider: {} }), /ภาพต้นฉบับ/);
  const src = studio.upload('u1', { name: 'src.png', data: PNG.toString('base64') });
  await assert.rejects(() => studio.generate('u1', { kind: 'image', prompt: 'x', model: 'juggernautXL', refIds: [src.id], maskId: mask.id, provider: {} }), /ตัวละครสมมติที่เป็นผู้ใหญ่/);
  await assert.rejects(() => studio.generate('u1', { kind: 'image', prompt: 'x', model: 'juggernautXL', refIds: [src.id], maskId: '../../etc/passwd', provider: {} }), /รหัสภาพอ้างอิงไม่ถูกต้อง/);
  const foreign = studio.upload('u2', { name: 'm.png', data: PNG.toString('base64') });
  await assert.rejects(() => studio.generate('u1', { kind: 'image', prompt: 'x', model: 'juggernautXL', refIds: [src.id], maskId: foreign.id, provider: {} }), /ไม่พบภาพอ้างอิง/);
});

test('providers without advanced params get exactly the old request (no regression)', async () => {
  const { studio, calls } = setup(() => json({ data: [{ b64_json: PNG.toString('base64') }] }));
  const item = await studio.generate('u1', { kind: 'image', prompt: 'cat', model: 'gpt-image-1', aspect: '1:1', provider: {} });
  await waitDone(studio, 'u1', item.id);
  assert.deepEqual(JSON.parse(calls[0].init.body), { model: 'gpt-image-1', prompt: 'cat', size: '1024x1024' });
});

test('RunPod errors never leak the API key to the item', async () => {
  const { studio } = setupRunPod(() => json({ error: { message: 'bad key rp-image-secret-key' } }, 401));
  const item = await studio.generate('u1', { kind: 'image', prompt: 'x', model: 'juggernautXL', provider: {} });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.status, 'error');
  assert.ok(!JSON.stringify(done).includes('rp-image-secret-key'));
});

test('RunPod: default Studio pick prefers Juggernaut, then Pony, and never a coding model', () => {
  assert.equal(pickStudioModel('image', ['Qwen/Qwen3-Coder-30B-A3B-Instruct', 'ponyDiffusionV6XL.safetensors', 'juggernautXL_ragnarokBy.safetensors']), 'juggernautXL_ragnarokBy.safetensors');
  assert.equal(pickStudioModel('image', ['Qwen/Qwen3-Coder-30B-A3B-Instruct', 'ponyDiffusionV6XL.safetensors']), 'ponyDiffusionV6XL.safetensors');
  assert.equal(pickStudioModel('image', ['Qwen/Qwen3-Coder-30B-A3B-Instruct']), '');
});

test('preserve: reference edits wrap the prompt with keep-face/keep-everything instructions, original prompt is shown to the user', async () => {
  const { studio, calls } = setup(() => json({ data: [{ b64_json: PNG.toString('base64') }] }));
  const up = studio.upload('u1', { name: 'ref.png', data: PNG.toString('base64') });
  const item = await studio.generate('u1', { kind: 'image', prompt: 'เปลี่ยนเป็นชุดสีแดง', model: 'gpt-image-1', refIds: [up.id], preserve: true, provider: {} });
  assert.equal(item.prompt, 'เปลี่ยนเป็นชุดสีแดง');
  assert.equal(item.preserve, true);
  await waitDone(studio, 'u1', item.id);
  const sent = calls[0].init.body.get('prompt');
  assert.match(sent, /face and identity/);
  assert.match(sent, /Change ONLY what the instruction asks for/);
  assert.ok(sent.endsWith('Instruction: เปลี่ยนเป็นชุดสีแดง'));
});

test('preserve: off by default, ignored without a reference image, and never applied to video', async () => {
  const { studio, calls } = setup(() => json({ data: [{ b64_json: PNG.toString('base64') }] }));
  const up = studio.upload('u1', { name: 'ref.png', data: PNG.toString('base64') });
  const plain = await studio.generate('u1', { kind: 'image', prompt: 'ตัวอย่าง', model: 'gpt-image-1', refIds: [up.id], provider: {} });
  await waitDone(studio, 'u1', plain.id);
  assert.equal(calls[0].init.body.get('prompt'), 'ตัวอย่าง');
  assert.equal(plain.preserve, false);
  const textOnly = await studio.generate('u1', { kind: 'image', prompt: 'แมว', model: 'gpt-image-1', preserve: true, provider: {} });
  assert.equal(textOnly.preserve, false);
});

test('buildPreservePrompt mentions the mask only when one is used', async () => {
  const { buildPreservePrompt } = await import('../public/studio-utils.mjs');
  assert.doesNotMatch(buildPreservePrompt('x'), /marked area/);
  assert.match(buildPreservePrompt('x', { masked: true }), /marked area/);
});

// ---------- v1.44: แชทภาพหลายเธรด ----------
const okPng = () => json({ data: [{ b64_json: PNG.toString('base64') }] });

test('threads: every user starts with one chat, new chats are isolated and named from their first prompt', async () => {
  const { studio } = setup(okPng);
  assert.equal(studio.threads('u1').length, 1);
  assert.equal(studio.threads('u1')[0].name, 'แชทภาพ 1');
  const second = studio.createThread('u1', '');
  assert.equal(second.name, 'แชทภาพ 2');
  const a = await studio.generate('u1', { kind: 'image', prompt: 'แมวใส่หมวก', model: 'gpt-image-1', provider: {} });
  const b = await studio.generate('u1', { kind: 'image', prompt: 'สุนัขบนชายหาด', model: 'gpt-image-1', threadId: second.id, provider: {} });
  await waitDone(studio, 'u1', a.id); await waitDone(studio, 'u1', b.id);
  const first = studio.threads('u1')[0];
  assert.equal(a.threadId, first.id);
  assert.equal(b.threadId, second.id);
  const byThread = id => studio.list('u1').filter(i => i.threadId === id).map(i => i.prompt);
  assert.deepEqual(byThread(first.id), ['แมวใส่หมวก']);
  assert.deepEqual(byThread(second.id), ['สุนัขบนชายหาด']);
  assert.equal(studio.threads('u1').find(t => t.id === second.id).name, 'สุนัขบนชายหาด');
  assert.equal(studio.threads('u1').find(t => t.id === first.id).name, 'แมวใส่หมวก');
  assert.equal(studio.threads('u2').length, 1, 'other users get their own chats');
});

test('threads: unknown chat id is rejected, rename works, the last chat cannot be deleted', async () => {
  const { studio } = setup(okPng);
  await assert.rejects(studio.generate('u1', { kind: 'image', prompt: 'x', model: 'gpt-image-1', threadId: 'nope', provider: {} }), /ไม่พบแชทภาพ/);
  const [only] = studio.threads('u1');
  assert.equal(studio.renameThread('u1', only.id, '  งานหน้าปก   เล่ม 2 ').name, 'งานหน้าปก เล่ม 2');
  assert.throws(() => studio.removeThread('u1', only.id), /อย่างน้อย 1 แชท/);
});

test('threads: deleting a chat removes only its items and media; running chats cannot be deleted; limit enforced', async () => {
  let release; const gate = new Promise(r => { release = r; });
  const { studio, dataDir } = setup(async () => { await gate; return okPng(); });
  const extra = studio.createThread('u1', 'ลบฉัน');
  const keep = studio.threads('u1')[0];
  const run = await studio.generate('u1', { kind: 'image', prompt: 'รันอยู่', model: 'gpt-image-1', threadId: extra.id, provider: {} });
  assert.throws(() => studio.removeThread('u1', extra.id), /กำลังรันอยู่/);
  release(); await waitDone(studio, 'u1', run.id);
  const kept = await studio.generate('u1', { kind: 'image', prompt: 'เก็บไว้', model: 'gpt-image-1', threadId: keep.id, provider: {} });
  await waitDone(studio, 'u1', kept.id);
  const goneFile = studio.list('u1').find(i => i.id === run.id).outputs[0].id;
  studio.removeThread('u1', extra.id);
  assert.deepEqual(studio.list('u1').map(i => i.id), [kept.id]);
  assert.equal(studio.media('u1', goneFile), null);
  assert.equal(fs.readdirSync(path.join(dataDir, 'studio', fs.readdirSync(path.join(dataDir, 'studio'))[0])).filter(n => n.startsWith(goneFile)).length, 0);
  for (let i = studio.threads('u1').length; i < 20; i++) studio.createThread('u1', `t${i}`);
  assert.throws(() => studio.createThread('u1', 'เกิน'), /สูงสุด 20/);
});

test('threads: old data without threadId is migrated into the first chat', async () => {
  const { createStudioStore } = await import('../studio.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-mig-'));
  const store = createStudioStore({ dataDir });
  const entry = store.load('u1');
  entry.state = { items: [{ id: 'old', kind: 'image', prompt: 'เก่า', status: 'done', outputs: [] }], uploads: [] };
  store.persist(entry);
  const fresh = createStudioStore({ dataDir }).load('u1');
  assert.equal(fresh.state.threads.length, 1);
  assert.equal(fresh.state.items[0].threadId, fresh.state.threads[0].id);
});

test('threads: routes expose list/create/rename/delete', async () => {
  const { registerStudioRoutes } = await import('../studio.js');
  const routes = {};
  const app = ['get', 'post', 'delete'].reduce((a, m) => (a[m] = (p, h) => { routes[m.toUpperCase() + ' ' + p] = h; }, a), {});
  registerStudioRoutes(app, { dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'studio-thr-')), allowPrivate: false, pollMs: 5, fetchImpl: async () => okPng(), loadSettings: async () => ({ providers: [] }), resolveProvider: p => ({ type: 'openai', base: 'https://api.example.com/v1', key: 'sk-x-test-key-123', model: p.model }), assertPublic: async () => {} });
  const call = (key, req) => new Promise(resolve => { const res = { code: 200, set() { return this; }, status(c) { this.code = c; return this; }, json(b) { resolve({ code: this.code, body: b }); return this; } }; Promise.resolve(routes[key]({ login: 'g', body: {}, params: {}, ...req }, res)); });
  const created = await call('POST /api/studio/threads', { body: { name: 'งาน A' } });
  assert.equal(created.body.thread.name, 'งาน A');
  const listed = await call('GET /api/studio/items', {});
  assert.equal(listed.body.threads.length, 2);
  const renamed = await call('POST /api/studio/threads/:id/rename', { params: { id: created.body.thread.id }, body: { name: 'งาน B' } });
  assert.equal(renamed.body.thread.name, 'งาน B');
  const del = await call('DELETE /api/studio/threads/:id', { params: { id: created.body.thread.id } });
  assert.equal(del.body.ok, true);
  assert.equal((await call('DELETE /api/studio/threads/:id', { params: { id: 'missing' } })).code, 404);
});

test('removeAll deletes every finished item and its files, keeps running jobs, and never touches another user', async () => {
  const { studio } = setup(() => json({ data: [{ b64_json: PNG.toString('base64') }] }));
  const a = await studio.generate('u1', { kind: 'image', prompt: 'a', model: 'gpt-image-1', provider: {} });
  const b = await studio.generate('u1', { kind: 'image', prompt: 'b', model: 'gpt-image-1', provider: {} });
  const other = await studio.generate('u2', { kind: 'image', prompt: 'c', model: 'gpt-image-1', provider: {} });
  const doneA = await waitDone(studio, 'u1', a.id), doneB = await waitDone(studio, 'u1', b.id), doneOther = await waitDone(studio, 'u2', other.id);
  const files = [doneA, doneB].map(it => studio.media('u1', it.outputs[0].id).file);
  const otherFile = studio.media('u2', doneOther.outputs[0].id).file;
  assert.ok(files.every(f => fs.existsSync(f)));
  const result = studio.removeAll('u1');
  assert.equal(result.removed, 2);
  assert.equal(studio.list('u1').length, 0);
  assert.ok(files.every(f => !fs.existsSync(f)), 'output files are removed from disk');
  assert.equal(studio.list('u2').length, 1);
  assert.ok(fs.existsSync(otherFile), 'another user keeps their files');
  assert.deepEqual(new Set(result.removedIds), new Set([a.id, b.id]));
  assert.deepEqual(studio.removeAll('u1'), { removed: 0, skippedRunning: 0, removedIds: [] });
});

test('removeAll skips jobs that are still running', async () => {
  const { studio } = setup(() => new Promise(() => {}));
  await studio.generate('u1', { kind: 'image', prompt: 'a', model: 'm', provider: {} });
  const result = studio.removeAll('u1');
  assert.equal(result.removed, 0);
  assert.deepEqual(result.removedIds, []);
  assert.equal(studio.list('u1').length, 1);
});

test('routes: admin and public visitors can delete one item or clear all, scoped to their own login', async () => {
  const { registerStudioRoutes } = await import('../studio.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-del-routes-'));
  const routes = {};
  const app = ['get', 'post', 'delete'].reduce((a, m) => (a[m] = (p, h) => { routes[m.toUpperCase() + ' ' + p] = h; }, a), {});
  const studio = registerStudioRoutes(app, {
    dataDir, allowPrivate: false, pollMs: 5,
    fetchImpl: async () => json({ data: [{ b64_json: PNG.toString('base64') }] }),
    loadSettings: async () => ({ providers: [] }),
    resolveProvider: p => ({ type: 'openai', base: 'https://api.example.com/v1', key: 'sk-route-test-key', model: p.model }),
    assertPublic: async () => {}
  });
  for (const key of ['DELETE /api/studio/items', 'DELETE /api/studio/items/:id', 'DELETE /api/public/studio/items', 'DELETE /api/public/studio/items/:id']) assert.equal(typeof routes[key], 'function', key);
  const call = (key, req) => new Promise(resolve => {
    const res = { code: 200, set() { return this; }, status(c) { this.code = c; return this; }, json(b) { resolve({ code: this.code, body: b }); return this; } };
    Promise.resolve(routes[key]({ login: 'admin_1', body: {}, params: {}, query: {}, ...req }, res)).catch(e => resolve({ error: e }));
  });
  const visitor = { publicVisitorId: 'visitor-1' }, other = { publicVisitorId: 'visitor-2' };
  const gen = async (login, prompt) => { const item = await studio.generate(login, { kind: 'image', prompt, model: 'gpt-image-1', provider: {} }); return waitDone(studio, login, item.id); };
  const adminA = await gen('admin_1', 'a'), adminB = await gen('admin_1', 'b');
  const mine = await gen('public:visitor-1', 'm'), theirs = await gen('public:visitor-2', 't');

  assert.equal((await call('DELETE /api/studio/items/:id', { params: { id: adminA.id } })).body.ok, true);
  assert.deepEqual(studio.list('admin_1').map(i => i.id), [adminB.id]);
  const adminAll = await call('DELETE /api/studio/items', {});
  assert.equal(adminAll.body.removed, 1);
  assert.equal(studio.list('admin_1').length, 0);

  const forbidden = await call('DELETE /api/public/studio/items/:id', { ...visitor, params: { id: theirs.id } });
  assert.equal(forbidden.code, 404, 'a visitor cannot delete another visitor\'s item');
  assert.equal(studio.list('public:visitor-2').length, 1);
  assert.equal((await call('DELETE /api/public/studio/items/:id', { ...visitor, params: { id: mine.id } })).body.ok, true);
  assert.equal(studio.list('public:visitor-1').length, 0);
  assert.equal((await call('DELETE /api/public/studio/items', other)).body.removed, 1);
  assert.equal(studio.list('public:visitor-2').length, 0);
});

test('swap forwards both inputs to RunPod and surfaces the remote API rejection', async () => {
  const { studio, calls } = setupRunPod(() => json({error:{message:'two inputs unsupported'}},400));
  const [face, target] = upTwo(studio);
  const item=await studio.generate('u1', { kind: 'swap', model: 'local-image-edit', faceId: face.id, targetId: target.id, consent: true, provider: {} });
  const result=await waitDone(studio,'u1',item.id);
  assert.equal(result.status,'error');
  assert.match(result.error,/two inputs unsupported/);
  const form=calls.find(call=>call.url.endsWith('/images/edits')).init.body;
  assert.equal(form.get('model'),'local-image-edit');
  assert.deepEqual(await Promise.all(form.getAll('image[]').map(async f=>Buffer.from(await f.arrayBuffer()))),[PNG,PNG2]);
});

test('private swap reports an exact input echo as unverified, not a confirmed edit', async () => {
  const { studio } = setup(() => json({ data: [{ b64_json: PNG2.toString('base64') }] }));
  const [face, target] = upTwo(studio);
  const item = await studio.generate('u1', { kind: 'swap', model: 'gpt-image-1', faceId: face.id, targetId: target.id, consent: true, provider: {} });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.status, 'done');
  assert.equal(done.swapVerification, 'unchanged-input');
});

test('private swap does not claim verification for a non-identical result', async () => {
  const other = Buffer.concat([PNG, Buffer.from([9])]);
  const { studio } = setup(() => json({ data: [{ b64_json: other.toString('base64') }] }));
  const [face, target] = upTwo(studio);
  const item = await studio.generate('u1', { kind: 'swap', model: 'gpt-image-1', faceId: face.id, targetId: target.id, consent: true, provider: {} });
  const done = await waitDone(studio, 'u1', item.id);
  assert.equal(done.swapVerification, 'unverified');
});
