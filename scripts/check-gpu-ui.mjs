// Real browser layout smoke test. Uses an isolated local server and fixture credentials.
// Install the optional Playwright test dependency in CI; it is not a production dependency.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
let playwright;
try { playwright = require('playwright'); }
catch { playwright = require(path.join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES || '', 'playwright')); }
const root = fileURLToPath(new URL('..', import.meta.url));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-ui-'));
const password = crypto.randomBytes(24).toString('hex');
const child = spawn(process.execPath, ['--input-type=module', '-e', "import {app} from './server.js'; app.listen(0,'127.0.0.1',function(){process.send({port:this.address().port});});"], {
  cwd: root,
  env: { ...process.env, NODE_ENV: 'test', STORAGE_DRIVER: 'file', DATA_DIR: data, DATA_KEY: '',
    SESSION_SECRET: crypto.randomBytes(32).toString('hex'), ADMIN_USERNAME: 'ui-test', ADMIN_PASSWORD: password,
    APP_PASSWORD: '', ADMIN_TOTP_SECRET: '', RUNPOD_IMAGE_BASE_URL: '', RUNPOD_IMAGE_API_KEY: '' },
  stdio: ['ignore', 'ignore', 'ignore', 'ipc']
});
let browser;
try {
  const [ready] = await Promise.race([
    once(child, 'message'),
    once(child, 'exit').then(() => { throw new Error('Local test server failed to start'); }),
    new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('Local startup timeout')), 10_000); timer.unref(); })
  ]);
  const base = 'http://127.0.0.1:' + ready.port;
  browser = await playwright.chromium.launch({ headless: true,
    ...(process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {}) });
  const context = await browser.newContext();
  const login = await context.request.post(base + '/api/auth/admin/login', { data: { username: 'ui-test', password } });
  assert.equal(login.status(), 200);
  const old = await (await context.request.get(base + '/api/settings')).json();
  const saved = await context.request.put(base + '/api/settings', { data: { ...old, providers: [{ id: 'test-gpu',
    type: 'openai', name: 'GPU UI fixture', baseUrl: 'https://gpu.example.invalid/v1', apiKey: 'fixture-key-not-a-real-secret',
    gpuEndpoint: true, model: 'qwen-rapid-aio-nsfw-v23', models: ['qwen-rapid-aio-nsfw-v23'] }] } });
  assert.equal(saved.status(), 200);
  const fixture = (await saved.json()).providers.find(provider => provider.id === 'test-gpu');
  assert.ok(fixture?.gpuEndpoint && fixture.hasKey, 'Fixture must be a saved authenticated GPU endpoint');
  assert.equal(fixture.studioMemoryMode, 'auto');
  assert.equal(fixture.studioAllowVaeTiling, false);
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // Opening Studio refreshes its model catalog. Keep this layout smoke local;
  // the HTTP/Bridge integration suite covers real protocol responses separately.
  await page.route('**/api/models', route => route.fulfill({ json: {
    models: ['qwen-rapid-aio-nsfw-v23'], fetchedAt: Date.now()
  } }));
  await page.route('**/api/studio/gpu/test-gpu/diagnostics', route => route.fulfill({
    status: 503, json: { error: 'No GPU is attached to this browser layout fixture' }
  }));
  await page.goto(base + '/admin/coding', { waitUntil: 'networkidle' });
  await page.locator('#stOpen').click();
  const openDetails = async locator => {
    await locator.waitFor({ state: 'visible' });
    if (!await locator.evaluate(node => node.open)) await locator.locator(':scope > summary').click();
    assert.equal(await locator.evaluate(node => node.open), true);
  };
  await openDetails(page.locator('#stSetup'));
  await openDetails(page.locator('#gpuBox'));
  const row = page.locator('#gpuEndpoints .gpu-endpoint[data-id="test-gpu"]');
  await row.waitFor({ state: 'visible' });
  assert.equal(await row.count(), 1, 'Inspect the saved endpoint, never an empty draft');
  await openDetails(row.locator('.gpu-memory-settings'));
  for (const [width, height] of [[390, 844], [820, 1180], [1180, 820], [1440, 1000]]) {
    await page.setViewportSize({ width, height });
    const control = row.locator('select[data-field="memoryMode"]');
    await control.scrollIntoViewIfNeeded();
    const box = await control.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= width + 1, `Memory control stays inside ${width}px viewport`);
    assert.equal(await control.inputValue(), 'auto');
    assert.deepEqual(await control.locator('option').evaluateAll(nodes => nodes.map(node => node.value)),
      ['auto', 'maximum_compatibility', 'balanced', 'maximum_performance']);
    const checkbox = row.locator('[data-field="vaeTiling"]');
    assert.equal(await checkbox.isChecked(), false);
    console.log(`GPU advanced settings: ${width}x${height}, Auto default, tiling opt-in, no horizontal control overflow`);
  }
  assert.deepEqual(errors, [], 'No browser JavaScript exceptions');
} finally {
  if (browser) await browser.close();
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited;
  }
  fs.rmSync(data, { recursive: true, force: true });
}
