import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { randomBytes, createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('..', import.meta.url));

test('production HTTP admin pages and authenticated API work without weakening authorization', { timeout: 25000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'admin-http-production-'));
  const password = randomBytes(24).toString('hex');
  const sessionSecret = randomBytes(32).toString('hex');
  const socket = createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { ...process.env, NODE_ENV: 'production', PORT: String(port), STORAGE_DRIVER: 'file', DATABASE_URL: '', DATA_DIR: dir, LOCAL_WORKSPACE_DIR: path.join(dir, 'workspaces'), SESSION_SECRET: sessionSecret, DATA_KEY: '', ADMIN_USERNAME: 'test-admin', ADMIN_PASSWORD: password, ADMIN_TOTP_SECRET: '', APP_PASSWORD: '' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = '';
  child.stdout.on('data', b => { logs += b; });
  child.stderr.on('data', b => { logs += b; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    await rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i=0; i<100; i++) {
    if (child.exitCode !== null) break;
    try { const r = await fetch(base + '/api/meta/version'); if (r.ok) { await r.text(); ready = true; break; } } catch {}
    await delay(100);
  }
  assert.ok(ready, logs);
  for (const route of ['/admin', '/admin/coding', '/admin/studio', '/admin/manga']) {
    const r = await fetch(base + route);
    assert.equal(r.status, 200, route);
    assert.match(r.headers.get('cache-control'), /no-store/);
    await r.text();
  }
  const get = (route, headers = {}) => fetch(base + route, { headers });
  const login = (pw, headers = {}, route = '/api/auth/admin/login', extra = {}) => fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ password: pw, ...extra }) });
  assert.equal((await get('/api/settings')).status, 401);
  assert.equal((await login('wrong')).status, 401);
  assert.equal((await login(password, { origin: 'https://other.example' })).status, 403);
  const me = await (await get('/api/me')).json();
  assert.equal(me.configured, true);
  assert.equal(me.totpRequired, false);
  assert.equal((await login(password, {}, '/api/auth/password')).status, 200);
  assert.equal((await login(password, {}, '/api/auth/admin/login', {username:'wrong'})).status, 401);
  const now = Date.now();
  const hmac = value => createHmac('sha256', sessionSecret).update(value).digest('base64url');
  const oldPayload = Buffer.from(JSON.stringify({u:'shared', n:'test-admin', r:'admin', a:hmac('admin-credentials:test-admin:'+password), i:now, e:now+28800000})).toString('base64url');
  assert.equal((await get('/api/settings', {cookie:'sid='+oldPayload+'.'+hmac(oldPayload)})).status, 401);
  const signedIn = await login(password, { origin: base });
  assert.equal(signedIn.status, 200, await signedIn.clone().text());
  const cookie = signedIn.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /Max-Age=28800/);
  assert.doesNotMatch(cookie, /; Secure(?:;|$)/);
  const sid = cookie.split(';')[0];
  assert.equal((await (await get('/api/me', { cookie: sid })).json()).loggedIn, true);
  assert.equal((await get('/api/settings', { cookie: sid })).status, 200);
  assert.equal((await get('/api/settings', { cookie: sid + 'tampered' })).status, 401);
  assert.equal((await get('/api/settings', { cookie: sid, 'sec-fetch-site': 'cross-site' })).status, 403);
  for (const route of ['/api/runpod/share','/api/runpod/share/jobs','/api/runpod/share/worker/join']) {
    for (const cookie of ['',sid]) {
      assert.equal((await fetch(base+route,{method:'POST',headers:{cookie,'content-type':'application/json'},body:'{}'})).status,404,route);
      assert.equal((await get(route,{cookie})).status,404,route);
    }
  }
  assert.equal((await fetch(base+'/api/runpod/pair',{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).status,401);
  // Simulate a trusted HTTPS-terminating proxy; verify cookie flags, not TLS itself.
  const secure = await login(password, { 'x-forwarded-proto': 'https' });
  assert.equal(secure.status, 200);
  assert.match(secure.headers.get('set-cookie'), /; Secure(?:;|$)/);
  const logout = await fetch(base + '/api/auth/logout', { method: 'POST', headers: { cookie: sid, origin: base } });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await get('/api/settings', {cookie:sid})).status, 401, 'replaying a logged-out session fails');
  const other = secure.headers.get('set-cookie').split(';')[0];
  assert.equal((await get('/api/settings', {cookie:other})).status, 200);
  const locked = other + '; admin_locked=1';
  assert.equal((await get('/api/studio/vault/items', {cookie:locked})).status, 401);
  assert.equal((await (await get('/api/me', {cookie:locked})).json()).loggedIn, false);
  assert.equal((await get('/api/settings', {cookie:other})).status, 401);
  const again = await login(password, {cookie:locked});
  assert.match(again.headers.get('set-cookie'), /admin_locked=;.*Max-Age=0/);
  assert.match(again.headers.get('set-cookie'), /sid=[^;]+;/);
});
