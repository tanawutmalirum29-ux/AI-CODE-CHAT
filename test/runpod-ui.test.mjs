import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const presetLine = name => html.split('\n').find(l => l.includes(`name: '${name}'`)) || '';

test('GPU box supports multiple editable endpoints, custom Pod ports and per-endpoint tests', () => {
  for (const id of ['gpuBox', 'gpuEndpoints', 'gpuAdd', 'gpuSave', 'gpuMsg']) assert.ok(html.includes(`id=\"${id}\"`), id);
  assert.match(html, /data-field=\"name\"/);
  assert.match(html, /data-field=\"url\"/);
  assert.match(html, /data-field=\"port\"/);
  assert.match(html, /data-field=\"key\"/);
  assert.match(html, /data-action=\"test\"/);
  assert.match(html, /data-action=\"remove\"/);
  assert.ok(html.includes('https://${v}-${Math.max(1, Math.min(Number(port) || 8001, 65535))}.proxy.runpod.net/v1'));
  assert.doesNotMatch(html, /GPU_IMG_MODEL|gpuImgUrl|gpuImgKey/);
  assert.match(html, /studioModelKinds/);
  assert.match(html, /studioModelMetadata/);
  assert.match(html, /STUDIO_MODEL_CACHE_MS/);
  assert.match(html, /gpuCaptureEdits\(\)/);
  assert.match(html, /gpuEdits\.clear\(\)/);
  assert.match(html, /studioStepsMax/);
  assert.match(html, /stSec'\)\.max/);
  assert.match(html, /Key ผิดหรือไม่มีสิทธิ์/);
  assert.match(html, /Pod ปิดหรือ API ยังไม่พร้อม/);
  assert.match(html, /ลิงก์ผิดหรือ DNS\/ใบรับรองไม่ถูกต้อง/);
  assert.match(html, /type: 'openai'/);
});

test('GPU box is inside Studio and the coding diagnostics row is gone', () => {
  assert.ok(html.indexOf('id="gpuBox"') > html.indexOf('id="studio"'));
  assert.doesNotMatch(html, /RunPod Coding Gateway|result\.coding/);
});

test('browser code contains no real secrets or tokens', () => {
  assert.doesNotMatch(html, /sk-[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|rpa_[A-Za-z0-9]{10,}|kob_[A-Za-z0-9]{12,}/);
});

test('Studio exposes the advanced image controls and guards the YOUR_POD_ID placeholder', () => {
  for (const id of ['stAdv', 'stNeg', 'stSteps', 'stCfg', 'stSeed', 'stDenoise', 'stMaskBtn', 'stMaskFile', 'stAspect', 'stCount', 'stEditCanvas', 'stEditBrush', 'stEditZoom', 'stEditUndo', 'stEditRedo', 'stEditClear', 'stEditConfirmCrop', 'stEditSaveMask', 'stEditCropClear', 'stEditScope', 'stEditScopeRow']) assert.ok(html.includes(`id="${id}"`), id);
  assert.match(html, /hasPodPlaceholder\(body\.provider\.baseUrl\)/);
  assert.match(html, /โปร่งใส\/ขาว = แก้/);
  assert.match(html, /เลิกครอป/);
  assert.match(html, /Mask นี้ใช้กับตัวละครสมมติที่เป็นผู้ใหญ่เท่านั้น/);
  assert.match(html, /stUploadCanvas\(imageCanvas, 'studio-frame', 'image\/png'\)/);
  assert.match(html, /globalCompositeOperation = 'copy'/, 'pad transform must preserve transparent edit areas');
  assert.match(html, /sourceId: stEd\.sourceId/, 'painted masks stay bound to the source image');
  assert.match(html, /body\.fictionalAdultOnly = !!\$\('#stEditScope'\)\.checked/);
  assert.match(html, /type=\"range\" min=\"0\.05\" max=\"1\" step=\"0\.05\" value=\"0\.70\"/);
  assert.match(html, /hasPodPlaceholder\(\$\('#pUrl'\)\.value\)/);
});

test('protected security module is not weakened: guards.js still blocks private hosts', async () => {
  const { isPrivateHost, assertPublic } = await import('../src/runtime/guards.js');
  assert.ok(isPrivateHost('127.0.0.1') && isPrivateHost('localhost'));
  // ชื่อโฮสต์ที่ DNS ชี้เข้า IP ภายใน (เช่น พอร์ต ComfyUI 8188) ต้องถูกบล็อกเหมือนเดิม
  await assert.rejects(() => assertPublic('https://pod-8188.example.com', false, async () => [{ address: '10.0.0.5' }]));
  await assert.doesNotReject(() => assertPublic('https://abc-8001.proxy.runpod.net', false, async () => [{ address: '34.120.1.1' }]));
});

test('legacy RunPod Image provider is auto-detected and migrated without discarding stored credentials', () => {
  const server = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(server, /String\(p\.name \|\| o\?\.name \|\| ''\) === 'RunPod Image'/);
  assert.match(server, /const chatOnly = !!\(p\.chatOnly \|\| o\?\.chatOnly\)/);
  assert.match(server, /gpuEndpoint: !chatOnly && !!\(p\.gpuEndpoint \|\| o\?\.gpuEndpoint \|\| legacyRunPod\)/);
  assert.match(server, /same \? o\.apiKey \|\| ''/);
  assert.match(server, /studioModelKinds: modelKinds/);
});

test('server fetches the OpenAI-compatible model catalog via /models and keeps model metadata', () => {
  const server = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(server, /p\.base \+ '\/models'/);
  assert.match(server, /modelDetails/);
  assert.match(server, /classifyMediaModel\(m, saved\?\.studioModelKinds/);
  assert.match(server, /capabilities/);
  assert.match(server, /'kind','type','task','modality','modalities','capabilities'/);
});
