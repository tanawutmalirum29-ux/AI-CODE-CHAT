import {checkDuoFocus} from "./check-duo-focus.mjs";
import {shareWorkerFixture} from './share-worker-fixture.mjs';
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
  // A slow settings backend must not block the Studio button or thread list.
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route('**/api/providers/reconcile', async route => { await pending; await route.continue(); });
  const settings = page.waitForRequest('**/api/providers/reconcile');
  await page.goto(base + '/admin/coding');
  await settings;
  try {
    await page.locator('#stOpen').click();
    await page.locator('#studio.on #stThreadList button').first().waitFor({timeout:5000});
  } finally { release(); }
  await page.waitForFunction(() => document.querySelector('#stProv').value === 'test-gpu');
  const openDetails = async locator => {
    await locator.waitFor({ state: 'visible' });
    if (!await locator.evaluate(node => node.open)) await locator.locator(':scope > summary').click();
    assert.equal(await locator.evaluate(node => node.open), true);
  };
  await openDetails(page.locator('#stSetup'));
  await page.locator('#stGpuLink').click();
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
    const performance = row.locator('[data-field="performanceMode"]');
    assert.equal(await performance.locator('option').count(), 7);
    await performance.selectOption('custom');
    const reserve = row.locator('[data-field="reserveGiB"]');
    assert.ok(await reserve.isVisible());
    assert.equal(await reserve.inputValue(), '3');
    await performance.selectOption('auto');
    assert.ok(!await reserve.isVisible());
    const checkbox = row.locator('[data-field="vaeTiling"]');
    assert.equal(await checkbox.isChecked(), false);
    console.log(`GPU advanced settings: ${width}x${height}, Auto default, tiling opt-in, no horizontal control overflow`);
  }
  let expectedPort = 8001;
  await page.route('**/api/studio/gpu/bootstrap', route => {
    assert.deepEqual(route.request().postDataJSON(), expectedPort === 8001
      ? {podId:'testpod123'} : {podId:'testpod123',port:expectedPort});
    if (expectedPort !== 8001) return route.fulfill({json:{
      status:'installing',phase:expectedPort===80?'verify':'publish',percent:54,
      mode:expectedPort===80?'ephemeral':'network',connected:expectedPort!==80,
      localFree:84000000000,seconds:48,reused:['qwen4'],model:'image'
    }});
    return route.fulfill({json:{status:'installing',phase:'download',percent:54,mode:'global',writable:false,connected:true,volumeId:'gsb_team-Blue7',mountPath:'/demo/mount',inventory:{qwen4:{bytes:6000000000,complete:true}},reused:['qwen4'],cacheBytes:6000000000,localFree:84000000000,seconds:48,model:'image',verified:['qwen4'],bytesPerSecond:150000000,gpuRate:1.5}});
  });
  await row.locator('[data-field="url"]').fill('testpod123');
  await row.locator('[data-install]').filter({hasText:'54%'}).waitFor({timeout:5000});
  const reading=await row.locator('[data-install]').innerText();
  for (const text of ['Global Volume','gsb_team-Blue7','/demo/mount','ใช้โมเดลเดิม','SHA-256 ผ่าน','6.00 GB','อ่านอย่างเดียว','มะลิ · Qwen4 Prompt + LoRA + Vision','150.0 MB/s','84.00 GB','$0.0200']) assert.ok(reading.includes(text),text);
  for (const port of [80, 65535, 8001]) {
    expectedPort = port;
    const next = page.waitForResponse(r=>r.url().endsWith('/api/studio/gpu/bootstrap'));
    await row.locator('[data-field="port"]').fill(String(port));
    assert.equal((await next).status(),200);
    const label = port===80 ? 'ไฟล์อาจหายเมื่อหยุดหรือเปลี่ยน Pod' : port===65535 ? 'เขียนลง Network Volume' : 'Global Volume';
    const detail = row.locator('[data-install]').filter({hasText:'54%'}).filter({hasText:label});
    await detail.waitFor({timeout:5000});
    if (port!==8001) assert.doesNotMatch(await detail.innerText(), /Global Volume|gsb_team-Blue7|ตรวจไม่ผ่าน/);
  }
  await page.route('**/api/studio/items?snapshot=1',route=>route.fulfill({json:{items:[
    {status:'done',createdAt:Date.now(),model:'test',outputs:[{id:'private-file'}]}, {status:'running'}
  ]}}));
  await page.route('**/api/studio/media/private-file',route=>route.fulfill({headers:{'Content-Length':'456','Content-Type':'image/png'}}));
  await page.locator('#gpuReview').click();
  await page.locator('#gpuReviewResult').filter({hasText:'Studio บัญชีนี้'}).waitFor({timeout:5000});
  assert.match(await page.locator('#gpuReviewResult').innerText(),/ยังไม่ควรปิด/);
  await page.locator('#gpuRead').click();
  await page.locator('#gpuFileStatus').filter({hasText:'456'}).waitFor({timeout:5000});
  assert.equal(await page.locator('#gpuDownload').getAttribute('href'),'/api/studio/media/private-file?download=1');
  await row.locator('[data-action="test"]').click();
  await row.locator('[data-status]').filter({hasText:'ใส่ Key ของ Pod ใหม่'}).waitFor({timeout:5000});
  await page.route('**/api/models', route => {
    const {provider} = route.request().postDataJSON();
    assert.equal(provider.baseUrl, 'https://testpod123-8001.proxy.runpod.net/v1');
    if (provider.apiKey !== 'replacement-fixture') {
      return route.fulfill({status:502,json:{providerStatus:401,error:'invalid key'}});
    }
    return route.fulfill({json:{models:['qwen-rapid-aio-nsfw-v23'],fetchedAt:Date.now()}});
  });
  await row.locator('[data-field="key"]').fill('wrong-fixture');
  await row.locator('[data-action="test"]').click();
  await row.locator('[data-status]').filter({hasText:'401/403'}).waitFor({timeout:5000});
  const readProvider = async () => (await (await context.request.get(base + '/api/settings')).json()).providers.find(item => item.id === 'test-gpu');
  assert.equal((await readProvider()).baseUrl, fixture.baseUrl, 'A failed connection must not overwrite the old Pod');
  await row.locator('[data-field="key"]').fill('replacement-fixture');
  await row.locator('[data-action="test"]').click();
  await row.locator('[data-status]').filter({hasText:'ต่อได้'}).waitFor({timeout:5000});
  assert.equal((await readProvider()).baseUrl,'https://testpod123-8001.proxy.runpod.net/v1');
  assert.equal(await row.locator('[data-field="key"]').inputValue(), '');
  assert.equal(await page.locator('#stModel').inputValue(), 'qwen-rapid-aio-nsfw-v23');
  console.log('GPU setup progress, authentication errors and Pod replacement passed');
  const providerBeforeShare=await readProvider();
  const worker=shareWorkerFixture(base);
  const peer=await worker('join',{profile:'duo',consent:true});
  await openDetails(page.locator('#sharedGpu'));
  await page.locator('#shareWorkers').filter({hasText:peer.id.slice(0,8)}).waitFor({timeout:5000});
  await openDetails(page.locator('#shareCommands'));
  assert.equal(await page.locator('#shareInstall option').count(),9);
  assert.equal(await page.locator('#shareInstall option[value="coder48"]').count(),1);
  assert.ok(await page.isVisible('#shareReopenCopy'));
  assert.match(await page.inputValue('#shareReopenCommand'),/main\/runpod\/reopen-image\.sh \| bash$/);
  for (const id of ['shareInstall','shareProfile']) {
    assert.equal(await page.locator('#'+id+' option[value="qwen4"]').textContent(),'มะลิ');
    assert.equal(await page.locator('#'+id+' option[value^="mali"]').count(),0);
  }
  await page.selectOption('#shareInstall','qwen4');
  assert.ok(await page.isHidden('#shareReopenCopy'));
  assert.match(await page.inputValue('#shareCommand'),/\| bash -s -- --share --qr --local qwen4$/);
  assert.deepEqual(await page.locator('#shareStorage option').evaluateAll(xs=>xs.map(x=>x.value)),['local']);
  await page.selectOption('#shareContext','16384');
  assert.match(await page.inputValue('#shareCommand'),/--context=16384 qwen4$/);
  await page.selectOption('#shareContext','custom');
  await page.fill('#shareTokens','100');
  assert.ok(await page.isDisabled('#shareCopy'));
  await page.fill('#shareTokens','12288');
  assert.match(await page.inputValue('#shareCommand'),/--context=12288 qwen4$/);
  await page.selectOption('#shareInstall','coder30');
  assert.ok(await page.isHidden('#shareTokens'));
  await page.selectOption('#shareStorage','local');
  assert.match(await page.inputValue('#shareCommand'),/\| bash -s -- --share --qr --local coder30$/);
  await page.selectOption('#shareInstall','coder48');
  await page.selectOption('#shareContext','8192');
  assert.match(await page.inputValue('#shareCommand'),/\| bash -s -- --share --qr --local coder48$/);
  await page.selectOption('#shareContext','32768');
  assert.match(await page.inputValue('#shareCommand'),/--context=32768 coder48$/);

  await page.selectOption('#shareKind','swap');
  for(const width of [390,1180]) {
    await page.setViewportSize({width,height:900});
    for(const id of ['Command','Image','Target','Send']) {
      const box=await page.locator('#share'+id).boundingBox();
      assert.ok(box && box.x >= 0 && box.x+box.width <= width+1,'Share '+id+' at '+width);
    }
  }
  await page.selectOption('#shareKind','chat');
  await page.check('#shareConsent');
  await page.fill('#sharePrompt','ทักทาย');
  assert.equal(await page.isChecked('#shareConsent'),false);
  await page.check('#shareConsent');
  const sent=page.waitForResponse('**/api/runpod/share/jobs');
  await page.click('#shareSend');
  const submitted=await sent;
  assert.equal(submitted.status(),202,await submitted.text());
  const job=await worker('poll');
  assert.equal(job.prompt,'ทักทาย');
  assert.equal(job.id,(await submitted.json()).id);
  const output='<b>สวัสดี</b>';
  await worker('result',{id:job.id,output});
  await page.locator('#shareResult').filter({hasText:output}).waitFor({timeout:8000});
  assert.equal(await page.locator('#shareResult b').count(),0);
  assert.equal(await page.isChecked('#shareConsent'),false);
  assert.deepEqual(await readProvider(),providerBeforeShare);
  page.once('dialog',dialog=>dialog.accept());
  await page.click('#shareWorkers button');
  await page.locator('#shareCount').filter({hasText:'0 เครื่อง'}).waitFor({timeout:5000});
  await page.locator('#sharedGpu').evaluate(el=>el.open=false);
  console.log('Opt-in RunPod sharing, mobile controls, result isolation and disconnect passed');
  const artist=shareWorkerFixture(base);
  await artist('join',{profile:'duo',consent:true,maliTurn:true,paintOptions:true,duoFocus:true});
  const chat=await context.newPage();
  chat.on('pageerror',error=>errors.push(error.message));
  await chat.goto(base+'/admin/coding');
  await chat.locator('#paintToggle').waitFor({timeout:8000});
  for(const width of [375,1180]) {
    await chat.setViewportSize({width,height:840});
    await chat.click('#paintToggle');
    await chat.locator('#paintPanel').waitFor({timeout:3000});
    for(const id of ['paintToggle','paintSource','attach','send']) {
      const bounds=await chat.locator('#'+id).boundingBox();
      assert.ok(bounds && bounds.x>=0 && bounds.x+bounds.width<=width+1,id+' at '+width);
    }
    if(width===375) await chat.click('#paintToggle');
  }
  assert.equal(await chat.locator('#modeToggle').isVisible(),false);
  await chat.check('#paintReview');
  const prompt='แมวส้มดูท้องฟ้า';
  await chat.fill('#msg',prompt);
  await chat.click('#send');
  await chat.click('#dlgNo');
  assert.equal(await chat.inputValue('#msg'),prompt);
  await chat.click('#send');
  const submit=chat.waitForResponse('**/api/runpod/share/jobs');
  await chat.click('#dlgOk');
  const receipt=await submit;
  assert.equal(receipt.status(),202,await receipt.text());
  assert.deepEqual(receipt.request().postDataJSON(),{prompt,profile:'duo',kind:'image',allowExternal:true,maliTurn:true});
  const task=await artist('poll');
  assert.equal(task.prompt,prompt);
  await artist('beat',{id:task.id,stage:'reviewing'});
  await chat.locator('.paint-card').filter({hasText:'ปลุกมะลิ'}).waitFor({timeout:6000});
  await chat.click('#send');
  await chat.locator('.paint-card button').waitFor({timeout:5000});
  const report='ภาพแมวส้ม <b>บนหลังคา</b>', expanded='Orange cat on a roof';
  const png=await chat.evaluate(()=>document.createElement('canvas').toDataURL().split(',')[1]);
  const data=Buffer.concat([Buffer.from(JSON.stringify({report,expanded})+'\n'),Buffer.from(png,'base64')]);
  await artist('result',{id:task.id,output:data});
  await chat.click('.paint-card button');
  const image=chat.locator('.paint-card img[src^="/api/studio/media/"]');
  await image.waitFor({timeout:10000});
  await chat.locator('.paint-card summary').click();
  assert.ok((await chat.locator('.paint-card').innerText()).includes(expanded));
  assert.ok((await chat.locator('.paint-card').innerText()).includes(report));
  assert.equal(await chat.locator('.paint-card b').count(),0);
  await chat.click('#paintToggle');
  assert.ok(await chat.locator('#modeToggle').isVisible());
  await chat.reload();
  await image.waitFor({timeout:10000});
  assert.ok(await image.evaluate(async img=>{await img.decode(); return img.naturalWidth>0;}));
  assert.ok((await chat.locator('.paint-card').innerText()).includes(report));
  const turns=[];
  chat.on('request',request=>{
    if(request.method()==='POST' && request.url().endsWith('/api/runpod/share/jobs')) turns.push(request.postDataJSON());
  });
  await chat.click('#paintToggle');
  async function sendTurn(text,reference=false) {
    await chat.fill('#msg',text);
    await chat.click('#send');
    if(reference) {
      await chat.locator('#dlgMsg').filter({hasText:'ภาพอ้างอิง 1 ภาพ'}).waitFor({timeout:3000});
      await chat.click('#dlgNo');
      assert.equal(await chat.locator('#chips img').count(),1);
      await chat.click('#send');
    }
    await chat.click('#dlgOk');
    const turn=await artist('poll');
    assert.equal(turn.prompt,text);
    assert.equal(turn.maliTurn,true);
    if(reference) {
      assert.equal(turn.useReference,true);
      assert.equal(turn.images.length,1);
      assert.match(turn.images[0],/^data:image\/jpeg;base64,\/9j\//);
      assert.ok(!JSON.stringify(turn).includes('private.png'));
      await chat.locator('#chips img').waitFor({state:'detached',timeout:3000});
      assert.ok(await chat.locator('.chat-photos img').count());
    } else assert.deepEqual(turn.images,[]);
    return turn.id;
  }
  const question='ขอไอเดียสี ยังไม่ต้องวาด', reply='ลองใช้สีฟ้า <b>ตัดกับส้ม</b>';
  const vaultId=crypto.randomUUID(), original=Buffer.from(png,'base64');
  let reads=0;
  await chat.route('**/api/studio/vault/**',route=>{
    const url=new URL(route.request().url());
    if(url.pathname.endsWith('/storage')) return route.fulfill({json:{remainingBytes:5000,limitBytes:10000}});
    if(url.pathname.endsWith('/items')) return route.fulfill({json:{items:[
      {id:vaultId,mime:'image/png',sizeBytes:original.length,name:'private.png',createdAt:Date.now()}
    ]}});
    if(url.pathname.endsWith('/'+vaultId+'/file')) reads++;
    return route.fulfill({body:original,contentType:'image/png'});
  });
  await chat.click('#attach');
  await chat.getByText('จาก Image Vault',{exact:true}).click();
  await chat.click('.iv-pick');
  await chat.click('.iv-foot .iv-main');
  await chat.locator('#chips img').waitFor({timeout:3000});
  assert.equal(reads,0);
  const questionId=await sendTurn(question,true);
  assert.equal(reads,1);
  assert.ok(!JSON.stringify(turns).includes(vaultId));
  await artist('result',{id:questionId,output:JSON.stringify({reply})+'\n'});
  const answer=chat.locator('.paint-card').filter({hasText:reply});
  await answer.waitFor({timeout:6000});
  assert.equal(await answer.locator('img,button,a,b,details,[role=status]').count(),0);
  const next='เปลี่ยนท้องฟ้าในภาพนี้เป็นสีคราม';
  await chat.setInputFiles('#file',{name:'bad.png',mimeType:'image/png',buffer:Buffer.from('bad')});
  await chat.locator('#chips').filter({hasText:'อ่านภาพไม่สำเร็จ'}).waitFor({timeout:3000});
  await chat.fill('#msg',next);
  await chat.click('#send');
  assert.equal(await chat.isVisible('#dlgOk'),false);
  await chat.setInputFiles('#file',{name:'private.png',mimeType:'image/png',buffer:Buffer.from(png,'base64')});
  await chat.locator('#chips img').waitFor({timeout:3000});
  const auto=await sendTurn(next,true);
  assert.equal(reads,1);
  await artist('beat',{id:auto,stage:'processing'});
  await chat.locator('.paint-card').filter({hasText:'พู่กันกำลังวาด'}).waitFor({timeout:6000});
  // A reload and a transient read failure must not require a new message or a second POST.
  await chat.route('**/api/runpod/share/jobs/'+auto+'?info=1', r=>r.fulfill({status:503,json:{error:'temporary'}}),{times:1});
  await chat.reload();
  await chat.locator('.paint-card').filter({hasText:'การเชื่อมต่อสะดุด'}).waitFor({timeout:8000});
  await artist('beat',{id:auto,stage:'reviewing'});
  await chat.locator('.paint-card').filter({hasText:'ปลุกมะลิ'}).waitFor({timeout:6000});
  await artist('result',{id:auto,output:data});
  await image.nth(1).waitFor({timeout:10000});
  assert.equal(await image.count(),2);
  assert.equal(await answer.count(),1);
  assert.deepEqual(turns.map(t=>t.prompt),[question,next]);
  assert.ok(turns.every(t=>t.maliTurn && !t.messages && !t.tools));
  assert.deepEqual(errors,[]);
  await checkDuoFocus(chat,artist,turns,image);
  await artist('leave');
  const phukan=shareWorkerFixture(base);
  await phukan('join',{profile:'image',consent:true});
  await chat.setViewportSize({width:375,height:840});
  await chat.selectOption('#qModel','paint:duo');
  await chat.locator('#paintAvailability').filter({hasText:'พบพู่กันเดี่ยว'}).waitFor({timeout:5000});
  await chat.selectOption('#qModel','paint:image');
  assert.equal(await chat.innerText('#send'),'ส่งให้พู่กัน');
  assert.equal(await chat.inputValue('#paintSource'),'image:test-gpu');
  await chat.selectOption('#paintSource','image:');
  await chat.locator('#paintAvailability').filter({hasText:'พู่กันพร้อมรับข้อความ'}).waitFor({timeout:5000});
  assert.equal(await chat.inputValue('#qModel'),'paint:image');
  const direct='ดอกไม้สีแดงบนโต๊ะไม้';
  await chat.fill('#msg',direct);
  await chat.click('#send');
  const drawing=chat.waitForResponse('**/api/runpod/share/jobs');
  await chat.click('#dlgOk');
  const response=await drawing;
  assert.equal(response.status(),202);
  assert.deepEqual(response.request().postDataJSON(),{prompt:direct,kind:'image',profile:'image',allowExternal:true});
  const received=await phukan('poll');
  assert.equal(received.prompt,direct);
  await phukan('result',{id:received.id,output:original});
  await image.nth(3).waitFor({timeout:10000});
  assert.equal(await chat.locator('.paint-card').last().locator('strong').innerText(),'พู่กัน');
  assert.doesNotMatch(await chat.locator('.paint-card').last().innerText(),/มะลิ/);
  await chat.click('#paintToggle');
  assert.equal(await chat.inputValue('#qModel'),'none');
  await phukan('leave');
  assert.deepEqual(errors,[]);
  console.log('Phukan from the chat selector without a chat model, private QR and shared image-only routing passed');
  await chat.close();
  console.log('Mali + Phukan consent, text, reference, automatic image delivery, pause, reload and reconnection passed');
  // A pending backend request must not hold the UI or reopen an older conversation.
  const historyPage = await context.newPage();
  historyPage.on('pageerror',error=>errors.push(error.message));
  const chats = ['slow','long','other'].map((id,i)=>({id,title:'chat-'+id,updated:100-i}));
  await historyPage.route('**/api/chats',route=>route.fulfill({json:chats}));
  let finishSlow, finishDelete, quickCalls=0;
  const blocked = new Promise(resolve=>{finishSlow=resolve;});
  const deletion = new Promise(resolve=>{finishDelete=resolve;});
  await historyPage.route('**/api/chats/*',async route=>{
    const id=route.request().url().split('/').pop();
    if (route.request().method()==='DELETE') {
      await deletion;
      return route.fulfill({json:{ok:true}});
    }
    if (id==='slow') await blocked;
    const view=Array.from({length:id==='long'?1000:1},(_,i)=>({r:'u',text:id+'-'+i}));
    return route.fulfill({json:{id,title:'chat-'+id,history:[{role:'user',text:id}],view}});
  });
  await historyPage.route('**/api/quick-key',async route=>{
    quickCalls++;
    assert.deepEqual(route.request().postDataJSON(),{key:'fixture-secret',testReply:false});
    return route.fulfill({json:{test:{ok:true,skipped:true},settings:{providers:[fixture],cur:0},
      name:'Fixture',host:'example.invalid',models:1,model:'test'}});
  });
  await historyPage.goto(base+'/admin/coding');
  const selectChat=async id=>historyPage.locator('#chatRows [data-chat="'+id+'"]').evaluate(row=>row.click());
  const slow=historyPage.waitForRequest('**/api/chats/slow');
  await selectChat('slow');
  await slow;
  await selectChat('long');
  await historyPage.locator('#log .m').filter({hasText:'long-999'}).first().waitFor({state:'attached',timeout:4000});
  finishSlow();
  assert.equal(await historyPage.locator('#log .m').count(),40);
  await historyPage.locator('#log .older-messages').evaluate(b=>b.click());
  assert.equal(await historyPage.locator('#log .m').count(),80);
  const deleting=historyPage.waitForRequest(r=>r.method()==='DELETE' && r.url().endsWith('/api/chats/long'));
  await historyPage.locator('#cDel').evaluate(b=>b.click());
  await historyPage.click('#dlgOk');
  await deleting;
  assert.equal(await historyPage.locator('[data-chat="long"]').count(),0);
  await selectChat('other');
  await historyPage.locator('#ttl').filter({hasText:'chat-other'}).waitFor({state:'attached',timeout:4000});
  finishDelete();
  await historyPage.evaluate(()=>{ location.hash='add-key'; });
  await historyPage.fill('#qKey','fixture-secret');
  await historyPage.press('#qKey','Enter');
  await historyPage.locator('#qOut').filter({hasText:'โหลดรายการโมเดลสำเร็จ'}).waitFor({timeout:5000});
  assert.equal(quickCalls,1);
  assert.equal(await historyPage.inputValue('#qKey'),'');
  assert.equal(await historyPage.locator('#ttl').textContent(),'chat-other');
  await historyPage.close();
  assert.deepEqual(errors,[]);
  console.log('Rapid chat switching, 1,000 messages, delayed delete and single key check passed');
  const roomPage=await context.newPage();
  roomPage.on('pageerror',error=>errors.push(error.message));
  const history=Array.from({length:100},(_,i)=>({role:i%2?'assistant':'user',text:i?'memory-'+i:'ห้ามลบไฟล์สำคัญ'}));
  const room=base+'/api/chats/room-test';
  assert.ok((await context.request.put(room,{data:{history,view:history.map(m=>({r:m.role==='user'?'u':'a',text:m.text})),title:'memory test',updated:Date.now()}})).ok());
  await roomPage.setViewportSize({width:390,height:844});
  await roomPage.goto(base+'/admin/coding');
  await roomPage.locator('#chatRows [data-chat="room-test"]').evaluate(row=>row.click());
  await roomPage.locator('#log').filter({hasText:'memory-99'}).waitFor({state:'attached'});
  await roomPage.click('#contextToggle');
  await roomPage.click('#contextCompact');
  await roomPage.locator('#memoryStatus').filter({hasText:'ย่อแล้ว 98'}).waitFor({timeout:6000});
  const first=roomPage.locator('#memoryRows textarea').first();
  assert.equal(await first.inputValue(),'ห้ามลบไฟล์สำคัญ');
  await first.fill('บันทึกที่แก้ไข');
  await roomPage.locator('#memoryRows button').first().click();
  await roomPage.locator('#memoryStatus').filter({hasText:'บันทึกแล้ว'}).waitFor({timeout:6000});
  const recalled=await (await context.request.get(room)).json();
  assert.equal(recalled.contextState.rows[0].note,'บันทึกที่แก้ไข');
  assert.deepEqual(recalled.history,history);
  assert.ok(await roomPage.locator('#contextDialog').evaluate(e=>e.scrollWidth<=e.clientWidth+1));
  await roomPage.click('#contextClose');
  await roomPage.reload();
  await roomPage.locator('#log').filter({hasText:'memory-99'}).waitFor({state:'attached'});
  await roomPage.click('#contextToggle');
  assert.equal(await first.inputValue(),'บันทึกที่แก้ไข');
  await roomPage.locator('#memoryRows .memory-row').first().getByText('ลบความจำ').click();
  await roomPage.locator('#memoryStatus').filter({hasText:'บันทึกแล้ว'}).waitFor();
  const edited=await (await context.request.get(room)).json();
  assert.ok(!edited.contextState.rows.some(r=>r.note==='บันทึกที่แก้ไข'));
  assert.equal(edited.history.length,100);
  await roomPage.close();
  assert.deepEqual(errors,[]);
  console.log('Compaction, memory editing, deletion and reload preserved all original messages');
  // Six ten-second ticks with one saved, ready Pod. Count real browser
  // requests against local fixtures, independently of Cloudflare CPU time.
  const requests={bootstrap:0,diagnostics:0};
  await page.route('**/api/studio/gpu/bootstrap', route => {
    requests.bootstrap++;
    return route.fulfill({json:{status:'online',phase:'ready',mode:'ephemeral',verified:['image']}});
  });
  await page.route('**/api/studio/gpu/test-gpu/diagnostics', route => {
    requests.diagnostics++;
    return route.fulfill({json:{status:'ok',diagnostics:{}}});
  });
  const now=Date.now();
  await page.clock.install({time:new Date(now)});
  await page.clock.pauseAt(new Date(now+2000));
  await page.goto('about:blank');
  await page.goto(base+'/admin/coding#gpu');
  await row.waitFor({state:'visible',timeout:5000});
  const tick = async () => {
    await page.clock.fastForward(10_000);
    await row.locator('[data-install]').evaluate(async el=>{
      const card=el.closest('.gpu-endpoint');
      if (!card.dataset.polling && !card.dataset.telemetryBusy) return;
      await new Promise(resolve=>{
        const observer=new MutationObserver(()=>{
          if (card.dataset.polling || card.dataset.telemetryBusy) return;
          observer.disconnect(); resolve();
        });
        observer.observe(card,{attributes:true});
      });
    });
  };
  for(let i=0;i<6;i++) await tick();
  console.log('GPU panel requests in 60 simulated seconds',requests);
  assert.deepEqual(requests,{bootstrap:1,diagnostics:2});
  await row.locator('[data-action="telemetry"]').evaluate(button=>button.click());
  await tick();
  assert.equal(requests.diagnostics,3,'manual refresh remains available');
  await page.locator('#gpuBox').evaluate(el=>el.open=false);
  for(let i=0;i<6;i++) await tick();
  assert.deepEqual(requests,{bootstrap:1,diagnostics:3},'no polling in collapsed GPU panel');
  assert.deepEqual(errors, [], 'No browser JavaScript exceptions');
} finally {
  if (browser) await browser.close();
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited;
  }
  fs.rmSync(data, { recursive: true, force: true });
}
