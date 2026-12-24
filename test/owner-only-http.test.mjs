import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import crypto from 'node:crypto';

const root = fileURLToPath(new URL('..', import.meta.url));

test('owner-only hub: visitor routes retired and private configuration still works', { timeout: 40000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'owner-only-test-'));
  const password = crypto.randomBytes(24).toString('hex');
  const sessionSecret = crypto.randomBytes(32).toString('hex');
  let child;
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
  assert.match(await home.text(), /เข้าสู่ระบบแอดมิน/);
  const adminPage = await get('/admin');
  assert.equal(adminPage.status, 200);
  assert.match(await adminPage.text(), /เข้าสู่ระบบแอดมิน/);
  const adminStudioPage = await get('/admin/studio');
  assert.equal(adminStudioPage.status, 200);
  assert.match(await adminStudioPage.text(), /Media Studio|พื้นที่ส่วนตัว/);
  assert.equal((await get('/index.html', { redirect: 'manual' })).status, 302);

  const retired=['/api/public','/api/public/me','/api/public/studio/items','/api/public/studio/generate','/api/public/studio/upload','/api/public/invite/redeem','/api/admin/invites','/api/admin/public-config'];
  const me=await get('/api/me');
  assert.equal(me.status,200);assert.equal((await me.json()).loggedIn,false);
  assert.equal(me.headers.get('set-cookie'),null);
  const rootPage=await get('/',{redirect:'manual'});
  assert.equal(rootPage.status,302);assert.equal(rootPage.headers.get('location'),'/admin');
  for(const route of retired){
    assert.equal((await get(route)).status,404,route);
    assert.equal((await get(route,{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).status,404,route);
  }
  assert.equal((await get('/api/studio/items')).status,401);
  assert.equal((await get('/api/admin/studio-config')).status,401);
  const login=await get('/api/auth/admin/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'gallery-admin',password})});
  assert.equal(login.status,200);
  const cookie=login.headers.get('set-cookie').split(';')[0];
  for(const route of retired) assert.equal((await get(route,{},cookie)).status,404,route);
  const ownerConfig=await (await get('/api/admin/studio-config',{},cookie)).json();
  assert.ok(Array.isArray(ownerConfig.providers));
  const envProvider=ownerConfig.providers.find(provider=>provider.id==='runpod-image-env');
  assert.equal(envProvider.hasEnvKey,true);assert.equal('apiKey' in envProvider,false);
  const status=await (await get('/api/admin/system-status',{},cookie)).json();
  assert.equal(status.ownerStudio.privateOnly,true);
  assert.ok(!('publicStudio' in status));
  const rows=await (await get('/api/studio/items',{},cookie)).json();
  assert.ok(Array.isArray(rows.threads));
  const hub=await (await get('/admin',{},cookie)).text();
  assert.match(hub,/Media Studio/);assert.match(hub,/AI Code Chat/);
  assert.doesNotMatch(hub,/id="inviteForm"|โมเดลสาธารณะ|Studio สาธารณะ/);
});
