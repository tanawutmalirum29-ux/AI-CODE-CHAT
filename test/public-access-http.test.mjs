import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import crypto from 'node:crypto';
import { createServer } from 'node:http';

const root = fileURLToPath(new URL('..', import.meta.url));

test('public/admin roles, invite rights, and public config persist without exposing invite codes', { timeout: 40000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'public-access-test-'));
  const password = crypto.randomBytes(24).toString('hex');
  const sessionSecret = crypto.randomBytes(32).toString('hex');
  let child;
  let moderationReady = true;
  let moderationCalls = 0;
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR42mOsWHCCgYGBiYGBgYGBAQAWWgHks5ChOwAAAABJRU5ErkJggg==';
  const provider = createServer((req, res) => {
    req.resume();
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/moderation') {
      moderationCalls++;
      res.statusCode = moderationReady ? 200 : 503;
      return res.end(JSON.stringify(moderationReady ? { safe: true, nsfw_probability: 0 } : { error: 'scanner unavailable' }));
    }
    if (req.url === '/v1/images/generations' || req.url === '/v1/images/edits') return res.end(JSON.stringify({ data: [{ b64_json: image }] }));
    res.statusCode = 404; res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const providerBase = `http://127.0.0.1:${provider.address().port}/v1`;
  t.after(() => new Promise(resolve => provider.close(resolve)));

  async function startServer() {
    child = spawn(process.execPath, ['--input-type=module', '-e',
      "import { app } from './server.js'; app.listen(0, '127.0.0.1', function () { process.send({ port: this.address().port }); });"
    ], {
      cwd: root,
      env: {
        ...process.env, NODE_ENV: 'test', STORAGE_DRIVER: 'file', DATA_DIR: dir,
        SESSION_SECRET: sessionSecret, DATA_KEY: '', ADMIN_USERNAME: 'gallery-admin',
        ADMIN_PASSWORD: password, APP_PASSWORD: '', ALLOW_PRIVATE_URLS: '1',
        RUNPOD_IMAGE_BASE_URL: 'https://pod-8001.proxy.runpod.net/v1',
        RUNPOD_IMAGE_API_KEY: 'env-provider-key-not-real-test-fixture'
      },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    const ready = await Promise.race([
      once(child, 'message').then(([message]) => message),
      once(child, 'exit').then(() => { throw new Error('Test HTTP server exited before ready'); }),
      new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('Test HTTP server startup timeout')), 10000); timer.unref(); })
    ]);
    return `http://127.0.0.1:${ready.port}`;
  }

  async function stopServer() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
  }

  t.after(async () => { await stopServer(); await rm(dir, { recursive: true, force: true }); });

  const base = await startServer();
  const get = (url, options = {}, cookie = '') => fetch(base + url, {
    ...options, headers: { ...(cookie ? { cookie } : {}), ...(options.headers || {}) }
  });
  const home = await get('/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /ไม่ต้องสร้างบัญชี/);
  const adminPage = await get('/admin');
  assert.equal(adminPage.status, 200);
  assert.match(await adminPage.text(), /เข้าสู่ระบบแอดมิน/);
  const adminStudioPage = await get('/admin/studio');
  assert.equal(adminStudioPage.status, 200);
  assert.match(await adminStudioPage.text(), /พื้นที่ส่วนตัวของแอดมิน/);
  assert.equal((await get('/index.html', { redirect: 'manual' })).status, 302);

  const publicMeResponse = await get('/api/public/me');
  assert.equal(publicMeResponse.status, 200);
  const publicCookie = publicMeResponse.headers.get('set-cookie').split(';')[0];
  const publicMe = await publicMeResponse.json();
  assert.equal(publicMe.credits.limit, 0, 'ผู้ใช้ทั่วไปเริ่มที่ 0 เครดิต');
  assert.equal(publicMe.credits.available, 0);
  assert.equal(publicMe.config.enabled, true);
  assert.equal((await get('/api/prompts', {}, publicCookie)).status, 401);
  assert.equal((await get('/api/admin/invites')).status, 401);
  assert.equal((await get('/api/admin/system-status')).status, 401);
  assert.equal((await get('/api/admin/public-config/verify-moderation', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
  })).status, 401);

  const badLogin = await get('/api/auth/admin/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'someone-else', password })
  });
  assert.equal(badLogin.status, 401);
  const login = await get('/api/auth/admin/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'gallery-admin', password })
  });
  assert.equal(login.status, 200);
  const adminCookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await (await get('/api/me', {}, adminCookie)).json()).role, 'admin');
  const initialProviderSettings = await (await get('/api/admin/public-config', {}, adminCookie)).json();
  const envProvider = initialProviderSettings.providers.find(provider => provider.id === 'runpod-image-env');
  assert.ok(envProvider);
  assert.equal(envProvider.hasEnvKey, true);
  assert.equal(envProvider.hasKey, false);
  assert.equal('apiKey' in envProvider, false);
  assert.equal(JSON.stringify(envProvider).includes('env-provider-key-not-real-test-fixture'), false);

  const createdResponse = await get('/api/admin/invites', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      label: 'ทดสอบสิทธิ์', dailyBonusCredits: 10, durationHours: 6,
      redeemHours: 12, maxUses: 2, nsfw: true,
      permissions: { image: true, video: false, swap: false, nsfw: true }
    })
  }, adminCookie);
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  assert.match(created.code, /^[A-Z2-9]{20}$/);
  assert.equal(created.invite.nsfw, true);
  assert.deepEqual(created.invite.permissions, { image: true, video: false, swap: false, nsfw: true });
  assert.equal(created.invite.dailyBonusCredits, 10);
  const storedAfterCreate = await readFile(path.join(dir, 'db.json'), 'utf8');
  assert.equal(storedAfterCreate.includes(created.code), false);

  const redeemResponse = await get('/api/public/invite/redeem', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: created.code.toLowerCase() })
  }, publicCookie);
  assert.equal(redeemResponse.status, 200);
  const entitled = await (await get('/api/public/me', {}, publicCookie)).json();
  assert.equal(entitled.credits.limit, 10);
  assert.equal(entitled.credits.available, 10);
  assert.equal(entitled.entitlements.image, true);
  assert.equal(entitled.entitlements.video, false);
  assert.equal(entitled.entitlements.nsfw, true);

  const disabled = await get(`/api/admin/invites/${created.invite.id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false })
  }, adminCookie);
  assert.equal(disabled.status, 200);
  const revoked = await (await get('/api/public/me', {}, publicCookie)).json();
  assert.equal(revoked.credits.limit, 0);
  assert.equal(revoked.entitlements.nsfw, false);

  const settings = await get('/api/settings', {}, adminCookie);
  assert.equal(settings.status, 200);
  const providerSettings = await get('/api/settings', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      cur: 0, sys: '', amode: 'off',
      providers: [{
        id: 'test-image-provider', name: 'Test image provider', type: 'openai',
        baseUrl: providerBase, model: 'gpt-image-1',
        apiKey: 'test-key-not-a-real-credential'
      }]
    })
  }, adminCookie);
  assert.equal(providerSettings.status, 200);
  // The new Studio reuses the existing image provider/model without a second manual setup.
  const inheritedConfig = await (await get('/api/admin/public-config', {}, adminCookie)).json();
  assert.deepEqual(inheritedConfig.config.modes.image, { providerId: 'test-image-provider', model: 'gpt-image-1' });
  assert.equal(inheritedConfig.config.moderationProviderId, 'test-image-provider');
  const inheritedPublicMe = await (await get('/api/public/me', {}, publicCookie)).json();
  assert.deepEqual(inheritedPublicMe.config.modes.image, { enabled: false, configured: true, authorized: false });
  assert.equal(JSON.stringify(inheritedPublicMe).includes('test-key-not-a-real-credential'), false);
  const configured = await get('/api/admin/public-config', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, providerId: 'test-image-provider', model: 'gpt-image-1' })
  }, adminCookie);
  assert.equal(configured.status, 200);
  assert.equal((await (await get('/api/public/me')).json()).config.enabled, true);
  const multimode = await get('/api/admin/public-config', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      enabled: true, moderationProviderId: 'test-image-provider',
      modes: {
        image: { providerId: 'test-image-provider', model: 'gpt-image-1' },
        video: { providerId: 'test-image-provider', model: 'sora-2' },
        swap: { providerId: 'test-image-provider', model: 'gpt-image-1' }
      }
    })
  }, adminCookie);
  assert.equal(multimode.status, 200, await multimode.text());
  const modes = (await (await get('/api/public/me')).json()).config.modes;
  assert.deepEqual(modes, {
    image: { enabled: false, configured: true, authorized: false },
    video: { enabled: false, configured: true, authorized: false },
    swap: { enabled: false, configured: true, authorized: false }
  });
  // A fresh visitor has no feature entitlement; the server refuses the request before credit checks.
  const fresh = await get('/api/public/me');
  const freshCookie = fresh.headers.get('set-cookie').split(';')[0];
  assert.equal((await fresh.json()).entitlements.nsfw, false);
  moderationReady = false;
  const noCredit = await get('/api/public/studio/generate', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'image', prompt: 'nude adult portrait', n: 1, nsfwAllowed: true })
  }, freshCookie);
  assert.equal(noCredit.status, 403, await noCredit.clone().text());
  assert.match((await noCredit.json()).error, /สิทธิ์/);
  const unauthorizedUpload = await get('/api/public/studio/upload', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'reference.png', slot: 'reference', data: `data:image/png;base64,${image}` })
  }, freshCookie);
  assert.equal(unauthorizedUpload.status, 403);
  const creditInviteResponse = await get('/api/admin/invites', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      label: 'เครดิตทดสอบ', dailyBonusCredits: 15, durationHours: 6, redeemHours: 12,
      maxUses: 1, permissions: { image: true, video: false, swap: false, nsfw: false }
    })
  }, adminCookie);
  assert.equal(creditInviteResponse.status, 201);
  const creditInvite = await creditInviteResponse.json();
  const creditRedeem = await get('/api/public/invite/redeem', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: creditInvite.code })
  }, freshCookie);
  assert.equal(creditRedeem.status, 200, await creditRedeem.clone().text());
  assert.equal((await (await get('/api/public/me', {}, freshCookie)).json()).credits.available, 15);
  const allowedModes = (await (await get('/api/public/me', {}, freshCookie)).json()).config.modes;
  assert.deepEqual(allowedModes.image, { enabled: true, configured: true, authorized: true });
  assert.deepEqual(allowedModes.video, { enabled: false, configured: true, authorized: false });
  const binary = {
    method:'POST', headers:{'content-type':'image/png','x-upload-slot':'reference','x-upload-name':'test.png','x-upload-id':'http-test-001'},
    body: Buffer.from(image,'base64')
  };
  const privateUpload = await get('/api/studio/upload',binary,adminCookie);
  assert.equal(privateUpload.status,200);
  const privateImage = await privateUpload.json();
  const privateRead = await get('/api/studio/media/'+privateImage.id,{},adminCookie);
  assert.deepEqual(Buffer.from(await privateRead.arrayBuffer()),binary.body);
  assert.equal(moderationCalls,0,'a private attachment must never contact the provider');
  const unavailable = await get('/api/public/studio/upload',binary,freshCookie);
  assert.equal(unavailable.status,503);
  assert.equal(unavailable.headers.get('retry-after'),'1');
  const problem = await unavailable.json();
  assert.equal(problem.code,'UPLOAD_SCANNER_UNAVAILABLE');
  assert.equal(problem.retryable,true);
  assert.doesNotMatch(problem.error,/scanner unavailable|test-key|127\.0\.0\.1/);
  assert.equal(moderationCalls,1);
  assert.equal((await (await get('/api/public/me',{},freshCookie)).json()).credits.available,15);
  moderationReady = true;
  const reference = await get('/api/public/studio/upload', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'reference.png', slot: 'reference', data: `data:image/png;base64,${image}` })
  }, freshCookie);
  assert.equal(reference.status, 201, await reference.clone().text());
  const generation = await get('/api/public/studio/generate', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'image', prompt: 'a quiet landscape', n: 1, refIds: [(await reference.json()).id] })
  }, freshCookie);
  assert.equal(generation.status, 200, await generation.clone().text());
  const jobId = (await generation.json()).item.id;
  let result;
  for (let i = 0; i < 100; i++) {
    const jobs = await (await get('/api/public/studio/items', {}, freshCookie)).json();
    result = jobs.items.find(item => item.id === jobId);
    if (result?.status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(result.status, 'done', result.error);
  assert.equal(moderationCalls, 3, 'failed and successful reference uploads plus generated output must be moderated');
  const delivered = await get(`/api/public/studio/media/${result.outputs[0].id}`, {}, freshCookie);
  assert.equal(delivered.status, 200); await delivered.arrayBuffer();
  const freshBalance = await (await get('/api/public/me', {}, freshCookie)).json();
  assert.equal(freshBalance.credits.spent, 5);

  // Public access has no global off switch; saving models never depends on a scanner probe.
  const savedModes = {
    image: { providerId: 'test-image-provider', model: 'gpt-image-1' },
    video: { providerId: 'test-image-provider', model: 'sora-2' },
    swap: { providerId: 'test-image-provider', model: 'gpt-image-1' }
  };
  const save = enabled => get('/api/admin/public-config', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled, modes: savedModes, moderationProviderId: 'test-image-provider' })
  }, adminCookie);
  assert.equal((await save(false)).status, 200);
  const disabledConfig = await (await get('/api/admin/public-config', {}, adminCookie)).json();
  assert.deepEqual(disabledConfig.config.modes, savedModes);
  assert.equal(disabledConfig.config.enabled, true);
  moderationReady = false;
  assert.equal((await save(true)).status, 200);
  assert.equal((await (await get('/api/public/me')).json()).config.enabled, true);
  moderationReady = true;
  assert.equal((await save(true)).status, 200);
  const serverStatus = await (await get('/api/admin/system-status', {}, adminCookie)).json();
  assert.equal(serverStatus.publicStudio.enabled, true);
  assert.equal(serverStatus.publicStudio.modes.image.ready, true);

  // A single browser may carry both cookies. The public API must always use
  // the signed visitor identity, while the admin Studio uses the admin login.
  const adminJobResponse = await get('/api/studio/generate', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      kind: 'image', model: 'gpt-image-1', prompt: 'admin private image',
      provider: { id: 'test-image-provider', type: 'openai', baseUrl: providerBase }
    })
  }, adminCookie);
  assert.equal(adminJobResponse.status, 200, await adminJobResponse.clone().text());
  const adminJobId = (await adminJobResponse.json()).item.id;
  let adminItems;
  for (let i = 0; i < 100; i++) {
    adminItems = await (await get('/api/studio/items', {}, adminCookie)).json();
    if (adminItems.items.find(item => item.id === adminJobId)?.status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const adminJob = adminItems.items.find(item => item.id === adminJobId);
  assert.equal(adminJob.status, 'done', adminJob.error);
  const combinedCookies = `${adminCookie}; ${freshCookie}`;
  const publicMeWithAdminSession = await (await get('/api/public/me', {}, combinedCookies)).json();
  assert.equal(publicMeWithAdminSession.admin, undefined);
  assert.equal(publicMeWithAdminSession.credits.spent, 5);
  const publicItemsWithAdminSession = await (await get('/api/public/studio/items', {}, combinedCookies)).json();
  assert.equal(publicItemsWithAdminSession.items.some(item => item.id === adminJobId), false);
  assert.equal((await get(`/api/public/studio/media/${adminJob.outputs[0].id}`, {}, combinedCookies)).status, 404);
  const adminMedia = await get(`/api/studio/media/${adminJob.outputs[0].id}`, {}, adminCookie);
  assert.equal(adminMedia.status, 200); await adminMedia.arrayBuffer();
  assert.equal((await (await get('/api/studio/items', {}, adminCookie)).json()).items.some(item => item.id === jobId), false);
  const secondPublicJobResponse = await get('/api/public/studio/generate', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'image', prompt: 'public image beside admin', n: 1 })
  }, combinedCookies);
  assert.equal(secondPublicJobResponse.status, 200, await secondPublicJobResponse.clone().text());
  const secondPublicJobId = (await secondPublicJobResponse.json()).item.id;
  let secondPublicJob;
  for (let i = 0; i < 100; i++) {
    const rows = await (await get('/api/public/studio/items', {}, combinedCookies)).json();
    secondPublicJob = rows.items.find(item => item.id === secondPublicJobId);
    if (secondPublicJob?.status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(secondPublicJob.status, 'done', secondPublicJob.error);
  const secondPublicMedia = await get(`/api/public/studio/media/${secondPublicJob.outputs[0].id}`, {}, combinedCookies);
  assert.equal(secondPublicMedia.status, 200); await secondPublicMedia.arrayBuffer();
  const combinedBalance = await (await get('/api/public/me', {}, combinedCookies)).json();
  assert.equal(combinedBalance.credits.spent, 10);
  const privateItemsAfterPublicGeneration = await (await get('/api/studio/items', {}, adminCookie)).json();
  assert.equal(privateItemsAfterPublicGeneration.items.some(item => item.id === secondPublicJobId), false);

  // A removed generator and scanner used to leave nonempty IDs and fail
  // every public upload. Repair the scanner independently of the generator.
  const putProviders = providers => get('/api/settings',{
    method:'PUT', headers:{'content-type':'application/json'},body:JSON.stringify({cur:0,sys:'',amode:'off',providers})
  }, adminCookie);
  const scanner = {id:'scanner-only',name:'scanner',type:'openai',baseUrl:providerBase,model:'gpt-4o',apiKey:'test-key'};
  assert.equal((await putProviders([scanner])).status,200);
  const stale = await get('/api/public/studio/upload',binary,combinedCookies);
  assert.equal(stale.status,503);
  const staleError = await stale.json();
  assert.equal(staleError.code,'UPLOAD_SCANNER_CONFIG');
  assert.equal(staleError.retryable,false);
  assert.equal((await (await get('/api/public/me',{},freshCookie)).json()).config.modes.image.configured,false);
  const repaired = await get('/api/admin/public-config',{
    method:'PUT', headers:{'content-type':'application/json'},
    body:JSON.stringify({scope:'scanner',moderationProviderId:scanner.id})
  }, adminCookie);
  assert.equal(repaired.status,200);
  assert.deepEqual((await repaired.json()).config.modes,savedModes);
  const uploadsBefore = moderationCalls;
  const upload = await get('/api/public/studio/upload',binary,combinedCookies);
  assert.equal(upload.status,201,await upload.clone().text());
  assert.equal(moderationCalls,uploadsBefore+1);
  const pubImage = await upload.json();
  assert.notEqual(pubImage.id,privateImage.id);
  const pubRead = await get('/api/public/studio/media/'+pubImage.id,{},freshCookie);
  assert.deepEqual(Buffer.from(await pubRead.arrayBuffer()),binary.body);
  assert.equal((await get('/api/public/studio/media/'+privateImage.id,{},combinedCookies)).status,404);
  assert.equal((await get('/api/studio/media/'+pubImage.id,{},adminCookie)).status,404);
  assert.equal((await (await get('/api/public/me',{},freshCookie)).json()).credits.spent,10);
  assert.equal((await putProviders([scanner,{...scanner,id:'test-image-provider',model:'gpt-image-1'}])).status,200);

  await stopServer();
  const restartedBase = await startServer();
  const afterRestart = await fetch(restartedBase + '/api/public/me', { headers: { cookie: publicCookie } });
  const persisted = await afterRestart.json();
  assert.equal(persisted.credits.limit, 0);
  assert.equal(persisted.config.enabled, true);
  assert.deepEqual(persisted.config.modes.video, { enabled: false, configured: true, authorized: false });
  assert.equal((await (await fetch(restartedBase + '/api/public/me', { headers: { cookie: `${adminCookie}; ${publicCookie}` } })).json()).admin, undefined);
  assert.equal((await fetch(restartedBase + '/api/admin/invites', { headers: { cookie: adminCookie } })).status, 200);
});
