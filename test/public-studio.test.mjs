import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStudio } from '../studio.js';
import { createPublicAccessState, createPublicInvite, publicCreditBalance, redeemPublicInvite } from '../public-access.mjs';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
const MP4 = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]);
const MEDIA_ID = '11111111-1111-4111-8111-111111111111';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function publicSetup({ handler, moderator, credits = 15 } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-studio-'));
  const visitorId = 'visitor-hash';
  let accessState = createPublicAccessState();
  accessState.config = {
    enabled: true, providerId: 'provider-1', model: 'gpt-image-1',
    modes: {
      image: { providerId: 'provider-1', model: 'gpt-image-1' },
      video: { providerId: 'provider-1', model: 'sora-2' },
      swap: { providerId: 'provider-1', model: 'gpt-image-1' }
    }
  };
  const codeHash = 'c'.repeat(43);
  createPublicInvite(accessState, {
    id: 'credit-invite', codeHash, dailyBonusCredits: credits,
    permissions: { image: true, video: true, swap: true },
    durationMs: 24 * 60 * 60 * 1000, redeemUntil: Date.now() + 60_000
  });
  redeemPublicInvite(accessState, { visitorId, codeHash });
  const publicAccessStore = {
    async getPublicAccess() { return structuredClone(accessState); },
    async updatePublicAccess(mutator) {
      const next = structuredClone(accessState);
      const result = mutator(next);
      accessState = next;
      return result;
    }
  };
  const studio = createStudio({
    dataDir, publicAccessStore, moderatePublicOutput: moderator === null ? undefined : moderator || (async () => ({ allowed: true })),
    loadSettings: async () => ({ providers: [{ id: 'provider-1', name: 'Test image provider', type: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'test-key' }] }),
    resolveProvider: p => ({ type: 'openai', base: 'https://api.example.com/v1', key: 'test-key', model: p.model }),
    assertPublic: async () => {},
    fetchImpl: handler || (async () => json({ data: [{ b64_json: PNG.toString('base64') }] }))
  });
  return { studio, dataDir, visitorId, publicAccessStore, getAccessState: () => accessState };
}

async function waitFor(studio, login, id) {
  for (let i = 0; i < 200; i++) {
    const item = studio.list(login).find(row => row.id === id);
    if (item && item.status !== 'running') return item;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('public image job did not finish');
}

test('public Studio uses configured provider, reserves credits, charges only after image delivery, and expires outputs', async () => {
  const { studio, dataDir, visitorId, getAccessState } = publicSetup();
  const login = `public:${visitorId}`;
  const started = await studio.generate(login, {
    kind: 'image', model: 'forged-model', prompt: 'a quiet mountain landscape', n: 1, aspect: '1:1'
  }, { public: true, visitorId, settingsLogin: 'admin' });
  const finished = await waitFor(studio, login, started.id);
  assert.equal(finished.status, 'done');
  assert.equal(finished.model, 'gpt-image-1');
  assert.equal(finished.expiresAt - finished.finishedAt, 15 * 60 * 1000);
  const reservation = getAccessState().visitors[visitorId].credits.reservations[started.id];
  assert.equal(Object.keys(reservation.outputs).length, 1);
  assert.equal(publicCreditBalance(getAccessState(), visitorId).spent, 0);
  assert.equal(publicCreditBalance(getAccessState(), visitorId).reserved, 5);

  const media = studio.media(login, finished.outputs[0].id);
  assert.equal(media.isPublic, true);
  assert.equal(fs.existsSync(media.file), true);
  assert.equal(await studio.mediaDelivered(login, visitorId, finished.outputs[0].id), true);
  assert.equal(await studio.mediaDelivered(login, visitorId, finished.outputs[0].id), false);
  assert.equal(publicCreditBalance(getAccessState(), visitorId).spent, 5);

  const statePath = path.join(dataDir, 'studio', fs.readdirSync(path.join(dataDir, 'studio'))[0], 'state.json');
  const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  saved.items[0].expiresAt = Date.now() - 1;
  fs.writeFileSync(statePath, JSON.stringify(saved));
  const restartedStudio = createStudio({
    dataDir, publicAccessStore: { getPublicAccess: async () => getAccessState(), updatePublicAccess: async fn => fn(getAccessState()) },
    moderatePublicOutput: async () => ({ allowed: true }),
    loadSettings: async () => ({ providers: [] }), resolveProvider: p => ({ type: 'openai', base: 'https://api.example.com/v1', key: 'test-key', model: p.model }),
    assertPublic: async () => {}, fetchImpl: async () => json({ data: [{ b64_json: PNG.toString('base64') }] })
  });
  assert.equal(restartedStudio.list(login).length, 0);
  assert.equal(fs.existsSync(media.file), false);
});

test('public generation fails closed before spending when no output scanner is configured', async () => {
  let calls = 0;
  const { studio, visitorId, getAccessState } = publicSetup({ moderator: null, handler: async () => { calls++; return json({}); } });
  await assert.rejects(studio.generate(`public:${visitorId}`, { prompt: 'a garden', kind: 'image' },
    { public: true, visitorId, settingsLogin: 'admin' }), error => error.status === 503);
  assert.equal(calls, 0);
  assert.equal(publicCreditBalance(getAccessState(), visitorId).available, 15);
});

test('public media remains available without a global toggle and admin jobs still use no visitor credits', async () => {
  const { studio, visitorId, getAccessState } = publicSetup();
  getAccessState().config.enabled = false;
  const publicLogin = `public:${visitorId}`;
  const publicJob = await studio.generate(publicLogin, { kind: 'image', prompt: 'a peaceful valley' }, {
    public: true, visitorId, settingsLogin: 'admin'
  });
  const publicFinished = await waitFor(studio, publicLogin, publicJob.id);
  assert.equal(publicFinished.status, 'done');
  await studio.mediaDelivered(publicLogin, visitorId, publicFinished.outputs[0].id);
  assert.equal(getAccessState().visitors[visitorId].credits.spent, 5);
  const started = await studio.generate('admin', { kind: 'image', prompt: 'a peaceful valley' }, {
    public: true, admin: true, visitorId, settingsLogin: 'admin'
  });
  const finished = await waitFor(studio, 'admin', started.id);
  assert.equal(finished.status, 'done');
  assert.equal(getAccessState().visitors[visitorId].credits.spent, 5);
  assert.equal(studio.list(`public:${visitorId}`).length, 1);
  assert.equal(studio.list('admin').length, 1);
});

test('public video is moderated and charges five credits per five seconds only after delivery', async () => {
  const seen = [];
  const { studio, visitorId, getAccessState } = publicSetup({
    handler: async () => new Response(MP4, { headers: { 'content-type': 'video/mp4' } }),
    moderator: async (_buffer, context) => { seen.push(context.mime); return { allowed: true }; }
  });
  const login = `public:${visitorId}`;
  const started = await studio.generate(login, { kind: 'video', prompt: 'A quiet landscape', seconds: 10, aspect: '16:9' },
    { public: true, visitorId, settingsLogin: 'admin' });
  const finished = await waitFor(studio, login, started.id);
  assert.equal(finished.status, 'done');
  assert.deepEqual(seen, ['video/mp4']);
  assert.equal(publicCreditBalance(getAccessState(), visitorId).reserved, 10);
  assert.equal(await studio.mediaDelivered(login, visitorId, finished.outputs[0].id), true);
  assert.equal(publicCreditBalance(getAccessState(), visitorId).spent, 10);
});

test('public face-swap uploads are scanned and removed when rejected', async () => {
  const { studio, visitorId } = publicSetup({ moderator: async () => ({ allowed: false }) });
  const login = `public:${visitorId}`;
  await assert.rejects(studio.upload(login, {
    name: 'face.png', slot: 'face', data: PNG.toString('base64')
  }, { public: true, visitorId, provider: { base: 'https://bridge.example', key: 'test-key' } }), error => error.status === 422);
  assert.equal(studio.media(login, MEDIA_ID), null);
  await assert.rejects(studio.upload(login, {
    name: 'reference.png', slot: '', data: PNG.toString('base64')
  }, { public: true, visitorId }), error => error.status === 400);
});

test('public image/video reference uploads are scanned, private to the visitor, and expire after 15 minutes', async () => {
  const requests = [];
  const { studio, visitorId, getAccessState } = publicSetup({
    handler: async url => { requests.push(url); return json({ data: [{ b64_json: PNG.toString('base64') }] }); }
  });
  const login = `public:${visitorId}`;
  const otherCodeHash = 'e'.repeat(43);
  createPublicInvite(getAccessState(), {
    id: 'other-credit-invite', codeHash: otherCodeHash, dailyBonusCredits: 15,
    permissions: { image: true }, durationMs: 24 * 60 * 60 * 1000, redeemUntil: Date.now() + 60_000
  });
  redeemPublicInvite(getAccessState(), { visitorId: 'other-visitor', codeHash: otherCodeHash });
  const upload = await studio.upload(login, {
    name: 'reference.png', slot: 'reference', data: PNG.toString('base64')
  }, { public: true, visitorId, provider: { base: 'https://bridge.example/v1', key: 'test-key' } });
  const media = studio.media(login, upload.id);
  assert.equal(media.isPublic, true);
  assert.ok(media.expiresAt - Date.now() <= 15 * 60 * 1000);
  await assert.rejects(studio.generate('public:other-visitor', {
    kind: 'image', prompt: 'a landscape', refIds: [upload.id]
  }, { public: true, visitorId: 'other-visitor', settingsLogin: 'admin' }), error => error.status === 404);
  const started = await studio.generate(login, {
    kind: 'image', prompt: 'a landscape based on the reference', refIds: [upload.id]
  }, { public: true, visitorId, settingsLogin: 'admin' });
  const finished = await waitFor(studio, login, started.id);
  assert.equal(finished.status, 'done');
  assert.match(requests[0], /\/images\/edits$/);
});

test('an adult invite does not enable NSFW face swaps for public users', async () => {
  let providerCalls = 0;
  const { studio, visitorId, getAccessState } = publicSetup({
    handler: async () => { providerCalls++; return json({ data: [{ b64_json: PNG.toString('base64') }] }); }
  });
  const creditGrants = getAccessState().visitors[visitorId].grants; // เครดิตจากรหัสเชิญต้องคงอยู่
  getAccessState().visitors[visitorId] = {
    createdAt: Date.now(), lastSeenAt: Date.now(), grants: { ...creditGrants, adult: { nsfw: true, expiresAt: Date.now() + 3600_000 } },
    redeemedInvites: {}, credits: { periodStartedAt: Date.now(), spent: 0, reservations: {} }
  };
  await assert.rejects(studio.generate(`public:${visitorId}`, {
    kind: 'swap', prompt: 'nude adult portrait', consent: true
  }, { public: true, visitorId, settingsLogin: 'admin' }), error => error.status === 403);
  assert.equal(providerCalls, 0);
  assert.equal(publicCreditBalance(getAccessState(), visitorId).available, 15);
});

test('revoking adult permission while a public generation runs prevents delivery and releases credits', async () => {
  let finish;
  const gate = new Promise(resolve => { finish = resolve; });
  const { studio, visitorId, getAccessState } = publicSetup({ handler: async () => { await gate; return json({ data: [{ b64_json: PNG.toString('base64') }] }); } });
  publicCreditBalance(getAccessState(), visitorId);
  getAccessState().visitors[visitorId].grants.test = { nsfw: true, expiresAt: Date.now() + 3_600_000 };
  const started = await studio.generate(`public:${visitorId}`, { prompt: 'adult nude portrait', nsfwAllowed: true },
    { public: true, visitorId, settingsLogin: 'admin' });
  delete getAccessState().visitors[visitorId].grants.test; // เพิกถอนเฉพาะสิทธิ์ผู้ใหญ่ เครดิตจากรหัสเชิญยังอยู่
  finish();
  const result = await waitFor(studio, `public:${visitorId}`, started.id);
  assert.equal(result.status, 'error');
  assert.equal(result.outputs.length, 0);
  assert.equal(publicCreditBalance(getAccessState(), visitorId).available, 15);
});

test('revoking a public mode permission while work runs prevents delivery and refunds the reservation', async () => {
  let finish;
  const gate = new Promise(resolve => { finish = resolve; });
  const { studio, visitorId, getAccessState } = publicSetup({
    handler: async () => { await gate; return json({ data: [{ b64_json: PNG.toString('base64') }] }); }
  });
  const started = await studio.generate(`public:${visitorId}`, {
    kind: 'image', prompt: 'a peaceful garden'
  }, { public: true, visitorId, settingsLogin: 'admin' });
  getAccessState().visitors[visitorId].grants['credit-invite'].permissions.image = false;
  finish();
  const result = await waitFor(studio, `public:${visitorId}`, started.id);
  assert.equal(result.status, 'error');
  assert.equal(result.outputs.length, 0);
  assert.equal(publicCreditBalance(getAccessState(), visitorId).available, 15);
});

test('public prompt blocks happen before reservation and failed generations release credits', async () => {
  let providerCalls = 0;
  const failFetch = async () => { providerCalls++; return json({ error: { message: 'provider rejected request' } }, 400); };
  const { studio, visitorId, getAccessState } = publicSetup({ handler: failFetch });
  await assert.rejects(
    studio.generate(`public:${visitorId}`, { kind: 'image', model: 'x', prompt: 'nude adult portrait' }, { public: true, visitorId, settingsLogin: 'admin' }),
    error => error.status === 403
  );
  assert.equal(providerCalls, 0);
  assert.equal(Object.keys(getAccessState().visitors[visitorId].credits.reservations).length, 0);

  const started = await studio.generate(`public:${visitorId}`, {
    kind: 'image', model: 'x', prompt: 'a sunny garden', n: 1
  }, { public: true, visitorId, settingsLogin: 'admin' });
  const finished = await waitFor(studio, `public:${visitorId}`, started.id);
  assert.equal(finished.status, 'error');
  assert.equal(getAccessState().visitors[visitorId].credits.reservations[started.id], undefined);
  assert.equal(publicCreditBalance(getAccessState(), visitorId).available, 15);
});

test('public output moderation rejection removes output and refunds the full reservation', async () => {
  const { studio, visitorId, getAccessState } = publicSetup({ moderator: async () => ({ allowed: false }) });
  const started = await studio.generate(`public:${visitorId}`, {
    kind: 'image', model: 'x', prompt: 'a safe landscape', n: 1
  }, { public: true, visitorId, settingsLogin: 'admin' });
  const finished = await waitFor(studio, `public:${visitorId}`, started.id);
  assert.equal(finished.status, 'error');
  assert.match(finished.error, /ไม่หักเครดิต/);
  assert.deepEqual(finished.outputs, []);
  assert.equal(getAccessState().visitors[visitorId].credits.reservations[started.id], undefined);
  assert.equal(publicCreditBalance(getAccessState(), visitorId).available, 15);
});

test('public user with mode permission but no invite credits is refused before any provider call', async () => {
  let calls = 0;
  const { studio, visitorId, getAccessState } = publicSetup({ credits: 0, handler: async () => { calls++; return json({}); } });
  await assert.rejects(studio.generate(`public:${visitorId}`, { prompt: 'a garden', kind: 'image' },
    { public: true, visitorId, settingsLogin: 'admin' }), error => error.status === 402 && /รหัสเชิญ/.test(error.message));
  assert.equal(calls, 0);
  assert.equal(publicCreditBalance(getAccessState(), visitorId).available, 0);
});

test('public image, video, swap, and upload endpoints reject missing mode rights even if safety flags are forged', async () => {
  let providerCalls = 0;
  const { studio, visitorId, getAccessState } = publicSetup({
    handler: async () => { providerCalls++; return json({ data: [{ b64_json: PNG.toString('base64') }] }); }
  });
  const grant = getAccessState().visitors[visitorId].grants['credit-invite'];
  grant.permissions = { image: false, video: false, swap: false, nsfw: true };
  grant.nsfw = true;
  for (const kind of ['image', 'video', 'swap']) {
    await assert.rejects(studio.generate(`public:${visitorId}`, {
      kind, prompt: 'a quiet landscape', consent: true, nsfwAllowed: true
    }, { public: true, visitorId, settingsLogin: 'admin', skipPublicSafety: true }),
    error => error.status === 403);
  }
  await assert.rejects(studio.upload(`public:${visitorId}`, {
    name: 'reference.png', slot: 'reference', data: PNG.toString('base64')
  }, { public: true, visitorId, skipPublicSafety: true }), error => error.status === 403);
  assert.equal(providerCalls, 0);
  assert.equal(publicCreditBalance(getAccessState(), visitorId).available, 15);
});
