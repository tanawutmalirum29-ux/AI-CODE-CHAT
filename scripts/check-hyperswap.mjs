// Opt-in browser test with a live model. Only authorized fixtures may be sent.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { podUrl } from '../hyperswap.mjs';

const [endpoint, keyFile, source, pair, clip, consent] = process.argv.slice(2);
if (!clip || consent !== '--authorized') {
  throw Error('Usage: node scripts/check-hyperswap.mjs URL KEY_FILE SOURCE PAIR CLIP --authorized');
}
const local = /^http:\/\/127\.0\.0\.1:\d{1,5}\/v1$/.test(endpoint);
const pod = local ? 'https://localtest-8001.proxy.runpod.net/v1' : podUrl(endpoint);
if (!pod) throw Error('Expected a HyperSwap RunPod URL or a local test server');
const require = createRequire(import.meta.url);
const { chromium } = require(require.resolve('playwright', {
  paths: [process.cwd(), process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES].filter(Boolean)
}));
const password = randomUUID(), key = readFileSync(keyFile,'utf8').trim();
const dir = mkdtempSync(join(tmpdir(),'hyperswap-web-'));
Object.assign(process.env, {ADMIN_PASSWORD:password, ADMIN_TOTP_SECRET:'', DATA_DIR:dir,
  STORAGE_DRIVER:'file',SESSION_SECRET:randomUUID(),NODE_ENV:'test'});
const original = globalThis.fetch;
if (local) {
  // Test transport only. Simulate the RunPod transport while preserving production URL checks.
  globalThis.fetch = (url,options) => {
    assert.ok(String(url).startsWith(pod+'/'));
    return original(url.replace(pod, endpoint),options);
  };
}
const {app} = await import('../server.js');
const server = app.listen(0,'127.0.0.1');
let browser;
try {
  browser = await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE_PATH || undefined});
  const context = await browser.newContext({baseURL:'http://127.0.0.1:'+server.address().port});
  assert.equal((await context.request.get('/api/face-swap/jobs')).status(),401);
  assert.equal((await context.request.post('/api/auth/admin/login',{data:{password}})).status(),200);
  const page = await context.newPage(), errors = [];
  page.on('pageerror',error=>errors.push(error.name));
  await page.goto('/admin/face-swap');
  await page.click('#connect');
  await page.fill('#url',pod);
  await page.fill('#key','sk-'+randomUUID());
  await page.click('#save');
  await page.waitForSelector('#configError:not(:empty)');
  if (process.env.HYPERSWAP_QR) {
    await page.click('#scan');
    const paired=page.waitForResponse(r=>r.url().endsWith('/api/runpod/pair'));
    await page.setInputFiles('#podScan input',process.env.HYPERSWAP_QR);
    const result=await paired;
    assert.equal(result.status(),200);
    assert.equal((await result.json()).role,'hyperswap');
    assert(!(await result.text()).includes(key));
    await page.waitForSelector('#podScan.paired');
    await page.click('#podScan [data-close]');
    console.log('Passed HyperSwap QR pairing');
  } else {
    await page.fill('#key',key);
    await page.click('#save');
  }
  await page.waitForSelector('#dot.online');
  await page.reload();
  await page.waitForSelector('#dot.online');
  for (const width of [390,820,1440]) {
    await page.setViewportSize({width,height:1050});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
  }
  for (const mode of ['image','video']) {
    await page.click('#'+mode+'Mode');
    await page.setInputFiles('#source',source);
    await page.setInputFiles('#target',mode==='image'?pair:clip);
    await page.check('#consent');
    await page.click('#find');
    await page.waitForSelector('#faces button',{timeout:320000});
    if (mode==='image') assert.ok(await page.locator('#faces button').count()>=2);
    await page.locator('#faces button').first().click();
    await page.click(mode==='image'?'#swap':'#preview');
    await page.waitForSelector('#after[aria-pressed=true]',{timeout:600000});
    const response=await context.request.get(await page.locator('.job a').first().getAttribute('href'));
    assert.ok(response.ok());
    assert.ok((await response.body()).length>1000);
    assert.match(response.headers()['content-type'],mode==='image'?/^image\/png/:/^video\/mp4/);
    console.log('Passed', mode, 'detection, selection, inference and download');
    if (mode==='video') {
      await page.click('#swap');
      await page.getByText('ยกเลิกงาน',{exact:true}).first().click();
      await page.waitForSelector('.job p:text("ยกเลิกแล้ว")',{timeout:30000});
    }
  }
  await page.click('#clear');
  await page.click('#confirm .danger');
  await page.waitForSelector('#notice:text("ลบต้นฉบับแล้ว")');
  assert.deepEqual(errors,[]);
  console.log('Passed responsive widths, reconnect, cancellation and input deletion');
} finally {
  globalThis.fetch = original;
  await browser?.close();
  server.closeAllConnections();
  server.close();
  rmSync(dir,{recursive:true,force:true});
}
