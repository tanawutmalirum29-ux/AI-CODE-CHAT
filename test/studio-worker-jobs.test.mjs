import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

// Each node:test file has its own process. Exercise the Worker request-scoped
// service with local disk standing in for hydrated/checkpointed media files;
// the separate Cloudflare integration suite verifies the real PostgreSQL VFS.
process.env.CLOUDFLARE_WORKER = '1';
const { workerRequest, prepareMedia } = await import('../worker-runtime.mjs');
const { createStudio } = await import('../studio.js');
const { BRIDGE_IMAGE_PROTOCOL } = await import('../bridge-image-jobs.js');
const { createPublicAccessState, createPublicInvite, redeemPublicInvite, publicCreditBalance } = await import('../public-access.mjs');

const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(32, 1)]);
const MODEL = 'qwen-rapid-aio-nsfw-v23', BASE = 'https://worker-test.example/v1';
const json = (body, status = 200) => Response.json(body, { status });
async function invoke(action) {
  const response = await workerRequest(async () => json(await action() ?? null));
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}
function setup(t, extra = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-worker-jobs-'));
  const jobs = new Map(), calls = [];
  const controls = { status: 'processing', progress: 35, loseSubmit: false, statusFailure: 0, cleanupPending: false };
  const provider = { id: 'gpu', name: 'GPU test', type: 'openai', baseUrl: BASE, gpuEndpoint: true };
  const fetchImpl = async (url, init = {}) => {
    const pathname = new URL(url).pathname, headers = new Headers(init.headers);
    const owner = headers.get('x-bridge-owner');
    calls.push({ pathname, method: init.method || 'GET', owner });
    const snapshot = job => ({ id: job.id, status: job.status || controls.status, stage: job.status || controls.status, progress: controls.progress });
    if (pathname.endsWith('/capabilities')) return controls.capabilitiesFailure
      ? json({ error: 'capabilities temporarily unavailable' }, controls.capabilitiesFailure)
      : json({ object: 'bridge.capabilities', protocol: BRIDGE_IMAGE_PROTOCOL, image_jobs: { version: 1 } });
    if (pathname === '/v1/images/jobs' && init.method === 'POST') {
      const key = headers.get('idempotency-key'), slot = owner + ':' + key;
      assert.ok(key); assert.match(owner, /^[a-f0-9]{64}$/);
      let job = jobs.get(slot);
      if (!job) { job = { id: crypto.randomUUID(), owner }; jobs.set(slot, job); }
      if (controls.loseSubmit) { controls.loseSubmit = false; throw new TypeError('accepted but response lost'); }
      return json(snapshot(job), 202);
    }
    if (pathname.includes('/by-key/')) {
      const job = jobs.get(owner + ':' + decodeURIComponent(pathname.split('/').at(-1)));
      return job ? json(snapshot(job)) : json({ error: 'not found' }, 404);
    }
    const job = [...jobs.values()].find(row => row.id === pathname.split('/')[4] && row.owner === owner);
    assert.ok(job, 'request must address a known job owned by the caller');
    if (pathname.endsWith('/cancel')) {
      job.status = controls.cleanupPending ? 'cleanup_pending' : 'cancelled';
      return json(snapshot(job));
    }
    if (pathname.endsWith('/result')) return json({ data: [{ b64_json: PNG.toString('base64') }] });
    if (job.failStatus || controls.statusFailure) return json({ error: 'proxy temporarily unavailable' }, job.failStatus || controls.statusFailure);
    if (controls.nextStatuses?.length) controls.status = controls.nextStatuses.shift();
    return json(snapshot(job));
  };
  const studio = createStudio({ dataDir, fetchImpl, pollMs: 1, assertPublic: async () => {},
    loadSettings: async () => ({ providers: [provider] }),
    resolveProvider: p => ({ type: 'openai', base: BASE, key: 'local-test-only', model: p.model, gpuEndpoint: true }), ...extra });
  t.after(async () => { await invoke(() => { studio.close(); }); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const stateFile = login => path.join(dataDir, 'studio', crypto.createHash('sha256').update(login).digest('hex').slice(0, 32), 'state.json');
  return { studio, jobs, calls, controls, stateFile,
    body: { kind: 'image', model: MODEL, prompt: 'a garden', provider, requestId: crypto.randomUUID() } };
}

test('a confirmed Bridge job no longer needs its input file to poll and collect the result', async t => {
  const { studio, body, stateFile, controls, calls } = setup(t);
  const input = await invoke(() => studio.upload('admin', {data:PNG, name:'reference.png', slot:'reference'}));
  const item = await invoke(() => studio.generate('admin', {...body,refIds:[input.id]}));
  assert.equal(item.status,'running');
  fs.unlinkSync(path.join(path.dirname(stateFile('admin')),input.id+'.png'));
  controls.status = 'completed';
  const done = await invoke(async () => { await studio.recover('admin'); return studio.list('admin')[0]; });
  assert.equal(done.status,'done');
  assert.equal(calls.filter(call=>call.method==='POST').length,1);
});

test('Worker returns pending progress and resumes in a new request without submitting twice', { timeout: 5000 }, async t => {
  const { studio, body, jobs, calls, controls } = setup(t);
  const item = await invoke(() => studio.generate('admin', body));
  assert.equal(item.status, 'running'); assert.equal(item.stage, 'processing'); assert.equal(item.progress, 35);
  assert.match(item.statusText, /35%/); assert.equal(item.finishedAt, null);
  assert.equal(calls.filter(call => /^\/v1\/images\/jobs\/[^/]+$/.test(call.pathname)).length, 1);
  controls.status = 'completed';
  const done = await invoke(async () => { await studio.recover('admin'); return studio.list('admin')[0]; });
  assert.equal(done.id, item.id); assert.equal(done.status, 'done'); assert.equal(done.outputs.length, 1);
  assert.equal(jobs.size, 1); assert.equal(calls.filter(call => call.method === 'POST').length, 1);
  assert.equal((await invoke(() => studio.generate('admin', body))).id, item.id);
});

test('Worker reconciles an accepted submission with a lost response in the next invocation', { timeout: 5000 }, async t => {
  const { studio, body, jobs, calls, controls, stateFile } = setup(t);
  controls.loseSubmit = true;
  const item = await invoke(() => studio.generate('admin', body));
  assert.equal(item.status, 'running');
  const saved = JSON.parse(fs.readFileSync(stateFile('admin'), 'utf8')).items[0];
  assert.ok(saved.bridgeJob.submissionStartedAt); assert.equal(saved.bridgeJob.id, undefined);
  controls.status = 'completed';
  const done = await invoke(async () => { await studio.recover('admin'); return studio.list('admin')[0]; });
  assert.equal(done.status, 'done'); assert.equal(done.id, item.id);
  assert.ok(calls.some(call => call.pathname.includes('/by-key/')));
  assert.equal(jobs.size, 1); assert.equal(calls.filter(call => call.method === 'POST').length, 1);
});

test('Worker cancellation targets the requested job and bypasses recovery backoff', { timeout: 5000 }, async t => {
  const { studio, body, calls, controls, stateFile } = setup(t);
  const first = await invoke(() => studio.generate('admin', body));
  const second = await invoke(() => studio.generate('admin', { ...body, requestId: crypto.randomUUID() }));
  const saved = JSON.parse(fs.readFileSync(stateFile('admin'), 'utf8'));
  const target = saved.items.find(item => item.id === second.id);
  target.bridgeJob.nextResumeAt = Date.now() + 60_000;
  fs.writeFileSync(stateFile('admin'), JSON.stringify(saved));
  controls.cleanupPending = true;
  const pending = await invoke(() => studio.cancel('admin', second.id));
  assert.equal(pending.status, 'running'); assert.equal(pending.stage, 'cleanup_pending'); assert.equal(pending.finishedAt, null);
  assert.equal(calls.filter(call => call.pathname.endsWith('/cancel')).length, 1);
  assert.ok(calls.find(call => call.pathname.endsWith('/cancel')).pathname.includes(target.bridgeJob.id));
  controls.cleanupPending = false;
  const cancelled = await invoke(() => studio.cancel('admin', second.id));
  assert.equal(cancelled.status, 'cancelled'); assert.equal(cancelled.outputs.length, 0);
  const items = await invoke(() => studio.list('admin'));
  assert.equal(items.find(item => item.id === first.id).status, 'running');
});

for (const failure of [0, 524]) test(`Worker polls later completed jobs while an earlier job ${failure ? 'is unavailable' : 'is still processing'}`, { timeout: 5000 }, async t => {
  const { studio, body, jobs, stateFile } = setup(t);
  const first = await invoke(() => studio.generate('admin', body));
  const second = await invoke(() => studio.generate('admin', { ...body, requestId: crypto.randomUUID() }));
  const saved = JSON.parse(fs.readFileSync(stateFile('admin'), 'utf8'));
  const firstSaved = saved.items.find(item => item.id === first.id), secondSaved = saved.items.find(item => item.id === second.id);
  const remoteFirst = [...jobs.values()].find(job => job.id === firstSaved.bridgeJob.id);
  const remoteSecond = [...jobs.values()].find(job => job.id === secondSaved.bridgeJob.id);
  remoteFirst.failStatus = failure; remoteSecond.status = 'completed';
  // Start with the earlier job due first, even if requests share one clock tick.
  firstSaved.bridgeJob.lastPollAttemptAt = 1; secondSaved.bridgeJob.lastPollAttemptAt = 2;
  fs.writeFileSync(stateFile('admin'), JSON.stringify(saved));
  await invoke(() => studio.recover('admin'));
  const items = await invoke(async () => { await studio.recover('admin'); return studio.list('admin'); });
  assert.equal(items.find(item => item.id === first.id).status, 'running');
  assert.equal(items.find(item => item.id === second.id).status, 'done');
});

test('a transient Worker poll keeps public credits reserved until the recovered image is delivered', { timeout: 5000 }, async t => {
  const state = createPublicAccessState(), visitorId = 'worker-visitor';
  state.config = { providerId: 'gpu', model: MODEL, modes: { image: { providerId: 'gpu', model: MODEL } } };
  createPublicInvite(state, { id: 'invite', codeHash: 'c'.repeat(43), dailyBonusCredits: 15, permissions: { image: true }, durationMs: 86400_000, redeemUntil: Date.now() + 60000 });
  redeemPublicInvite(state, { visitorId, codeHash: 'c'.repeat(43) });
  const { studio, controls, calls } = setup(t, {
    publicAccessStore: { async getPublicAccess() { return structuredClone(state); }, async updatePublicAccess(fn) { return fn(state); } },
    moderatePublicOutput: async () => ({ allowed: true })
  });
  const login = 'public:' + visitorId;
  controls.statusFailure = 524;
  const item = await invoke(() => studio.generate(login, { kind: 'image', prompt: 'a garden', requestId: crypto.randomUUID() }, { public: true, visitorId, settingsLogin: 'admin' }));
  assert.equal(item.status, 'running'); assert.equal(publicCreditBalance(state, visitorId).spent, 0);
  assert.ok(state.visitors[visitorId].credits.reservations[item.id]);
  controls.statusFailure = 0; controls.status = 'completed';
  const done = await invoke(async () => { await studio.recover(login); return studio.list(login)[0]; });
  assert.equal(done.status, 'done'); assert.equal(publicCreditBalance(state, visitorId).spent, 0);
  await invoke(() => studio.mediaDelivered(login, visitorId, done.outputs[0].id));
  assert.ok(publicCreditBalance(state, visitorId).spent > 0);
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
});

test('an initial Worker checkpoint failure removes the unsent public job and releases its reservation', { timeout: 5000 }, async t => {
  const { default: pg } = await import('pg');
  const originalClient = pg.Client, originalDatabaseUrl = process.env.DATABASE_URL;
  const persisted = new Map(), failures = ['42501', '28P01'];
  // Reject the initial write and its first cleanup attempt. The request's final
  // checkpoint then succeeds, while the caller must still receive the original
  // permission error and no GPU submission may have been attempted.
  pg.Client = class {
    async connect() {}
    async end() {}
    async query(sql, params) {
      if (sql.startsWith('select pg_try_advisory_lock')) return { rows: [{ ok: true }] };
      if (sql.startsWith('select count(*)')) return { rows: [{ files: 0, bytes: 0 }] };
      if (sql.startsWith('select path,data')) return { rows: [] };
      if (sql.startsWith('insert into cf_original_media_files')) {
        if (failures.length) throw Object.assign(new Error('injected database failure'), { code: failures.shift() });
        persisted.set(params[1], Buffer.from(params[2]));
      }
      return { rows: [] };
    }
  };
  process.env.DATABASE_URL = 'postgresql://test:test@database.example/aicodechat';
  t.after(() => { pg.Client = originalClient; if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = originalDatabaseUrl; });
  const state = createPublicAccessState(), visitorId = crypto.randomUUID(), login = 'public:' + visitorId;
  const owner = crypto.createHash('sha256').update(login).digest('hex').slice(0, 32);
  state.config = { providerId: 'gpu', model: MODEL, modes: { image: { providerId: 'gpu', model: MODEL } } };
  createPublicInvite(state, { id: 'invite', codeHash: 'c'.repeat(43), dailyBonusCredits: 15, permissions: { image: true }, durationMs: 86400_000, redeemUntil: Date.now() + 60000 });
  redeemPublicInvite(state, { visitorId, codeHash: 'c'.repeat(43) });
  const { studio, calls } = setup(t, {
    dataDir: '/tmp/ai-code-chat',
    publicAccessStore: { async getPublicAccess() { return structuredClone(state); }, async updatePublicAccess(fn) { return fn(state); } },
    moderatePublicOutput: async () => ({ allowed: true })
  });
  t.after(() => fs.rmSync(path.join('/tmp/ai-code-chat/studio', owner), { recursive: true, force: true }));
  let receivedError;
  await invoke(async () => {
    await prepareMedia(login);
    try {
      await studio.generate(login, { kind: 'image', prompt: 'a garden', requestId: crypto.randomUUID() }, { public: true, visitorId, settingsLogin: 'admin' });
    } catch (error) { receivedError = error; }
    assert.ok(receivedError);
    assert.equal(studio.list(login).length, 0);
  });
  assert.equal(receivedError.status, 503); assert.match(receivedError.message, /DB_PERMISSION/);
  assert.equal(calls.length, 0);
  assert.deepEqual(Object.keys(state.visitors[visitorId].credits.reservations), []);
  const saved = JSON.parse(persisted.get(`studio/${owner}/state.json`).toString('utf8'));
  assert.deepEqual(saved.items, []);
});

for (const submitted of [false, true]) test(`Worker recovery ${submitted ? 'reconciles an accepted' : 'does not submit an unsent'} public intent after reservation cleanup`, { timeout: 5000 }, async t => {
  const state = createPublicAccessState(), visitorId = crypto.randomUUID(), login = 'public:' + visitorId;
  state.config = { providerId: 'gpu', model: MODEL, modes: { image: { providerId: 'gpu', model: MODEL } } };
  createPublicInvite(state, { id: 'invite', codeHash: 'c'.repeat(43), dailyBonusCredits: 15, permissions: { image: true }, durationMs: 86400_000, redeemUntil: Date.now() + 60000 });
  redeemPublicInvite(state, { visitorId, codeHash: 'c'.repeat(43) });
  const { studio, calls, controls, jobs, stateFile } = setup(t, {
    publicAccessStore: { async getPublicAccess() { return structuredClone(state); }, async updatePublicAccess(fn) { return fn(state); } },
    moderatePublicOutput: async () => ({ allowed: true })
  });
  if (submitted) controls.loseSubmit = true;
  else controls.capabilitiesFailure = 503;
  const item = await invoke(() => studio.generate(login, { kind: 'image', prompt: 'a garden', requestId: crypto.randomUUID() }, { public: true, visitorId, settingsLogin: 'admin' }));
  assert.equal(item.status, 'running');
  const saved = JSON.parse(fs.readFileSync(stateFile(login), 'utf8'));
  assert.equal(Boolean(saved.items[0].bridgeJob.submissionStartedAt), submitted);
  // Model a released reservation whose stale media intent survived a failed
  // cleanup checkpoint. The elapsed backoff must not mask the recovery check.
  delete state.visitors[visitorId].credits.reservations[item.id];
  delete saved.items[0].bridgeJob.nextResumeAt;
  fs.writeFileSync(stateFile(login), JSON.stringify(saved));
  controls.capabilitiesFailure = 0;
  const callsBeforeRecovery = calls.length;
  const recovered = await invoke(async () => { await studio.recover(login); return studio.list(login)[0]; });
  if (submitted) {
    assert.equal(recovered.status, 'running'); assert.equal(jobs.size, 1);
    assert.ok(calls.slice(callsBeforeRecovery).some(call => call.pathname.includes('/by-key/')));
    assert.equal(calls.filter(call => call.method === 'POST').length, 1);
  } else {
    assert.equal(recovered.status, 'error'); assert.equal(recovered.errorCode, 'PUBLIC_RESERVATION_MISSING');
    assert.equal(calls.length, callsBeforeRecovery); assert.equal(jobs.size, 0);
  }
});

test('a failed Worker checkpoint after GPU acceptance retains credits and reconciles without resubmitting', { timeout: 5000 }, async t => {
  const { default: pg } = await import('pg');
  const originalClient = pg.Client, originalDatabaseUrl = process.env.DATABASE_URL;
  const persisted = new Map();
  let rejectAcceptedCheckpoint = true;
  pg.Client = class {
    async connect() {}
    async end() {}
    async query(sql, params) {
      if (sql.startsWith('select pg_try_advisory_lock')) return { rows: [{ ok: true }] };
      if (sql.startsWith('select count(*)')) return { rows: [{ files: persisted.size, bytes: [...persisted.values()].reduce((sum, data) => sum + data.length, 0) }] };
      if (sql.startsWith('select path,data')) return { rows: [...persisted].map(([file, data]) => ({ path: file, data })) };
      if (sql.startsWith('insert into cf_original_media_files')) {
        if (rejectAcceptedCheckpoint && params[1].endsWith('/state.json')) {
          const state = JSON.parse(params[2].toString('utf8'));
          if (state.items.some(item => item.bridgeJob?.id)) throw Object.assign(new Error('database disconnected after GPU acceptance'), { code: '08006' });
        }
        persisted.set(params[1], Buffer.from(params[2]));
      }
      return { rows: [] };
    }
  };
  process.env.DATABASE_URL = 'postgresql://test:test@database.example/aicodechat';
  t.after(() => { pg.Client = originalClient; if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = originalDatabaseUrl; });
  const state = createPublicAccessState(), visitorId = crypto.randomUUID(), login = 'public:' + visitorId;
  const owner = crypto.createHash('sha256').update(login).digest('hex').slice(0, 32);
  const ownerDir = path.join('/tmp/ai-code-chat/studio', owner);
  state.config = { providerId: 'gpu', model: MODEL, modes: { image: { providerId: 'gpu', model: MODEL } } };
  createPublicInvite(state, { id: 'invite', codeHash: 'c'.repeat(43), dailyBonusCredits: 15, permissions: { image: true }, durationMs: 86400_000, redeemUntil: Date.now() + 60000 });
  redeemPublicInvite(state, { visitorId, codeHash: 'c'.repeat(43) });
  const { studio, calls, controls, jobs } = setup(t, {
    dataDir: '/tmp/ai-code-chat',
    publicAccessStore: { async getPublicAccess() { return structuredClone(state); }, async updatePublicAccess(fn) { return fn(state); } },
    moderatePublicOutput: async () => ({ allowed: true })
  });
  t.after(() => fs.rmSync(ownerDir, { recursive: true, force: true }));
  const response = await workerRequest(async () => {
    await prepareMedia(login);
    return json(await studio.generate(login, { kind: 'image', prompt: 'a garden', requestId: crypto.randomUUID() }, { public: true, visitorId, settingsLogin: 'admin' }));
  });
  assert.equal(response.status, 503); await response.text();
  const disk = JSON.parse(persisted.get(`studio/${owner}/state.json`).toString('utf8')), intent = disk.items[0];
  assert.equal(intent.status, 'running'); assert.ok(intent.bridgeJob.submissionStartedAt); assert.equal(intent.bridgeJob.id, undefined);
  assert.ok(state.visitors[visitorId].credits.reservations[intent.id]);
  assert.equal(publicCreditBalance(state, visitorId).spent, 0); assert.equal(jobs.size, 1);
  // Discard this invocation's temporary files, then hydrate only committed data.
  fs.rmSync(ownerDir, { recursive: true, force: true });
  rejectAcceptedCheckpoint = false; controls.status = 'completed';
  const done = await invoke(async () => { await prepareMedia(login); await studio.recover(login); return studio.list(login)[0]; });
  assert.equal(done.status, 'done'); assert.equal(done.id, intent.id); assert.equal(done.outputs.length, 1);
  assert.ok(calls.some(call => call.pathname.includes('/by-key/')));
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
  assert.ok(state.visitors[visitorId].credits.reservations[intent.id].outputs[done.outputs[0].id]);
});

test('Worker Manga retains its completion callback and synchronous Bridge execution', { timeout: 5000 }, async t => {
  const { studio, body, controls, calls } = setup(t);
  controls.nextStatuses = ['processing', 'completed'];
  const settled = [];
  // An actual Worker request keeps the poll timer alive. Node's timer unref()
  // needs a live handle while this service-only test stands in for that request.
  const keepAlive = setTimeout(() => {}, 5000); t.after(() => clearTimeout(keepAlive));
  const result = await invoke(() => studio.generate('admin', body, { ephemeral: true, onSettled: ({ item }) => { settled.push(item); } }));
  assert.equal(result.status, 'done'); assert.equal(settled.length, 1); assert.equal(settled[0].id, result.id);
  assert.equal(calls.filter(call => /^\/v1\/images\/jobs\/[^/]+$/.test(call.pathname)).length, 2);
});

test('delete skips an active reference but allows unrelated results during generation',async t=>{
  const {studio,body,controls}=setup(t);
  controls.status='completed';
  const reference=await invoke(()=>studio.generate('admin',body));
  const other=await invoke(()=>studio.generate('admin',{...body,requestId:crypto.randomUUID()}));
  controls.status='processing';
  const job=await invoke(()=>studio.generate('admin',{...body,requestId:crypto.randomUUID(),refIds:[reference.outputs[0].id]}));
  const remaining=await invoke(()=>{
    assert.throws(()=>studio.remove('admin',reference.id),{status:409});
    assert.throws(()=>studio.remove('admin',job.id),{status:409});
    studio.remove('admin',other.id);
    assert.equal(studio.removeAll('admin').removed,0);
    return studio.list('admin');
  });
  assert.deepEqual(remaining.map(item=>item.id),[reference.id,job.id]);
});
