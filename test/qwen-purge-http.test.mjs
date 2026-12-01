import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import crypto from 'node:crypto';
import { createDataCrypto } from '../data-crypto.js';

const root = fileURLToPath(new URL('..', import.meta.url));

async function fixture(t, { malformed = false, withEmptyProviders = false, imageBaseUrl = 'https://test-8001.proxy.runpod.net/v1', allowPrivate = false } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'qwen-purge-test-'));
  const sessionSecret = crypto.randomBytes(32).toString('hex');
  const password = crypto.randomBytes(24).toString('hex');
  const { seal, unseal } = createDataCrypto({ sessionSecret });
  const settings = {
    providers: [
      { id: 'image-provider', name: 'RunPod Image', type: 'openai', baseUrl: imageBaseUrl, model: 'qwen-image', apiKey: crypto.randomBytes(32).toString('hex') },
      { id: 'qwen-provider', name: 'RunPod Qwen Chat', type: 'openai', baseUrl: imageBaseUrl, model: 'ai-code-chat-fiction', chatOnly: true, apiKey: crypto.randomBytes(32).toString('hex') },
      ...(withEmptyProviders ? [
        { id: 'empty-claude', name: 'Claude', type: 'anthropic', baseUrl: '', model: '', envKey: 'MISSING_TEST_API_KEY' },
        { id: 'empty-openai', name: 'OpenAI', type: 'openai', baseUrl: '', model: '', envKey: 'MISSING_TEST_API_KEY' }
      ] : [])
    ], cur: 1, sys: 'test', amode: 'off'
  };
  const history = [
    { role: 'user', text: 'qwen question' },
    { role: 'assistant', text: 'qwen answer', usage: { model: 'ai-code-chat-fiction' } },
    { role: 'user', text: 'keep question' },
    { role: 'assistant', text: 'keep answer', usage: { model: 'other-model' } }
  ];
  const chat = {
    id: 'mixed-chat', title: 'qwen question', updated: 100,
    history, view: malformed ? [] : history.map(message => ({ r: message.role === 'user' ? 'u' : 'a', text: message.text })),
    runs: [
      { id: 'qwen-run', provider: 'RunPod Qwen Chat', model: 'ai-code-chat-fiction', userMessageIndex: 0 },
      { id: 'keep-run', provider: 'Other', model: 'other-model', userMessageIndex: 2 }
    ]
  };
  const db = { settings: { shared: seal(JSON.stringify(settings)) }, chats: { shared: { [chat.id]: chat } } };
  await writeFile(path.join(dir, 'db.json'), JSON.stringify(db));
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    "import { app } from './server.js'; app.listen(0, '127.0.0.1', function () { process.send({ port: this.address().port }); });"
  ], {
    cwd: root,
    env: { ...process.env, NODE_ENV: 'test', STORAGE_DRIVER: 'file', DATA_DIR: dir, SESSION_SECRET: sessionSecret, DATA_KEY: '', APP_PASSWORD: password, ALLOW_PRIVATE_URLS: allowPrivate ? '1' : '' },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc']
  });
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const ready = await Promise.race([
    once(child, 'message').then(([message]) => message),
    once(child, 'exit').then(() => { throw new Error('Test HTTP server exited before ready'); }),
    new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('Test HTTP server startup timeout')), 10000); timer.unref(); })
  ]);
  const base = `http://127.0.0.1:${ready.port}`;
  const login = await fetch(base + '/api/auth/password', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  return {
    settings, chat,
    request: (url, options = {}) => fetch(base + url, { ...options, headers: { cookie, ...(options.headers || {}) } }),
    disk: async () => {
      const data = JSON.parse(await readFile(path.join(dir, 'db.json'), 'utf8'));
      return { ...data, settings: JSON.parse(unseal(data.settings.shared)) };
    }
  };
}

test('HTTP deletion durably removes Qwen-only history while preserving image credentials and other turns', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const result = await f.request('/api/providers/qwen-provider', { method: 'DELETE' });
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.equal(body.qwenHistory.deletedTurns, 1);
  assert.deepEqual(body.providers.map(provider => provider.id), ['image-provider']);
  const persisted = await f.disk();
  assert.equal(persisted.settings.providers[0].apiKey, f.settings.providers[0].apiKey);
  assert.deepEqual(persisted.chats.shared['mixed-chat'].history.map(message => message.text), ['keep question', 'keep answer']);
  assert.equal(persisted.chats.shared['mixed-chat'].runs[0].userMessageIndex, 0);
  assert.equal(persisted.chats.shared['mixed-chat'].title, 'keep question');
  const staleChat = await f.request('/api/chats/mixed-chat', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(f.chat)
  });
  assert.equal(staleChat.status, 409);
  const staleSettings = await f.request('/api/settings', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(f.settings)
  });
  assert.equal(staleSettings.status, 409);
});

test('HTTP deletion refuses ambiguous legacy history without mutating settings or chats', { timeout: 20000 }, async t => {
  const f = await fixture(t, { malformed: true });
  const result = await f.request('/api/providers/qwen-provider', { method: 'DELETE' });
  assert.equal(result.status, 409);
  const persisted = await f.disk();
  assert.deepEqual(persisted.settings, f.settings);
  assert.deepEqual(persisted.chats.shared['mixed-chat'], f.chat);
});

test('startup reconciliation removes empty providers and retires Qwen while preserving image credentials', { timeout: 20000 }, async t => {
  const f = await fixture(t, { withEmptyProviders: true });
  const result = await f.request('/api/providers/reconcile', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.deepEqual(body.providers.map(provider => provider.id), ['image-provider']);
  assert.equal(body.cleanup.removedEmptyProviders, 2);
  assert.equal(body.cleanup.removedQwenProviders, 1);
  assert.equal(body.cleanup.qwenHistory.deletedTurns, 1);
  const persisted = await f.disk();
  assert.equal(persisted.settings.qwenChatRetired, true);
  assert.equal(persisted.settings.providers[0].apiKey, f.settings.providers[0].apiKey);
  assert.deepEqual(persisted.chats.shared['mixed-chat'].history.map(message => message.text), ['keep question', 'keep answer']);
});

test('reconciliation keeps ambiguous Qwen history but still removes empty placeholders', { timeout: 20000 }, async t => {
  const f = await fixture(t, { malformed: true, withEmptyProviders: true });
  const result = await f.request('/api/providers/reconcile', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.deepEqual(body.providers.map(provider => provider.id), ['image-provider', 'qwen-provider']);
  assert.equal(body.cleanup.removedEmptyProviders, 2);
  assert.equal(body.cleanup.removedQwenProviders, 0);
  assert.match(body.cleanupWarning, /แยกรอบได้ไม่ปลอดภัย/);
  const persisted = await f.disk();
  assert.equal(persisted.settings.qwenChatRetired, undefined);
  assert.deepEqual(persisted.chats.shared['mixed-chat'], f.chat);
});

test('model refresh queries the saved RunPod endpoint with the server-stored key', { timeout: 20000 }, async t => {
  let receivedAuth = '';
  const upstream = createServer((req, res) => {
    receivedAuth = req.headers.authorization || '';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'qwen-rapid-aio-nsfw-v23', object: 'model', owned_by: 'local-comfyui' }] }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => upstream.close());
  const baseUrl = `http://127.0.0.1:${upstream.address().port}/v1`;
  const f = await fixture(t, { imageBaseUrl: baseUrl, allowPrivate: true });
  const result = await f.request('/api/models', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: { id: 'image-provider', name: 'RunPod Image', type: 'openai', baseUrl, model: 'qwen-image', envKey: '' } })
  });
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.deepEqual(body.models, ['qwen-rapid-aio-nsfw-v23']);
  assert.equal(body.modelDetails[0].classification, 'image');
  assert.equal(receivedAuth, `Bearer ${f.settings.providers[0].apiKey}`);
  assert.equal(JSON.stringify(body).includes(f.settings.providers[0].apiKey), false);
});
