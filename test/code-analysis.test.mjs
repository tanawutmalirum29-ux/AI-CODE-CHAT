import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-test-'));
process.env.LOCAL_WORKSPACE_DIR = base;
const { workspace } = await import('../src/agent/local-workspace.js');
const { analysisAvailable, reviewWrittenFile, deferralComments } = await import('../src/agent/code-analysis.mjs');

const page = (script, body = '') => `<!doctype html><html><body>${body}<script>\n${script}\n</script></body></html>`;
const write = (login, files) => { workspace.write(login, files); return workspace.check(login, files); };

test('acorn is installed (the checks below are meaningless without it)', () => {
  assert.equal(analysisAvailable(), true, 'run `npm install` so the acorn dependency is present');
});

test('v1.38 regression: deleting KC/chain while code still uses them is a hard error (the broken v2 game)', () => {
  const login = 'ca-kc';
  const v1 = page(`
const KC = [0, 1, 2, 3];
function chain(points) { return points.map(p => p * 2); }
function frame() { const t = chain(KC); document.title = String(t.length); requestAnimationFrame(frame); }
frame();`);
  const first = write(login, [{ path: 'game.html', content: v1 }]);
  assert.doesNotMatch(first, /✗/);

  // The model rewrites the file, silently dropping both declarations but keeping the call sites.
  const v2 = page(`
function frame() { const t = chain(KC); document.title = String(t.length); requestAnimationFrame(frame); }
frame();`);
  const second = write(login, [{ path: 'game.html', content: v2 }]);
  assert.match(second, /พบข้อผิดพลาด/);
  assert.match(second, /✗ game\.html: .*ReferenceError/);
  assert.match(second, /`KC`/);
  assert.match(second, /`chain`/);
  assert.match(second, /เวอร์ชันก่อนหน้ามี แต่ถูกลบ/);
});

test('v1.38: onclick handlers that point to a function nobody defines are reported (dead buttons)', () => {
  const out = write('ca-onclick', [{ path: 'a.html', content: page('function start() {}', '<button onclick="startGame()">go</button>') }]);
  assert.match(out, /✗ a\.html: .*`startGame`/);
  const ok = write('ca-onclick-ok', [{ path: 'a.html', content: page('function startGame() {}', '<button onclick="startGame()">go</button>') }]);
  assert.doesNotMatch(ok, /✗/);
  assert.doesNotMatch(ok, /ไม่มีที่ไหนเรียกใช้/, 'a function used only by an inline handler is not dead code');
});

test('v1.38: a new function that is never called is flagged (e.g. cloth physics written but never wired in)', () => {
  const out = write('ca-unused', [{ path: 'g.html', content: page(`
function updateVerletCloth() { return 1; }
function loop() { requestAnimationFrame(loop); }
loop();`) }]);
  assert.match(out, /⚠ g\.html: ฟังก์ชันที่เขียนเพิ่มแต่ไม่มีที่ไหนเรียกใช้.*updateVerletCloth/);
  assert.doesNotMatch(out, /✗/);
  assert.match(out, /ผ่านทั้งหมด · มีคำเตือน 1 รายการ/);
});

test('v1.38: deferral comments in newly written lines are surfaced, old ones are not repeated', () => {
  const login = 'ca-defer';
  const src = page(`
// TODO: ทำท่าชักดาบจริงทีหลัง เพราะเวลาไม่พอ
function draw() { return 1; }
draw();`);
  const out = write(login, [{ path: 'd.html', content: src }]);
  assert.match(out, /⚠ d\.html: มีคอมเมนต์ที่เลื่อนงานไว้ทีหลัง 1 จุด/);
  const again = write(login, [{ path: 'd.html', content: src + '\n<!-- end -->' }]);
  assert.doesNotMatch(again, /เลื่อนงาน/, 'unchanged comment lines are not re-reported');
  assert.deepEqual(deferralComments('x.js', '// all done\nconst a = 1;', ''), []);
  assert.equal(deferralComments('x.js', 'const a = 1; // simplified for now', '').length, 1);
});

test('v1.38: big shrink and whole-file overwrite of a large existing file produce warnings', () => {
  const login = 'ca-shrink';
  const big = Array.from({ length: 400 }, (_, i) => `function f${i}() { return ${i}; }`).join('\n') + '\n' + Array.from({ length: 400 }, (_, i) => `f${i}();`).join('\n');
  write(login, [{ path: 'big.js', content: big }]);
  const small = 'function f0() { return 0; }\nf0();\n';
  const out = write(login, [{ path: 'big.js', content: small }]);
  assert.match(out, /⚠ big\.js: ไฟล์หดจาก/);
  assert.match(out, /⚠ big\.js: เขียนทับทั้งไฟล์เดิม/);
  assert.match(out, /ชื่อระดับบนสุดที่หายไป/);
  const viaEdits = write(login, [{ path: 'big.js', edits: [{ old_str: 'f0();', new_str: 'f0(); f0();' }] }]);
  assert.doesNotMatch(viaEdits, /เขียนทับทั้งไฟล์เดิม/);
});

test('v1.38: pages with external scripts only get a soft warning for unknown names, unless the name used to exist', () => {
  const login = 'ca-ext';
  const html = n => `<!doctype html><script src="https://cdn.example/three.js"></script><script>\nconst helper = 1;\n${n}\n</script>`;
  const soft = write(login, [{ path: 'e.html', content: html('const scene = new THREE.Scene(); console.log(helper, scene);') }]);
  assert.doesNotMatch(soft, /✗/);
  assert.match(soft, /⚠ e\.html: ชื่อที่ไม่พบในไฟล์.*THREE/);
  write(login, [{ path: 'e2.html', content: html('const KC = [1]; console.log(KC, helper);') }]);
  const hard = write(login, [{ path: 'e2.html', content: html('console.log(KC, helper);') }]);
  assert.match(hard, /✗ e2\.html: .*`KC`/);
});

test('v1.38: no false alarms on realistic browser/game code', () => {
  const body = '<canvas id="game"></canvas><div id="hud"></div><button id="startBtn">Start</button>';
  const code = `
'use strict';
const ctx = game.getContext('2d');           // element id used as a global
const { PI, sin, cos } = Math;
const [first = 1, ...rest] = [1, 2, 3];
let state = { hp: 10, pos: { x: 0, y: 0 } };
class Entity {
  static count = 0;
  #secret = 1;
  constructor({ x = 0, y = 0 } = {}) { this.x = x; this.y = y; Entity.count++; }
  get len() { return Math.hypot(this.x, this.y) + this.#secret; }
  set len(v) { this.x = v; }
  static make(...a) { return new Entity(...a); }
  async load() { try { await fetch('/x'); } catch { return null; } finally { first; } }
}
const fact = function inner(n) { return n <= 1 ? 1 : n * inner(n - 1); };
outer: for (let i = 0; i < 3; i++) { for (const j of rest) { if (j > i) continue outer; if (i > 5) break outer; } }
switch (state.hp) { case 1: { let t = 1; state.hp = t; break; } default: const z = 2; state.hp = z; }
const tpl = (a, b) => \`\${a}-\${b}-\${typeof maybeUndeclared}\`;
window.exposed = () => tpl(first, sin(PI) + cos(0));
globalThis.leaked = 1;
implicitGlobal = 5;                           // sloppy-mode assignment, not a ReferenceError
function loop(t) { state.pos.x = (t || 0) / 1000; hud.textContent = String(Entity.make().len + fact(3) + implicitGlobal); requestAnimationFrame(loop); }
startBtn.addEventListener('click', () => requestAnimationFrame(loop));
for (var k in state) { if (Object.hasOwn(state, k)) void k; }
document.addEventListener('keydown', e => { const { key } = e; if (key === 'a') exposed(); });
new ResizeObserver(() => {}).observe(document.body);
label: { break label; }
`;
  const out = write('ca-clean', [{ path: 'clean.html', content: page(code, body) }]);
  assert.doesNotMatch(out, /✗/, out);
  assert.doesNotMatch(out, /ไม่มีที่ไหนเรียกใช้/, out);
});

test('v1.38: block-scoped variables used outside their block are caught; hoisted var is not', () => {
  const bad = write('ca-block', [{ path: 'b.js', content: 'if (true) { let hidden = 1; }\nconsole.log(hidden);\n' }]);
  assert.match(bad, /✗ b\.js: .*`hidden`/);
  const ok = write('ca-block2', [{ path: 'b.js', content: 'if (true) { var visible = 1; }\nconsole.log(visible);\n' }]);
  assert.doesNotMatch(ok, /✗/);
});

test('v1.38: ES modules and CommonJS files are analysed without false alarms', () => {
  const esm = write('ca-esm', [{ path: 'lib.mjs', content: "import fs from 'node:fs';\nexport const read = p => fs.readFileSync(p, 'utf8');\nexport default function main() { return read('x'); }\n" }]);
  assert.doesNotMatch(esm, /✗|⚠/);
  const cjs = write('ca-cjs', [{ path: 'lib.cjs', content: "const fs = require('fs');\nmodule.exports = { read: p => fs.readFileSync(p, 'utf8') };\n" }]);
  assert.doesNotMatch(cjs, /✗|⚠/);
});

test('v1.38: the pass header says plainly that nothing was executed', () => {
  const out = write('ca-header', [{ path: 'ok.js', content: 'const a = 1;\nconsole.log(a);\n' }]);
  assert.match(out, /^\[ตรวจ syntax อัตโนมัติ — ผ่านทั้งหมด · วิเคราะห์โค้ดเท่านั้น ยังไม่ได้รันโปรแกรมจริง\]/);
  const header = out.split('\n')[0];
  assert.equal(header.indexOf(']'), header.length - 1, 'UI parses the header up to the first closing bracket, so it must be the last character');
});

test('v1.38: eval/with disables the undefined-name check instead of guessing', () => {
  const r = reviewWrittenFile('d.js', 'eval("var q = 1");\nconsole.log(q);\n', undefined, 'content');
  assert.equal(r.filter(x => x.level === '✗').length, 0);
});
