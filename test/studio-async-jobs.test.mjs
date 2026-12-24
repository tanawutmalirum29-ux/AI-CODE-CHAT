import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createStudio, createStudioStore, createHttp } from '../studio.js';
import { BRIDGE_IMAGE_PROTOCOL, bridgeOwner, createBridgeImageClient, safeBridgeStatus } from '../bridge-image-jobs.js';
import { pendingStudioRequest, formatGpuDiagnostics } from '../public/studio-job-utils.mjs';
import { sanitizeRunpodDiagnostics } from '../diagnostics.js';
import { createPublicAccessState, createPublicInvite, redeemPublicInvite, publicCreditBalance, PUBLIC_CREDIT_POLICY } from '../public-access.mjs';

const PNG = Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), Buffer.alloc(32, 1)]);
const KEY = 'test-bridge-secret-should-never-persist';
const MODEL = 'qwen-rapid-aio-nsfw-v23';
const BASE = 'https://local-gpu.example/v1';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read, predicate = Boolean) {
  for (let index = 0; index < 300; index++) { const value = read(); if (predicate(value)) return value; await delay(5); }
  throw new Error('condition did not become true');
}
function diskState(dataDir, login) {
  const dir = crypto.createHash('sha256').update(login).digest('hex').slice(0, 32);
  return JSON.parse(fs.readFileSync(path.join(dataDir, 'studio', dir, 'state.json'), 'utf8'));
}
function fakeBridge() {
  const jobs = new Map(), calls = [], controls = { status: 'processing', loseSubmit: false, statusFailure: 0, denyCancel: false, statusProgress: null };
  const fetchImpl = async (url, init = {}) => {
    const pathname = new URL(url).pathname, headers = new Headers(init.headers), owner = headers.get('x-bridge-owner');
    calls.push({ pathname, init, owner });
    assert.equal(headers.get('authorization'), `Bearer ${KEY}`);
    if (pathname.endsWith('/capabilities')) return json({ object: 'bridge.capabilities', protocol: BRIDGE_IMAGE_PROTOCOL, image_jobs: { version: 1 } });
    const snapshot = row => ({ id: row.id, object: 'image.job', status: row.status || controls.status, stage: row.status || controls.status, progress: controls.statusProgress, elapsed_seconds: 1250, metrics: { completed_images: controls.status === 'completed' ? 1 : 0, peak_vram_bytes: 1024 } });
    if (pathname === '/v1/images/jobs' && init.method === 'POST') {
      const idempotency = headers.get('idempotency-key'), slot = owner + ':' + idempotency;
      assert.ok(idempotency); assert.match(owner, /^[a-f0-9]{64}$/);
      let row = jobs.get(slot);
      if (!row) { row = { id: crypto.randomUUID(), owner, idempotency }; jobs.set(slot, row); }
      if (controls.loseSubmit) { controls.loseSubmit = false; throw new TypeError('fetch failed after acceptance'); }
      return json(snapshot(row), 202);
    }
    if (pathname.includes('/by-key/')) {
      const row = jobs.get(owner + ':' + decodeURIComponent(pathname.split('/').at(-1)));
      return row ? json(snapshot(row)) : json({ error: { code: 'not_found' } }, 404);
    }
    const row = [...jobs.values()].find(value => value.id === pathname.split('/')[4] && value.owner === owner);
    if (!row) return json({ error: { code: 'not_found' } }, 404);
    if (pathname.endsWith('/cancel')) { row.status = controls.denyCancel ? 'cleanup_pending' : 'cancelled'; return json(snapshot(row)); }
    if (pathname.endsWith('/result')) return json({ created: 1, data: [{ b64_json: PNG.toString('base64') }] });
    if (controls.statusFailure) return json({ error: 'proxy transient' }, controls.statusFailure);
    return json(snapshot(row));
  };
  return { jobs, calls, controls, fetchImpl };
}
function setup(t, { bridge = fakeBridge(), dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'async-studio-')), ...extra } = {}) {
  const provider = { id: 'gpu-provider', name: 'Local GPU', type: 'openai', baseUrl: BASE, apiKey: KEY, gpuEndpoint: true };
  const deps = { dataDir, fetchImpl: bridge.fetchImpl, pollMs: 3, assertPublic: async () => {},
    loadSettings: async () => ({ providers: [provider] }),
    resolveProvider: p => ({ type: 'openai', base: p.baseUrl || BASE, key: KEY, model: p.model, gpuEndpoint: true, memoryMode: 'auto' }), ...extra };
  const studio = createStudio(deps); t.after(() => studio.close());
  return { studio, bridge, dataDir, deps, body: { kind: 'image', model: MODEL, prompt: 'a garden', provider: { id: provider.id, baseUrl: BASE }, requestId: crypto.randomUUID() } };
}

test('async image IDs and submission intent persist before polling; quality controls stay unchanged', async t => {
  const { studio, bridge, body, dataDir } = setup(t);
  body.steps = 1; body.cfg = 8; body.size = '1024x1024'; body.seed = 42;
  const item = await studio.generate('admin', body);
  await until(() => bridge.jobs.size);
  await until(() => diskState(dataDir, 'admin').items[0].bridgeJob.id);
  const saved = diskState(dataDir, 'admin').items[0], post = bridge.calls.find(call => call.init.method === 'POST');
  assert.equal(saved.bridgeJob.protocol, BRIDGE_IMAGE_PROTOCOL);
  assert.equal(saved.bridgeJob.owner, bridgeOwner('admin'));
  assert.equal(saved.bridgeJob.key, item.id);
  assert.equal(JSON.stringify(diskState(dataDir, 'admin')).includes(KEY), false);
  const payload = JSON.parse(post.init.body);
  assert.equal(payload.model, MODEL); assert.equal(payload.size, '1024x1024'); assert.equal(payload.seed, 42);
  assert.equal(payload.steps, undefined); assert.equal(payload.cfg_scale, undefined);
  assert.equal(payload.memory_mode, 'auto'); assert.equal(payload.allow_vae_tiling, false);
  const pending = studio.list('admin')[0]; assert.equal(pending.progress, null); assert.equal(pending.canCancel, true);
  bridge.controls.status = 'completed';
  const done = await until(() => studio.list('admin')[0], value => value.status !== 'running');
  assert.equal(done.status, 'done'); assert.equal(done.outputs.length, 1); assert.ok(studio.media('admin', done.outputs[0].id));
  assert.equal(studio.media('other', done.outputs[0].id), null);
  assert.equal(bridge.calls.some(call => call.pathname.endsWith('/images/generations')), false);
});

test('confirmed Bridge video submit, polling and content use the same isolated owner as images', async t => {
  const video = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42'), Buffer.alloc(32, 2)]);
  const namespace = 'stable-test-deployment-namespace', owners = new Map(), seen = [];
  const fetchImpl = async (url, init = {}) => {
    const pathname = new URL(url).pathname, headers = new Headers(init.headers);
    if (pathname.endsWith('/capabilities')) return json({ object: 'bridge.capabilities', protocol: BRIDGE_IMAGE_PROTOCOL, image_jobs: { version: 1 } });
    const owner = headers.get('x-bridge-owner');
    seen.push({ pathname, owner });
    if (pathname === '/v1/videos') {
      const id = crypto.randomUUID(); owners.set(id, owner); return json({ id, status: 'queued' });
    }
    const id = pathname.split('/')[3];
    assert.equal(owner, owners.get(id));
    if (pathname.endsWith('/content')) return new Response(video, { headers: { 'content-type': 'video/mp4' } });
    return json({ id, status: 'completed', progress: null });
  };
  const { studio, body } = setup(t, { fetchImpl, bridgeOwnerNamespace: namespace });
  for (const login of ['alice', 'bob']) {
    const item = await studio.generate(login, { ...body, kind: 'video', model: 'wan-2.2-ti2v-5b', requestId: crypto.randomUUID() });
    const done = await until(() => studio.list(login).find(value => value.id === item.id), value => value.status !== 'running');
    assert.equal(done.status, 'done');
    const calls = seen.splice(0);
    assert.equal(calls.length, 3);
    assert.ok(calls.every(call => call.owner === bridgeOwner(login, namespace)));
  }
  assert.equal(new Set(owners.values()).size, 2);
});

test('video capability failure never submits a shared-owner job or creates unrecoverable pending state', async t => {
  const seen = [];
  const { studio, body } = setup(t, { fetchImpl: async url => { seen.push(new URL(url).pathname); return json({ error: 'temporarily unavailable' }, 503); } });
  const item = await studio.generate('admin', { ...body, kind: 'video', model: 'wan-2.2-ti2v-5b' });
  const done = await until(() => studio.list('admin').find(value => value.id === item.id), value => value.status !== 'running');
  assert.equal(done.status, 'error');
  assert.deepEqual(seen, ['/v1/capabilities']);
});

test('lost submit response and proxy 524 recover the same job without resubmission or false failure', async t => {
  const { studio, bridge, body } = setup(t); bridge.controls.loseSubmit = true;
  await studio.generate('admin', body);
  await until(() => bridge.calls.some(call => call.pathname.includes('/by-key/')));
  bridge.controls.statusFailure = 524;
  await until(() => bridge.calls.filter(call => /\/jobs\/[a-f0-9-]+$/.test(call.pathname)).length > 2);
  assert.equal(studio.list('admin')[0].status, 'running');
  assert.equal(bridge.jobs.size, 1); assert.equal(bridge.calls.filter(call => call.init.method === 'POST').length, 1);
  bridge.controls.statusFailure = 0; bridge.controls.status = 'completed';
  const done = await until(() => studio.list('admin')[0], value => value.status !== 'running');
  assert.equal(done.status, 'done');
});

test('Studio request idempotency serializes concurrent retries, rejects conflicts, and is owner scoped', async t => {
  const { studio, bridge, body } = setup(t);
  const [a, b] = await Promise.all([studio.generate('a', body), studio.generate('a', body)]);
  assert.equal(a.id, b.id);
  await assert.rejects(studio.generate('a', { ...body, prompt: 'changed' }), error => error.status === 409);
  const c = await studio.generate('b', body); assert.notEqual(c.id, a.id);
  await until(() => bridge.jobs.size === 2);
  assert.notEqual([...bridge.jobs.values()][0].owner, [...bridge.jobs.values()][1].owner);
  bridge.controls.status = 'completed';
  await until(() => studio.list('a')[0].status === 'done' && studio.list('b')[0].status === 'done');
});

test('Node restart automatically recovers remote IDs and original results without a second GPU job', async t => {
  const first = setup(t);
  const item = await first.studio.generate('admin', first.body);
  await until(() => diskState(first.dataDir, 'admin').items[0].bridgeJob.id);
  first.studio.close(); await delay(10);
  assert.equal(diskState(first.dataDir, 'admin').items[0].status, 'running');
  first.bridge.controls.status = 'completed';
  const second = createStudio(first.deps); t.after(() => second.close());
  await until(() => diskState(first.dataDir, 'admin').items[0].status === 'done');
  const done = second.list('admin')[0]; assert.equal(done.id, item.id); assert.equal(done.status, 'done');
  assert.equal(first.bridge.jobs.size, 1); assert.equal(first.bridge.calls.filter(call => call.init.method === 'POST').length, 1);
  assert.equal((await second.generate('admin', first.body)).id, item.id);
});

test('cancellation stays nonterminal until GPU confirms cleanup and cannot address another owner', async t => {
  const { studio, bridge, body } = setup(t); bridge.controls.denyCancel = true;
  const first = await studio.generate('alice', body);
  const second = await studio.generate('bob', { ...body, requestId: crypto.randomUUID() });
  await until(() => studio.list('alice')[0].canCancel && studio.list('bob')[0].canCancel);
  await assert.rejects(studio.cancel('bob', first.id), error => error.status === 404);
  const requested = await studio.cancel('alice', first.id); assert.equal(requested.cancelRequested, true);
  await until(() => studio.list('alice')[0].stage === 'cleanup_pending');
  assert.equal(studio.list('alice')[0].status, 'running'); assert.equal(studio.list('bob')[0].status, 'running');
  bridge.controls.denyCancel = false;
  const cancelled = await until(() => studio.list('alice')[0], value => value.status !== 'running');
  assert.equal(cancelled.status, 'cancelled'); assert.equal(cancelled.outputs.length, 0);
  assert.equal(bridge.calls.filter(call => call.pathname.endsWith('/cancel')).every(call => call.owner === bridgeOwner('alice')), true);
  bridge.controls.status = 'completed';
  await until(() => studio.list('bob').find(row => row.id === second.id)?.status === 'done');
});

test('multipart async image edits preserve reference/mask and Qwen defaults', async t => {
  const { studio, bridge, body } = setup(t);
  const ref = studio.upload('admin', { name: 'ref.png', data: PNG.toString('base64') });
  const mask = studio.upload('admin', { name: 'mask.png', data: PNG.toString('base64') });
  const item = await studio.generate('admin', { ...body, refIds: [ref.id], maskId: mask.id, fictionalAdultOnly: true, denoise: 0.1 });
  await until(() => bridge.jobs.size);
  const fd = bridge.calls.find(call => call.init.method === 'POST').init.body;
  assert.ok(fd instanceof FormData); assert.ok(fd.get('image') instanceof Blob); assert.ok(fd.get('mask') instanceof Blob);
  assert.equal(fd.get('model'), MODEL); assert.equal(fd.has('strength'), false); assert.equal(fd.has('steps'), false);
  bridge.controls.status = 'completed'; await until(() => studio.list('admin').find(row => row.id === item.id)?.status === 'done');
});

test('capability network failure remains recoverable and never falls back to a synchronous request', async t => {
  const { studio, body, bridge } = setup(t, { fetchImpl: async () => json({ error: 'offline' }, 503) });
  await studio.generate('admin', body); await delay(10);
  assert.equal(studio.list('admin')[0].status, 'running'); assert.equal(bridge.jobs.size, 0);
});

test('a generic provider is never probed and a positive legacy 404 keeps the old adapter', async t => {
  for (const gpuEndpoint of [false, true]) {
    const calls = [];
    const { studio, body } = setup(t, {
      resolveProvider: p => ({ type: 'openai', base: BASE, key: KEY, model: p.model, gpuEndpoint }),
      fetchImpl: async (url, init) => { calls.push(String(url)); return String(url).endsWith('/capabilities') ? json({}, 404) : json({ data: [{ b64_json: PNG.toString('base64') }] }); }
    });
    await studio.generate('admin', body); await until(() => studio.list('admin')[0]?.status === 'done');
    assert.equal(calls.includes(BASE + '/capabilities'), gpuEndpoint);
    assert.equal(calls.at(-1), BASE + '/images/generations');
  }
});

test('actual progress accepts zero but never casts null, strings or unknown percentages', () => {
  for (const value of [null, undefined, '50', NaN, Infinity, 101, -1]) assert.equal(safeBridgeStatus({ progress: value }).progress, null);
  assert.equal(safeBridgeStatus({ progress: 0 }).progress, 0); assert.equal(safeBridgeStatus({ progress: 50 }).progress, 50);
});

test('browser request recovery stores only key and time, resumes across reload, and clears on acknowledgement', async () => {
  const map = new Map(), storage = { get length() { return map.size; }, key: index => [...map.keys()][index], getItem: key => map.get(key), setItem: (key,value) => map.set(key,value), removeItem: key => map.delete(key) };
  const body = { prompt: 'private prompt', model: MODEL };
  const first = await pendingStudioRequest(body, 'admin', storage), reload = await pendingStudioRequest(body, 'admin', storage);
  assert.equal(first.id, reload.id); assert.equal([...map.values()].join('').includes('private prompt'), false);
  first.clear(); const next = await pendingStudioRequest(body, 'admin', storage); assert.notEqual(next.id, first.id);
});

test('custom image headroom is bound to the configured worker, including the journaled request', async t => {
  const {studio,bridge,body}=setup(t,{resolveProvider:p=>({
    type:'openai',base:BASE,key:KEY,model:p.model,gpuEndpoint:true,performanceMode:'custom',reserveGiB:3.5
  })});
  bridge.controls.status='completed';
  await studio.generate('admin',body);
  await until(()=>bridge.jobs.size);
  const posted=JSON.parse(bridge.calls.find(call=>call.init.method==='POST').init.body);
  assert.equal(posted.performance_mode,'custom');
  assert.equal(posted.reserve_gib,3.5);
  await until(()=>studio.list('admin')[0],value=>value.status!=='running');
});

test('hardware diagnostics preserve unknown measurements and reject nested secret fields', () => {
  const safe = sanitizeRunpodDiagnostics({ resources: { gpu: { name: 'GPU', memoryFreeMiB: null, driverVersion: { apiKey: KEY } }, ram: { availableBytes: null } }, adaptive: { warnings: ['Bearer ' + KEY] }, imageJobs: { last_error: { message: KEY } } }, 'bridge', [KEY]);
  assert.equal(safe.resources.gpu.memoryFreeMiB, null); assert.equal(safe.resources.gpu.driverVersion, undefined);
  assert.equal(JSON.stringify(safe).includes(KEY), false);
  const display = formatGpuDiagnostics({ status: 'ok', diagnostics: safe }); assert.match(display, /ไม่ทราบ/); assert.doesNotMatch(display, /0\.0 GiB/);
});

function publicState() {
  const state = createPublicAccessState(), visitorId = 'visitor';
  state.config = { providerId: 'gpu-provider', model: MODEL, modes: { image: { providerId: 'gpu-provider', model: MODEL } } };
  createPublicInvite(state, { id: 'invite', codeHash: 'c'.repeat(43), dailyBonusCredits: 15, permissions: { image: true }, durationMs: 24 * 3600_000, redeemUntil: Date.now() + 60_000 });
  redeemPublicInvite(state, { visitorId, codeHash: 'c'.repeat(43) });
  return { state, visitorId, publicAccessStore: { async getPublicAccess() { return structuredClone(state); }, async updatePublicAccess(mutator) { return mutator(state); } } };
}

test('a 60-minute public job keeps its credits and private reference over restart; result still expires in 15 minutes', async t => {
  const pub = publicState(), calls = [];
  const first = setup(t, { publicAccessStore: pub.publicAccessStore, moderatePublicOutput: async (_buffer, options) => { calls.push(options.purpose); return { allowed: true }; } });
  const login = 'public:' + pub.visitorId;
  const upload = await first.studio.upload(login, { name: 'ref.png', data: PNG.toString('base64'), slot: 'reference' }, { public: true, visitorId: pub.visitorId, settingsLogin: 'admin', provider: { base: BASE, key: KEY } });
  const item = await first.studio.generate(login, { prompt: 'a garden', kind: 'image', refIds: [upload.id], requestId: crypto.randomUUID() }, { public: true, visitorId: pub.visitorId, settingsLogin: 'admin' });
  await until(() => first.bridge.jobs.size);
  first.studio.close(); await delay(10);
  const entry = createStudioStore({ dataDir: first.dataDir }).load(login);
  entry.state.items[0].createdAt -= 60 * 60_000; entry.state.uploads[0].expiresAt = Date.now() - 1;
  createStudioStore({ dataDir: first.dataDir }).persist(entry);
  const reservation = pub.state.visitors[pub.visitorId].credits.reservations[item.id];
  reservation.createdAt -= 60 * 60_000;
  assert.equal(reservation.asyncPending, true);
  assert.equal(publicCreditBalance(pub.state, pub.visitorId).reserved, 5);
  first.bridge.controls.status = 'completed';
  const second = createStudio(first.deps); t.after(() => second.close());
  assert.equal(second.media(login, upload.id), null, 'display expiry remains enforced while the file is held for recovery');
  const done = await until(() => second.list(login)[0], value => value?.status !== 'running');
  assert.equal(done.status, 'done'); assert.equal(done.expiresAt - done.finishedAt, PUBLIC_CREDIT_POLICY.imageTtlMs);
  assert.deepEqual(calls, ['upload', 'output']);
  assert.equal(publicCreditBalance(pub.state, pub.visitorId).spent, 0);
  assert.equal(await second.mediaDelivered(login, pub.visitorId, done.outputs[0].id), true);
  assert.equal(publicCreditBalance(pub.state, pub.visitorId).spent, 5);
  assert.equal(first.bridge.jobs.size, 1);
});

test('revocation during a recovered public job prevents delivery and releases its reservation', async t => {
  const pub = publicState();
  const first = setup(t, { publicAccessStore: pub.publicAccessStore, moderatePublicOutput: async () => ({ allowed: true }) });
  const login = 'public:' + pub.visitorId;
  const item = await first.studio.generate(login, { prompt: 'a garden', kind: 'image' }, { public: true, visitorId: pub.visitorId, settingsLogin: 'admin' });
  await until(() => first.bridge.jobs.size); first.studio.close(); await delay(10);
  pub.state.visitors[pub.visitorId].grants = {};
  first.bridge.controls.status = 'completed'; const second = createStudio(first.deps); t.after(() => second.close());
  const result = await until(() => second.list(login)[0], value => value?.status !== 'running');
  assert.equal(result.id, item.id); assert.equal(result.status, 'error'); assert.deepEqual(result.outputs, []);
  assert.equal(pub.state.visitors[pub.visitorId].credits.reservations[item.id], undefined);
});

test('owner identity is also scoped to a stable server namespace', () => {
  const left = bridgeOwner('shared-admin', 'deployment-a-secret'), right = bridgeOwner('shared-admin', 'deployment-b-secret');
  assert.notEqual(left, right); assert.equal(left, bridgeOwner('shared-admin', 'deployment-a-secret'));
  assert.equal(left.includes('deployment-a'), false);
});

test('durable intent storage failure blocks submission; a post-accept storage failure keeps recoverable state', async () => {
  const bridge = fakeBridge(), http = createHttp({ fetchImpl: bridge.fetchImpl, secrets: () => [KEY] });
  const client = createBridgeImageClient(http, { pollMs: 1 });
  const provider = { type: 'openai', base: BASE, key: KEY, model: MODEL, gpuEndpoint: true };
  const options = { refs: [], prompt: 'a garden', n: 1, aspect: '1:1', params: {} };
  const failure = () => { throw Object.assign(new Error('disk full'), { status: 507, code: 'STUDIO_PERSISTENCE_FAILED' }); };
  await assert.rejects(client.run(provider, options, { state: { key: crypto.randomUUID(), owner: bridgeOwner('a') }, persist: failure }, () => {}), error => error.code === 'STUDIO_PERSISTENCE_FAILED');
  assert.equal(bridge.jobs.size, 0);
  let writes = 0;
  const state = { key: crypto.randomUUID(), owner: bridgeOwner('a') };
  await assert.rejects(client.run(provider, options, { state, persist() { if (++writes === 3) failure(); } }, () => {}), error => error.code === 'STUDIO_PERSISTENCE_FAILED');
  assert.equal(bridge.jobs.size, 1); assert.ok(state.id); assert.equal(state.key, [...bridge.jobs.values()][0].idempotency);
});

test('parallel public submissions cannot bypass the per-user running limit during credit reservation', async t => {
  const pub = publicState();
  pub.state.visitors[pub.visitorId].grants = Object.fromEntries(Object.entries(pub.state.visitors[pub.visitorId].grants).map(([key,value]) => [key, { ...value, dailyBonusCredits: 300 }]));
  const { studio, bridge } = setup(t, { publicAccessStore: pub.publicAccessStore, moderatePublicOutput: async () => ({ allowed: true }) });
  const submissions = await Promise.allSettled(Array.from({ length: 8 }, (_, index) => studio.generate('public:' + pub.visitorId, { prompt: 'garden ' + index, kind: 'image', requestId: crypto.randomUUID() }, { public: true, visitorId: pub.visitorId, settingsLogin: 'admin' })));
  assert.equal(submissions.filter(row => row.status === 'fulfilled').length, 3);
  assert.equal(submissions.filter(row => row.status === 'rejected' && row.reason.status === 429).length, 5);
  bridge.controls.status = 'completed'; await until(() => studio.list('public:' + pub.visitorId).every(item => item.status === 'done'));
});
