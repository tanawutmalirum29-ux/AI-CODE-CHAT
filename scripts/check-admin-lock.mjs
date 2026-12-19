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
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-lock-'));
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
  const context = await browser.newContext({hasTouch:true, viewport:{width:768,height:1024}});
  const login = await context.request.post(base + '/api/auth/admin/login', { data: { username: 'ui-test', password } });
  assert.equal(login.status(), 200);
  context.setDefaultTimeout(6000);
  const pages = [];
  const errors = [];
  for (const path of ['/admin', '/admin/studio', '/admin/manga', '/admin/coding', '/']) {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base + path);
    if (path === '/') assert.equal(await page.locator('#adminQuickLock').count(), 0);
    else {
      await page.locator('#adminQuickLock').waitFor();
      pages.push(page);
    }
  }
  const [admin, studio, manga, coding] = pages;
  const button = coding.locator('#adminQuickLock');
  const start = await button.boundingBox();
  await coding.mouse.move(start.x+24, start.y+24);
  await coding.mouse.down();
  await coding.mouse.move(140,130,{steps:8});
  await coding.mouse.up();
  await coding.reload();
  assert.ok(Math.abs((await button.boundingBox()).x - 116) < 2);
  await coding.setViewportSize({width:1024,height:768});
  await coding.evaluate(() => document.body.appendChild(document.createElement('dialog')).showModal());
  await coding.locator('dialog[open] #adminQuickLock').waitFor();
  await coding.route('**/api/auth/logout', route => route.abort());
  await button.tap();
  for (const page of [coding, admin, studio, manga]) {
    await page.waitForURL('**/admin?locked=1');
    await page.locator('#loginForm').waitFor();
    assert.equal(await page.locator('#adminQuickLock').count(), 0);
  }
  assert.equal((await context.request.get(base + '/api/settings')).status(), 401);
  await coding.goto(base + '/admin/coding');
  await coding.locator('#passwordGate.on').waitFor();
  await coding.goBack();
  await coding.locator('#password').fill(password);
  await coding.locator('#loginSubmit').click();
  await coding.locator('#adminQuickLock').press('Enter');
  await coding.waitForURL('**/admin?locked=1');
  await coding.locator('#loginForm').waitFor();
  assert.equal((await context.request.get(base + '/api/settings')).status(),401);
  assert.deepEqual(errors,[]);
  console.log('Admin lock passed: drag, reload, rotation, modal, tap, tabs, interrupted logout, login and keyboard.');
} finally {
  await browser?.close();
  child.kill();
  fs.rmSync(data, {recursive:true,force:true});
}
