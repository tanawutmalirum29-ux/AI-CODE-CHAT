import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');

test('left sidebar scrolls vertically only and wraps overflowing content', () => {
  assert.match(html, /aside\{[^}]*overflow-y:auto;overflow-x:hidden/s);
  assert.match(html, /aside\{[^}]*touch-action:pan-y/s);
  assert.match(html, /aside \.row\{[^}]*flex-wrap:wrap/s);
  assert.match(html, /aside small,aside summary,aside pre,aside code,aside strong,aside span\{overflow-wrap:anywhere\}/);
  assert.match(html, /html\{[^}]*overflow-x:hidden/);
});

test('user prompts and assistant responses expose per-message copy actions', () => {
  assert.match(html, /function addMessageCopyAction\(node, text\)/);
  assert.match(html, /add\('user',[\s\S]{0,240}, text, fragment\);/);
  assert.match(html, /addMessageCopyAction\(wait, txt\(\)\)/);
  assert.match(html, /add\('assistant',[\s\S]{0,400}, assistantText, fragment\)/);
  assert.match(html, /button\.dataset\.a = 'copy-message'/);
});

test('chat copy uses raw message text and has a clipboard fallback for mobile browsers', () => {
  assert.match(html, /button\.copyText = value/);
  assert.match(html, /navigator\.clipboard\?\.writeText/);
  assert.match(html, /document\.execCommand\('copy'\)/);
  assert.match(html, /const assistantText = v\.text \?\?/);
  assert.match(html, /addMessageCopyAction\(wait, txt\(\)\)/);
});

test('UI version is synchronized with package version', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.match(html, new RegExp(`<meta name="app-version" content="${pkg.version.replaceAll('.', '\\.')}">`));
});

test('admin password-only gate stays separate from the public Studio', async () => {
  assert.match(html, /id="passwordGate"/);
  assert.match(html, /id="passwordForm"/);
  assert.match(html, /id="accessPassword"/);
  assert.doesNotMatch(html, /id="accessUsername"|id="accessOtp"/);
  assert.match(html, /\/api\/auth\/admin\/login/);
  const home = await readFile(new URL('../public/home.html', import.meta.url), 'utf8');
  assert.match(home, /สร้างภาพได้ทันที ไม่ต้องสร้างบัญชี/);
  assert.match(home, /\/api\/public\/me/);
  assert.doesNotMatch(html, /\/api\/auth\/github|github\.com\/login\/device/);
});

test('RunPod Qwen Chat is no longer offered and deleting it purges only its turns', async () => {
  const server = await readFile(new URL('../server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /pRunpodChat|runpod-chat/);
  assert.match(html, /isRunpodQwenProvider/);
  assert.match(html, /ลบเฉพาะรอบที่ใช้โมเดลนี้/);
  assert.match(server, /app\.post\('\/api\/providers\/reconcile'/);
  assert.match(server, /planRunpodQwenTurnPurge/);
  assert.match(server, /แยกประวัติ Qwen ออกจากประวัติอื่นอย่างปลอดภัยไม่ได้/);
  assert.doesNotMatch(server, /providers\/:id\/runpod-chat/);
});

test('public Studio exposes only image, video, and face-swap controls', async () => {
  const home = await readFile(new URL('../public/home.html', import.meta.url), 'utf8');
  for (const mode of ['image', 'video', 'swap']) assert.match(home, new RegExp(`data-mode="${mode}"`));
  assert.match(home, /state\.admin \? '\/api\/studio' : '\/api\/public\/studio'/);
  assert.doesNotMatch(home, /ตั้งค่าขั้นสูง|คงใบหน้า|ต่อจากภาพที่เพิ่งเจน|API key/i);
});

test('dedicated control center keeps media primary without a global public toggle', async () => {
  const admin = await readFile(new URL('../public/admin.html', import.meta.url), 'utf8');
  const controller = await readFile(new URL('../public/admin.js', import.meta.url), 'utf8');
  const server = await readFile(new URL('../server.js', import.meta.url), 'utf8');
  const home = await readFile(new URL('../public/home.html', import.meta.url), 'utf8');
  assert.match(admin, /href="\/admin\/studio"/);
  assert.match(admin, /href="\/admin\/coding"/);
  assert.match(admin, /data-page="overview"/);
  assert.match(admin, /data-page="public"/);
  assert.doesNotMatch(admin, /id="publicEnabled"/);
  assert.doesNotMatch(controller, /publicEnabled/);
  assert.match(controller, /const verified = await api\('admin\/public-config'\)/);
  assert.match(controller, /admin\/system-status/);
  assert.match(controller, /admin\/public-config\/verify-moderation/);
  assert.match(server, /app\.get\('\/admin\/coding'/);
  assert.match(home, /ไม่จำกัดเครดิต/);
});

test('Studio refreshes pending or expired items but skips idle, hidden and already-followed jobs', async () => {
  const home = await readFile(new URL('../public/home.html', import.meta.url), 'utf8');
  const state = {me:{admin:true},items:[]}, document = {hidden:false};
  let tick, calls = 0;
  vm.runInNewContext(home.slice(home.indexOf('    function resume()'),home.indexOf("    window.addEventListener('focus', resume)")), {
    state, document, refresh(){ calls++; }, setInterval(fn,ms){ assert.equal(ms,10000); tick=fn; }
  });
  tick(); assert.equal(calls,0);
  state.running=true; tick(); assert.equal(calls,1);
  state.submitting=true; tick(); assert.equal(calls,1);
  state.submitting=false; document.hidden=true; tick(); assert.equal(calls,1);
  document.hidden=false; state.running=false; state.items=[{vaultSaving:true}]; tick(); assert.equal(calls,2);
  state.me={admin:false}; state.items=[{expiresAt:Date.now()-1}]; tick(); assert.equal(calls,3);
});

test('provider picker hides empty defaults and routes image/video models to Studio only', () => {
  assert.match(html, /const DEFAULT_PROVIDERS = \[\]/);
  assert.match(html, /classifyMediaModel\(entry, overrides\)/);
  assert.match(html, /const eligible = providers\.map/);
  assert.match(html, /ยังไม่มี AI แชทที่เชื่อมต่อ/);
  assert.match(html, /stAutoRefreshedProviders\.add\(p\.id\)/);
});

test('live Agent UI keeps real tool diffs and replaces the AI Activity panel with compact status', () => {
  assert.match(html, /const toolDiffHtml = change/);
  assert.match(html, /tool-diff-line \$\{type\}/);
  assert.match(html, /s\.changes = Array\.isArray\(o\.res\.changes\)/);
  assert.match(html, /const activityHtml = \(a, live\) =>/);
  assert.match(html, /if \(!live\)/);
  assert.match(html, /const legacyPlan = Array\.isArray\(a\.planSteps\)/);
  assert.match(html, /class="run-status"/);
  assert.match(html, /data-activity-elapsed/);
  assert.match(html, /tool-call-action/);
  assert.doesNotMatch(html, /AI Activity · ลำดับการทำงาน|run-activity|extractVisiblePlanSteps|stripVisiblePlanFromText/);
});

test('live Agent UI separates public activity from private model reasoning', () => {
  assert.match(html, /не отображает? .*Chain of Thought|не раскрывает? .*Chain of Thought|ไม่แสดงเนื้อหาความคิดภายใน/i);
  assert.match(html, /Provider ส่งข้อผิดพลาดชั่วคราว/);
});
