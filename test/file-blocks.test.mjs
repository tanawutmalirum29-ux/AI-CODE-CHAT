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

const fb = await import('../src/legacy/file-blocks.mjs');
const { parseFileBlocks, blocksToWriteFiles, hasFileBlocks, chooseAgentStyle, isSafeRelPath } = fb;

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
const { runAgent } = await import('../server.js');
const { workspace } = await import('../src/agent/local-workspace.js');

// Each run supplies the SSE replies the mock provider should send.
const state = { replies: [], seen: [] };
const fakeSrv = http.createServer((req, res) => {
  let body = '';
  req.on('data', d => body += d);
  req.on('end', () => {
    state.seen.push(JSON.parse(body));
    const reply = state.replies[state.seen.length - 1];
    if (reply === undefined) {
      res.writeHead(400).end('unexpected extra provider request');
      return;
    }
    const delta = typeof reply === 'string' ? { content: reply } : { tool_calls: [reply] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
});
await new Promise(resolve => fakeSrv.listen(0, '127.0.0.1', resolve));
const FAKE_BASE = `http://127.0.0.1:${fakeSrv.address().port}`;
test.after(() => fakeSrv.close());

async function run({ login, model, replies, userText = 'แก้บั๊กให้หน่อย', seed = {}, mode = 'local' }) {
  const entries = Object.entries(seed).map(([p, content]) => ({ path: p, content }));
  if (entries.length) workspace.write(login, entries);
  state.replies = replies; state.seen = [];
  const events = [];
  const p = { type: 'openai', base: FAKE_BASE, model, key: 'k', maxTokens: 4000 };
  await runAgent({
    p, system: 'sys', messages: [{ role: 'user', text: userText }], mode,
    ctx: { login, workspaceLogin: login, projectId: null, preloadComplete: true, initialManifest: workspace.manifest(login) },
    signal: new AbortController().signal, send: o => events.push(o), creditRate: null
  });
  const done = events.find(e => e.done);
  const text = events.map(e => e.t || '').join('');
  return { seen: state.seen, done, text };
}
const readWs = (login, p) => String(workspace.read(login, p)).replace(/^\[[^\n]*\]\n?/, '');

function writeCall(files) {
  return {
    id: 'write', index: 0, type: 'function',
    function: { name: 'local_write_files', arguments: JSON.stringify({ files, done: true }) }
  };
}

test('a write tool call creates and edits files in one provider request', async () => {
  const login = 'guest-tools-write';
  const r = await run({
    login, model: 'writer', seed: { 'b.txt': 'before' },
    replies: [writeCall([
      { path: 'a.txt', content: 'created' },
      { path: 'b.txt', edits: [{ old_str: 'before', new_str: 'after' }] }
    ])]
  });
  assert.ok(r.seen[0].tools.some(tool => tool.function.name === 'local_write_files'));
  assert.equal(r.done.requests.attempted, 1);
  assert.equal(r.done.autoFinished, true);
  assert.equal(r.done.wrote, true);
  assert.match(readWs(login, 'a.txt'), /created/);
  assert.match(readWs(login, 'b.txt'), /after/);
});

test('a syntax error is returned to the model and its corrected tool call succeeds', async () => {
  const login = 'guest-tools-repair';
  const path = 'x.js';
  const r = await run({ login, model: 'writer', replies: [
    writeCall([{ path, content: 'export const x = ;' }]),
    writeCall([{ path, content: 'export const x = 1;' }])
  ] });
  assert.equal(r.done.requests.attempted, 2);
  const feedback = r.seen[1].messages.at(-1);
  assert.equal(feedback.role, 'tool');
  assert.match(feedback.content, /✗ x\.js/);
  assert.equal(r.done.autoFinished, true);
  assert.match(readWs(login, path), /export const x = 1;/);
});

test('a text answer completes without another request or a workspace change', async () => {
  const r = await run({ login: 'guest-text', model: 'writer', replies: ['Here is the plan.'] });
  assert.equal(r.done.requests.attempted, 1);
  assert.equal(r.done.wrote, false);
  assert.equal(r.done.projectChanges.total, 0);
  assert.match(r.text, /Here is the plan/);
});

test('legacy file blocks in chat text stay literal even with AGENT_STYLE=blocks', async (t) => {
  const previous = process.env.AGENT_STYLE;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_STYLE;
    else process.env.AGENT_STYLE = previous;
  });
  process.env.AGENT_STYLE = 'blocks';
  const login = 'guest-literal-block';
  const reply = '<<<FILE: note.txt>>>\nreplacement\n<<<END>>>';
  const r = await run({ login, model: 'writer', replies: [reply], seed: { 'note.txt': 'original' } });
  assert.ok(r.seen[0].tools.some(tool => tool.function.name === 'local_write_files'));
  assert.equal(r.text, reply);
  assert.equal(r.done.requests.attempted, 1);
  assert.equal(r.done.wrote, false);
  assert.match(readWs(login, 'note.txt'), /original/);
});

test('chat-only mode omits tools and rejects unexpected provider tool calls', async () => {
  const args = { login: 'guest-chat', model: 'writer', mode: 'off' };
  const chat = await run({ ...args, replies: ['Hello'] });
  assert.equal(chat.seen[0].tools, undefined);
  assert.equal(chat.done.wrote, false);
  const treeCall = { id: 'tree', index: 0, type: 'function', function: { name: 'local_tree', arguments: '{}' } };
  await assert.rejects(run({ ...args, replies: [treeCall] }), /tool that is unavailable/);
  assert.equal(state.seen.length, 1);
});

test('workspace.check: จับ syntax error ของไฟล์ ESM (.js ที่ใช้ export) แม้ package.json ไม่ตั้ง type=module', () => {
  const login = 'guest-esm-check';
  workspace.write(login, [{ path: 'a.js', content: 'export const x = ;\n' }, { path: 'ok.js', content: 'export const y = 1;\n' }, { path: 'cjs.js', content: 'const z = ;\n' }]);
  const out = workspace.check(login, [{ path: 'a.js' }, { path: 'ok.js' }, { path: 'cjs.js' }]);
  assert.match(out, /✗ a\.js/);
  assert.match(out, /✓ ok\.js/);
  assert.match(out, /✗ cjs\.js/);
});
