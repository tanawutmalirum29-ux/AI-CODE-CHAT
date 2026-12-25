import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadSessionSecret } from '../src/runtime/runtime-secrets.js';

 test('creates a strong session secret once and reuses it across restarts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-code-chat-secrets-'));
  const first = loadSessionSecret({ env: {}, dataDir: dir });
  const second = loadSessionSecret({ env: {}, dataDir: dir });
  assert.ok(first.length >= 32);
  assert.equal(second, first);
  assert.equal(fs.readFileSync(path.join(dir, '.session-secret'), 'utf8').trim(), first);
});

test('explicit SESSION_SECRET overrides file generation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-code-chat-secrets-'));
  const configured = 'this-is-an-existing-configured-session-secret';
  assert.equal(loadSessionSecret({ env: { SESSION_SECRET: configured }, dataDir: dir }), configured);
  assert.equal(fs.existsSync(path.join(dir, '.session-secret')), false);
});

test('does not silently replace a malformed existing secret file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-code-chat-secrets-'));
  const file = path.join(dir, '.session-secret');
  fs.writeFileSync(file, 'broken');
  assert.throws(() => loadSessionSecret({ env: {}, dataDir: dir }), /ไม่ถูกต้อง/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'broken');
});
