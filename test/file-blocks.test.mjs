import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-test-'));
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.LOCAL_WORKSPACE_DIR = path.join(tmp, 'ws');
process.env.SESSION_SECRET ||= 'test-secret-test-secret-test-secret-123';
process.env.DATA_KEY ||= 'test-data-key-test-data-key-test-data-key-123';

const fb = await import('../file-blocks.mjs');
const { parseFileBlocks, blocksToWriteFiles, hasFileBlocks, chooseAgentStyle, getToolProfile, setToolProfile, clearToolProfiles, isSafeRelPath } = fb;

test('parseFileBlocks: FILE / EDIT / DELETE และตัด code fence รอบเนื้อหา', () => {
  const text = [
    'แผนสั้นๆ',
    '<<<FILE: src/a.js>>>',
    '```js',
    'export const a = 1;',
    '```',
    '<<<END>>>',
    '<<<EDIT: src/b.js>>>',
    '<<<<<<< SEARCH',
    'old()',
    '=======',
    'neu()',
    '>>>>>>> REPLACE',
    '<<<<<<< SEARCH',
    'x',
    '=======',
    'y',
    '>>>>>>> REPLACE',
    '<<<END>>>',
    '<<<DELETE: old/c.js>>>'
  ].join('\n');
  assert.ok(hasFileBlocks(text));
  const r = parseFileBlocks(text);
  assert.equal(r.blocks.length, 3);
  assert.deepEqual(r.blocks[0], { kind: 'FILE', path: 'src/a.js', content: 'export const a = 1;' });
  assert.equal(r.blocks[1].edits.length, 2);
  assert.deepEqual(r.blocks[1].edits[0], { old_str: 'old()', new_str: 'neu()' });
  assert.deepEqual(r.blocks[2], { kind: 'DELETE', path: 'old/c.js' });
  assert.equal(r.incomplete, null);
});

test('parseFileBlocks: บล็อกที่ถูกตัด (ไม่มี END) ไม่ถูกเขียน และ path อันตรายถูกข้าม', () => {
  const r = parseFileBlocks('<<<FILE: ok.js>>>\nA\n<<<END>>>\n<<<FILE: ../evil.js>>>\nB\n<<<END>>>\n<<<FILE: big.js>>>\nถูกตัดตรงนี้');
  assert.deepEqual(r.blocks.map(b => b.path), ['ok.js']);
  assert.equal(r.invalid.length, 1);
  assert.deepEqual(r.incomplete, { kind: 'FILE', path: 'big.js' });
  assert.ok(!isSafeRelPath('/etc/passwd') && !isSafeRelPath('a/../b') && isSafeRelPath('src/x.js'));
});

test('blocksToWriteFiles: FILE ล่าสุดทับ, EDIT ต่อ FILE เดียวกันถูกประกอบ, DELETE ทับ', () => {
  const files = blocksToWriteFiles([
    { kind: 'FILE', path: 'a.js', content: 'one two' },
    { kind: 'EDIT', path: 'a.js', edits: [{ old_str: 'two', new_str: '2' }] },
    { kind: 'EDIT', path: 'b.js', edits: [{ old_str: 'x', new_str: 'y' }] },
    { kind: 'DELETE', path: 'c.js' }
  ]);
  assert.deepEqual(files.find(f => f.path === 'a.js'), { path: 'a.js', content: 'one 2' });
  assert.equal(files.find(f => f.path === 'b.js').edits.length, 1);
  assert.equal(files.find(f => f.path === 'c.js').delete, true);
});

test('chooseAgentStyle: auto ใช้ tools เว้นแต่โปรไฟล์โมเดลเป็น blocks; env บังคับได้', () => {
  assert.equal(chooseAgentStyle({}), 'tools');
  assert.equal(chooseAgentStyle({ profile: 'blocks' }), 'blocks');
  assert.equal(chooseAgentStyle({ envStyle: 'blocks', profile: 'tools' }), 'blocks');
  assert.equal(chooseAgentStyle({ envStyle: 'tools', profile: 'blocks' }), 'tools');
});

// ---------- e2e: runAgent + provider จำลอง (OpenAI SSE) ----------
let runAgent = null;
try { ({ runAgent } = await import('../server.js')); }
catch (e) { if (e?.code !== 'ERR_MODULE_NOT_FOUND') throw e; /* ยังไม่ได้ npm install: ข้าม e2e */ }
const e2e = { skip: runAgent ? false : 'ต้อง npm install (express/pg) ก่อนจึงรัน e2e ได้' };
const { workspace } = await import('../local-workspace.js');

// provider จำลองตัวเดียวตลอดไฟล์ (base URL คงที่ เพราะโปรไฟล์โมเดลผูกกับ base+model)
const state = { replies: [], seen: [] };
const fakeSrv = http.createServer((req, res) => {
  let body = '';
  req.on('data', d => body += d);
  req.on('end', () => {
    state.seen.push(JSON.parse(body));
    const text = state.replies[Math.min(state.seen.length - 1, state.replies.length - 1)];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
});
await new Promise(resolve => fakeSrv.listen(0, '127.0.0.1', resolve));
const FAKE_BASE = `http://127.0.0.1:${fakeSrv.address().port}`;
test.after(() => fakeSrv.close());

async function run({ login, model, replies, userText = 'แก้บั๊กให้หน่อย', seed = {} }) {
  const entries = Object.entries(seed).map(([p, content]) => ({ path: p, content }));
  if (entries.length) workspace.write(login, entries);
  state.replies = replies; state.seen = [];
  const events = [];
  const p = { type: 'openai', base: FAKE_BASE, model, key: 'k', maxTokens: 4000 };
  await runAgent({
    p, system: 'sys', messages: [{ role: 'user', text: userText }], mode: 'local',
    ctx: { login, workspaceLogin: login, projectId: null, preloadComplete: true, initialManifest: workspace.manifest(login) },
    signal: new AbortController().signal, send: o => events.push(o), creditRate: null
  });
  const done = events.find(e => e.done);
  const text = events.map(e => e.t || '').join('');
  return { seen: state.seen, events, done, text, p };
}
const readWs = (login, p) => String(workspace.read(login, p)).replace(/^\[[^\n]*\]\n?/, '');

test('e2e blocks: โมเดลส่งบล็อก → เขียนไฟล์ครบด้วย Model API Request เดียว ไม่มี tool call', e2e, async () => {
  clearToolProfiles();
  process.env.AGENT_STYLE = 'blocks';
  try {
    const login = 'guest_blocks-1';
    const reply = 'แผน\n<<<FILE: src/a.js>>>\nexport const a = 1;\n<<<END>>>\n<<<EDIT: src/b.js>>>\n<<<<<<< SEARCH\nconst v = 1;\n=======\nconst v = 2;\n>>>>>>> REPLACE\n<<<END>>>';
    const r = await run({ login, model: 'm-blocks', replies: [reply], seed: { 'src/b.js': 'const v = 1;\nexport default v;\n' } });
    assert.equal(r.done.requests.attempted, 1);
    assert.equal(r.done.wrote, true);
    assert.equal(r.seen.length, 1);
    assert.equal(r.seen[0].tools, undefined, 'โหมดบล็อกต้องไม่ส่ง tools');
    assert.match(readWs(login, 'src/a.js'), /export const a = 1;/);
    assert.match(readWs(login, 'src/b.js'), /const v = 2;/);
    assert.match(r.text, /แอปเขียนไฟล์จากบล็อกแล้ว/);
  } finally { delete process.env.AGENT_STYLE; }
});

test('e2e blocks: syntax ผิดในไฟล์ → ขอแก้เฉพาะจุด 1 รอบ แล้วจบ (รวม 2 request)', e2e, async () => {
  clearToolProfiles();
  process.env.AGENT_STYLE = 'blocks';
  try {
    const login = 'guest_blocks-2';
    const bad = '<<<FILE: src/x.js>>>\nexport const x = ;\n<<<END>>>';
    const good = '<<<FILE: src/x.js>>>\nexport const x = 1;\n<<<END>>>';
    const r = await run({ login, model: 'm-blocks2', replies: [bad, good] });
    assert.equal(r.done.requests.attempted, 2);
    assert.match(readWs(login, 'src/x.js'), /export const x = 1;/);
    const repairMsg = r.seen[1].messages.at(-1).content;
    assert.match(String(repairMsg), /ผลตรวจอัตโนมัติจากแอป/);
  } finally { delete process.env.AGENT_STYLE; }
});

test('e2e auto: โมเดลไม่เรียก tool → สลับโหมดบล็อกและทำต่อใน Run เดิม (2 request) ไม่ต้องสั่งซ้ำ', e2e, async () => {
  clearToolProfiles();
  const login = 'guest-auto-1';
  const lazy = 'แผนการดำเนินงาน: 1... เริ่มดำเนินการแก้ไขไฟล์ทั้งหมดครับ';
  const blocks = '<<<FILE: out.txt>>>\nhello\n<<<END>>>';
  const r1 = await run({ login, model: 'm-lazy', replies: [lazy, blocks] });
  assert.equal(r1.done.requests.attempted, 2, 'รอบแรกไม่เรียก tool + รอบสลับโหมดบล็อก');
  assert.ok(Array.isArray(r1.seen[0].tools), 'request แรกยังส่ง tools ตามปกติ');
  assert.equal(r1.seen[1].tools, undefined, 'request ที่สองต้องไม่ส่ง tools');
  assert.equal(getToolProfile(r1.p), 'blocks', 'ต้องจำว่าโมเดลนี้ไม่เรียก tool');
  assert.equal(r1.done.wrote, true);
  assert.match(readWs(login, 'out.txt'), /hello/);
  assert.match(r1.text, /สลับเป็นโหมดบล็อกไฟล์/);

  // รอบถัดไปของโมเดลเดิมใช้โหมดบล็อกตั้งแต่ request แรก
  const r2 = await run({ login, model: 'm-lazy', replies: ['<<<FILE: out2.txt>>>\nhi\n<<<END>>>'] });
  assert.equal(r2.seen[0].tools, undefined);
  assert.equal(r2.done.requests.attempted, 1);
});

test('e2e auto: สลับโหมดบล็อกแล้วโมเดลยังไม่ส่งบล็อก → หยุดพร้อมคำเตือน ไม่วนส่ง request ซ้ำ', e2e, async () => {
  clearToolProfiles();
  const lazy = 'แผนการดำเนินงาน: 1... เริ่มดำเนินการแก้ไขไฟล์ทั้งหมดครับ';
  const r = await run({ login: 'guest-auto-3', model: 'm-lazy2', replies: [lazy, lazy] });
  assert.equal(r.done.requests.attempted, 2);
  assert.match(r.text, /ไม่ได้ส่งบล็อกไฟล์/);
});

test('e2e auto: โมเดลที่ตอบเป็นบล็อกเองทั้งที่ได้ tools → ยอมรับและเขียนไฟล์ ไม่เสีย request เพิ่ม', e2e, async () => {
  clearToolProfiles();
  const login = 'guest-auto-2';
  const r = await run({ login, model: 'm-fallback', replies: ['<<<FILE: z.txt>>>\nzed\n<<<END>>>'] });
  assert.equal(r.done.requests.attempted, 1);
  assert.match(readWs(login, 'z.txt'), /zed/);
});

test('workspace.check: จับ syntax error ของไฟล์ ESM (.js ที่ใช้ export) แม้ package.json ไม่ตั้ง type=module', () => {
  const login = 'guest-esm-check';
  workspace.write(login, [{ path: 'a.js', content: 'export const x = ;\n' }, { path: 'ok.js', content: 'export const y = 1;\n' }, { path: 'cjs.js', content: 'const z = ;\n' }]);
  const out = workspace.check(login, [{ path: 'a.js' }, { path: 'ok.js' }, { path: 'cjs.js' }]);
  assert.match(out, /✗ a\.js/);
  assert.match(out, /✓ ok\.js/);
  assert.match(out, /✗ cjs\.js/);
});
