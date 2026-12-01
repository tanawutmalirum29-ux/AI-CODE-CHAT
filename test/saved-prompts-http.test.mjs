import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import crypto from 'node:crypto';

const root = fileURLToPath(new URL('..', import.meta.url));

test('saved prompts support CRUD and survive an app restart using the persistent file store', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'saved-prompts-test-'));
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
        SESSION_SECRET: sessionSecret, DATA_KEY: '', APP_PASSWORD: password
      },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    const ready = await Promise.race([
      once(child, 'message').then(([message]) => message),
      once(child, 'exit').then(() => { throw new Error('Test HTTP server exited before ready'); }),
      new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('Test HTTP server startup timeout')), 10000); timer.unref(); })
    ]);
    const base = `http://127.0.0.1:${ready.port}`;
    const login = await fetch(base + '/api/auth/password', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password })
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    return (url, options = {}) => fetch(base + url, {
      ...options, headers: { cookie, ...(options.headers || {}) }
    });
  }

  async function stopServer() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
  }

  t.after(async () => {
    await stopServer();
    await rm(dir, { recursive: true, force: true });
  });

  let request = await startServer();
  const created = await request('/api/prompts', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'สินค้า · แสงสตูดิโอ', prompt: 'minimal studio product photo', negativePrompt: 'blur, watermark' })
  });
  assert.equal(created.status, 201);
  const saved = (await created.json()).prompt;
  assert.equal(saved.title, 'สินค้า · แสงสตูดิโอ');
  assert.equal(saved.negativePrompt, 'blur, watermark');

  const updated = await request('/api/prompts/' + encodeURIComponent(saved.id), {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'สินค้า · แสงอุ่น', prompt: 'warm studio product photo', negativePrompt: 'grain' })
  });
  assert.equal(updated.status, 200);
  assert.ok((await updated.json()).prompt.updatedAt >= saved.updatedAt);

  await stopServer();
  request = await startServer();
  const list = await request('/api/prompts');
  assert.equal(list.status, 200);
  const persisted = await list.json();
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].id, saved.id);
  assert.equal(persisted[0].title, 'สินค้า · แสงอุ่น');
  assert.equal(persisted[0].prompt, 'warm studio product photo');
  assert.equal(persisted[0].negativePrompt, 'grain');
  assert.ok(persisted[0].updatedAt >= saved.updatedAt);

  const deleted = await request('/api/prompts/' + encodeURIComponent(saved.id), { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await (await request('/api/prompts')).json(), []);
  const db = JSON.parse(await readFile(path.join(dir, 'db.json'), 'utf8'));
  assert.equal(db.prompts.shared[saved.id], undefined);
});
