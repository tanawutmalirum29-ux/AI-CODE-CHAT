import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lfa-test-'));
process.env.LOCAL_WORKSPACE_DIR = base;
const { workspace } = await import('../src/agent/local-workspace.js');
const dirOf = l => path.join(path.resolve(base), crypto.createHash('sha256').update(l).digest('hex'));

const crc = b => zlib.crc32 ? zlib.crc32(b) >>> 0 : (() => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; } return ~c >>> 0; })();
function mkZip(entries) { // entries: [name, Buffer, unixMode?]
  const L = [], C = []; let off = 0;
  for (const [n, d, mode = 0o100644] of entries) {
    const name = Buffer.from(n), lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(crc(d), 14); lh.writeUInt32LE(d.length, 18); lh.writeUInt32LE(d.length, 22); lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(0x0314, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(crc(d), 16); ch.writeUInt32LE(d.length, 20); ch.writeUInt32LE(d.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE((mode << 16) >>> 0, 38); ch.writeUInt32LE(off, 42);
    L.push(lh, name, d); C.push(ch, name); off += 30 + name.length + d.length;
  }
  const cd = Buffer.concat(C), e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(entries.length, 8); e.writeUInt16LE(entries.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...L, cd, e]).toString('base64');
}

test('นำเข้า ZIP ปกติ + เก็บ/ส่งออก exec bit', () => {
  workspace.importZip('a', mkZip([['app/run.sh', Buffer.from('#!/bin/sh\necho hi\n'), 0o100755], ['app/readme.md', Buffer.from('hi')]]));
  assert.ok(fs.statSync(path.join(dirOf('a'), 'app/run.sh')).mode & 0o111);
  assert.ok(!(fs.statSync(path.join(dirOf('a'), 'app/readme.md')).mode & 0o111));
  workspace.write('a', [{ path: 'app/run.sh', edits: [{ old_str: 'hi', new_str: 'yo' }] }]); // แก้ไฟล์แล้ว exec bit ต้องไม่หาย
  assert.ok(fs.statSync(path.join(dirOf('a'), 'app/run.sh')).mode & 0o111);
  workspace.importZip('b', Buffer.from(workspace.zip('a')).toString('base64'));
  assert.ok(fs.statSync(path.join(dirOf('b'), 'app/run.sh')).mode & 0o111);
  assert.equal(fs.readFileSync(path.join(dirOf('b'), 'app/run.sh'), 'utf8'), '#!/bin/sh\necho yo\n');
});
test('ZIP อันตรายถูกปฏิเสธ', () => {
  for (const n of ['../evil.txt', '/abs.txt', 'a/../../b.txt'])
    assert.throws(() => workspace.importZip('c', mkZip([[n, Buffer.from('x')]])), /พาธ|ไม่/, n);
  assert.throws(() => workspace.importZip('c', mkZip([['l', Buffer.from('/etc/passwd'), 0o120777]])), /symbolic/);
  assert.throws(() => workspace.importZip('c', Buffer.from('not a zip').toString('base64')));
});
test('write/read: path traversal และ symlink escape', () => {
  workspace.write('d', [{ path: 'x.txt', content: 'x' }]);
  assert.throws(() => workspace.write('d', [{ path: '../y.txt', content: 'y' }]));
  assert.throws(() => workspace.write('d', [{ path: '.git/config', content: 'y' }]));
  const root = dirOf('d'), outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOPSECRET');
  fs.symlinkSync(outside, path.join(root, 'link'));
  assert.throws(() => workspace.read('d', 'link/secret.txt'), /symlink|นอก/);
  assert.throws(() => workspace.write('d', [{ path: 'link/new.txt', content: 'z' }]), /symlink|นอก/);
  assert.ok(!fs.existsSync(path.join(outside, 'new.txt')));
});
test('ไฟล์ความลับ: อ่าน/ค้นไม่ได้ แม้ผ่าน symlink', () => {
  workspace.write('e', [{ path: '.env', content: 'KEY=abc' }, { path: 'config/service-account.json', content: '{}' }, { path: 'ok.txt', content: 'KEY' }]);
  assert.throws(() => workspace.read('e', '.env'), /secret/);
  assert.throws(() => workspace.read('e', 'config/service-account.json'), /secret/);
  fs.symlinkSync('.env', path.join(dirOf('e'), 'innocent.txt'));
  assert.throws(() => workspace.read('e', 'innocent.txt'), /secret/);
  assert.ok(!workspace.tree('e').includes('.env'));
  assert.ok(!workspace.search('e', 'abc').includes('.env'));
});
test('tree คืนรายการไฟล์ทั้งหมดโดยไม่ตัดที่ 1500', () => {
  workspace.write('f', Array.from({ length: 1600 }, (_, i) => ({ path: `d/f${i}.txt`, content: 'x' })));
  const out = workspace.tree('f');
  assert.match(out, /d\/f0\.txt/);
  assert.match(out, /d\/f1599\.txt/);
  assert.doesNotMatch(out, /อีก 100 ไฟล์/);
});
test('error ไม่เผยพาธจริงของเซิร์ฟเวอร์ (scrub)', () => {
  let msg = ''; try { workspace.read('d', 'nope.txt'); } catch (e) { msg = e.message; }
  assert.ok(msg.includes(path.resolve(base)));
  assert.ok(!workspace.scrub(msg).includes(path.resolve(base)));
});
test('local_run: ทำงานปกติ / บล็อก /proc / timeout / env สะอาด', async () => {
  process.env.SECRET_FOR_TEST = 'leak';
  assert.match(await workspace.run('g', 'echo hello; echo "[$SECRET_FOR_TEST]"; echo $PORT'), /hello[\s\S]*\[\]\s*3999/);
  await assert.rejects(() => workspace.run('g', 'cat /proc/$PPID/environ'), /proc/);
  await assert.rejects(() => workspace.run('g', 'cat /proc/1/environ'), /proc/);
  await assert.rejects(() => workspace.run('g', 'ls ' + path.resolve(base)), /workspace/);
  assert.match(await workspace.run('g', 'sleep 5', 1), /หมดเวลา/);
});

test('local_run: ไม่มี timeout และไม่ตัด stdout ที่ 20 MB โดยปริยาย', async () => {
  const out = await workspace.run('g-unlimited-output', `node -e "process.stdout.write('x'.repeat(${21 * 1024 * 1024}))"`);
  assert.ok(out.length >= 21 * 1024 * 1024, `ผลลัพธ์จริง ${out.length} chars`);
  assert.ok(out.includes('x'.repeat(1024)), 'มีเนื้อหาผลลัพธ์ช่วงท้าย');
  assert.doesNotMatch(out, /ผลลัพธ์คำสั่งถูกตัด/);
});
test('local_run: โหมดแยก PID namespace มองไม่เห็นโปรเซสของแอปเมื่อ host อนุญาต', async t => {
  process.env.LOCAL_RUN_ISOLATE = '1';
  try {
    const out = await workspace.run('h', 'ls /proc | grep -c "^[0-9]"');
    if (/unshare: cannot open \/proc\/self\/uid_map: Read-only file system/.test(out)) return t.skip('Host blocks user namespace mapping');
    const n = Number(out.split('\n')[1]); assert.ok(n >= 1 && n < 10, out);
  } catch (error) {
    if (/Operation not permitted|unshare:.*failed/i.test(error.message)) return t.skip('โฮสต์นี้ปิด user/PID namespace; ต้องทดสอบบน host ที่อนุญาต');
    throw error;
  } finally {
    delete process.env.LOCAL_RUN_ISOLATE;
  }
});
test('local_run: ถูกจำกัด 1 คำสั่ง/บัญชี และนำเข้า ZIP ระหว่างรันไม่ได้', async () => {
  const p = workspace.run('i', 'sleep 2; echo done');
  await new Promise(r => setTimeout(r, 200));
  await assert.rejects(() => workspace.run('i', 'echo x'), /กำลังรัน/);
  assert.throws(() => workspace.importZip('i', mkZip([['a.txt', Buffer.from('x')]])), /กำลังรัน/);
  assert.match(await p, /done/);
});

test('preload แนบไฟล์ข้อความที่อ่านได้ทั้งหมด โดยไม่ตัดตามงบตัวอักษรหรือขนาดไฟล์เดี่ยว', () => {
  workspace.importZip('pre', mkZip([['a.js', Buffer.from('console.log(1)\n')], ['.env', Buffer.from('SECRET=x')], ['package-lock.json', Buffer.from('{}')], ['img.bin', Buffer.from([0, 1, 2, 3])], ['big.txt', Buffer.from('x'.repeat(5000))]]));
  const out = workspace.preload('pre', 1);
  assert.match(out, /=== a\.js/);
  assert.ok(!out.includes('SECRET'));
  assert.ok(!/=== package-lock/.test(out) && !/=== img\.bin/.test(out));
  assert.match(out, /=== big\.txt/);
  assert.equal(workspace.preload('pre', 0), out);
});
test('v1.17: readMany อ่านหลายไฟล์ในครั้งเดียว และ error รายไฟล์ไม่ล้มทั้งชุด', () => {
  const out = workspace.readMany('pre', [{ path: 'a.js' }, { path: '.env' }, { path: 'nope.js' }]);
  assert.match(out, /=== a\.js ===\nconsole\.log\(1\)/);
  assert.match(out, /=== \.env ===\nERROR/);
  assert.match(out, /=== nope\.js ===\nERROR/);
  assert.throws(() => workspace.readMany('pre', []), /files/);
});
test('readMany คืนผลไฟล์ที่ร้องขอครบทั้งหมดในหนึ่งผลลัพธ์โดยไม่มีเพดาน 40 ไฟล์', () => {
  const files = Array.from({ length: 45 }, (_, i) => ({ path: `batch/f${String(i).padStart(2, '0')}.js` }));
  workspace.write('batch-read', files.map((f, i) => ({ path: f.path, content: `export const item${i} = ${i};\n` })));
  const out = workspace.readMany('batch-read', files);
  assert.match(out, /=== batch\/f00\.js ===/);
  assert.match(out, /=== batch\/f39\.js ===/);
  assert.match(out, /=== batch\/f40\.js ===/);
  assert.match(out, /=== batch\/f44\.js ===/);
  assert.doesNotMatch(out, /ยังไม่ได้อ่าน 5 ไฟล์/);
});
test('v1.26: workspace summary includes the file inventory but never secret paths', () => {
  workspace.write('inventory', [
    { path: 'src/game.js', content: 'export const game = true;' },
    { path: 'test/game.test.js', content: 'test("game", () => {});' },
    { path: '.env', content: 'TOKEN=never-show' }
  ]);
  const out = workspace.summary('inventory');
  assert.match(out, /รายการพาธไฟล์ทั้งหมด/);
  assert.match(out, /src\/game\.js/);
  assert.match(out, /test\/game\.test\.js/);
  assert.ok(!out.includes('.env') && !out.includes('never-show'));
});
test('v1.17: check ตรวจ syntax .js/.json หลังเขียน โดยไม่เรียกโมเดล', () => {
  const files = [{ path: 'ok.js', content: 'const a = 1;\n' }, { path: 'bad.js', content: 'function (' }, { path: 'bad.json', content: '{oops' }, { path: 'good.json', content: '{"a":1}' }];
  workspace.write('pre', files);
  const r = workspace.check('pre', files);
  assert.match(r, /พบข้อผิดพลาด 2 ไฟล์/);
  assert.match(r, /✓ ok\.js/); assert.match(r, /✗ bad\.js/); assert.match(r, /✗ bad\.json/); assert.match(r, /✓ good\.json/);
  assert.ok(!r.includes(path.resolve(base)), 'ต้องไม่เผยพาธจริง');
  assert.equal(workspace.check('pre', [{ path: 'x.txt', content: 'hi' }]), '');
});

test('v1.20: manifest แสดง SHA-256 และไม่เปิดเผยชื่อไฟล์ secret', () => {
  workspace.write('vault-manifest', [
    { path: 'src/app.js', content: 'console.log("vault")\n' },
    { path: '.env', content: 'API_KEY=do-not-show' },
    { path: '.agent/PROGRESS.md', content: 'internal notes' }
  ]);
  const files = workspace.manifest('vault-manifest');
  assert.equal(files.length, 1);
  assert.equal(files[0].path, 'src/app.js');
  assert.equal(files[0].sha256, crypto.createHash('sha256').update('console.log("vault")\n').digest('hex'));
  assert.equal(files[0].executable, false);
});

test('v1.20: อ่านไฟล์จาก Snapshot แบบ read-only และบล็อก secret/path traversal', () => {
  workspace.write('vault-read', [
    { path: 'src/main.js', content: 'export const value = 42;\n' },
    { path: '.env', content: 'TOKEN=secret-value' }
  ]);
  const archive = workspace.zip('vault-read');
  assert.match(workspace.readArchiveFile(archive, 'src/main.js'), /value = 42/);
  assert.throws(() => workspace.readArchiveFile(archive, '.env'), /secret/i);
  assert.throws(() => workspace.readArchiveFile(archive, '../etc/passwd'), /พาธ|path/i);
  // การอ่าน Snapshot ต้องไม่เปลี่ยนไฟล์ใน Workspace ปัจจุบัน
  assert.equal(workspace.read('vault-read', 'src/main.js'), 'export const value = 42;\n');
});

test('ZIP import ใช้เพดานกลางของ Workspace และรับไฟล์ที่ใหญ่กว่าเพดานเก่า 18 MB', () => {
  const payload = crypto.randomBytes(18 * 1024 * 1024);
  const zip = Buffer.from(mkZip([['large.bin', payload]]), 'base64');
  assert.ok(zip.length > 18 * 1024 * 1024, 'ZIP fixture ต้องใหญ่กว่าเพดาน 18 MB เดิม');
  assert.ok(workspace.maxZipBytes >= zip.length, 'API และ Workspace ต้องอ่านเพดานจากแหล่งเดียวกัน');
  const result = workspace.importZipBuffer('vault-large-default', zip, workspace.maxZipBytes);
  assert.equal(result.files, 1);
  assert.equal(fs.statSync(path.join(dirOf('vault-large-default'), 'large.bin')).size, payload.length);
});

test('v1.20: บันทึกและ Restore Snapshot ของโปรเจกต์ว่างได้ แต่ไม่รับ ZIP ว่างจากภายนอก', () => {
  const emptyZip = workspace.zip('vault-empty-source');
  assert.equal(emptyZip.length, 22);
  assert.throws(() => workspace.importZip('vault-empty-external', emptyZip.toString('base64')), /ไม่พบไฟล์/);
  const restored = workspace.importZip('vault-empty-internal', emptyZip.toString('base64'), 20 * 1024 * 1024, true);
  assert.deepEqual(restored, { files: 0, bytes: 0 });
  assert.deepEqual(workspace.status('vault-empty-internal'), []);
  assert.equal(workspace.zip('vault-empty-internal').length, 22);
});

test('v1.20: progress log redacts common secrets in read, search and summary', () => {
  const login = 'progress-secret-redaction';
  workspace.write(login, [{ path: '.agent/PROGRESS.md', content: 'Status: working\napi_key=sk-12345678901234567890\nBearer ghp_123456789012345678901234567890' }]);
  for (const text of [workspace.read(login, '.agent/PROGRESS.md'), workspace.search(login, 'api_key'), workspace.summary(login)]) {
    assert.doesNotMatch(text, /sk-12345678901234567890/);
    assert.doesNotMatch(text, /ghp_123456789012345678901234567890/);
  }
  assert.match(workspace.read(login, '.agent/PROGRESS.md'), /REDACTED_SECRET/);
});

test('hidden .agent progress notes stay available to the agent but outside the project manifest', () => {
  workspace.write('workspace-meta', [
    { path: 'src/app.js', content: 'console.log(1)' },
    { path: '.agent/PROGRESS.md', content: 'working' }
  ]);
  assert.deepEqual(workspace.manifest('workspace-meta').map(x => x.path), ['src/app.js']);
  assert.equal(workspace.read('workspace-meta', '.agent/PROGRESS.md'), 'working');
});


test('workspace syntax check can inspect all changed deploy files up to configured limit', () => {
  const login = 'deploy-syntax-limit';
  const files = Array.from({ length: 31 }, (_, i) => ({ path: `json/${String(i).padStart(2, '0')}.json`, content: '{"ok":true}' }));
  files[30] = { path: 'json/30.json', content: '{bad json' };
  workspace.write(login, files);
  const result = workspace.check(login, files, 100);
  assert.match(result, /✗ json\/30\.json/);
});

test('deployment static QA checks inline JavaScript in changed HTML without executing it', () => {
  const login = 'deploy-html-qa';
  const ok = [{ path: 'index.html', content: '<!doctype html><script>const value = 1;</script><script type="module">export const ready = true;</script>' }];
  workspace.write(login, ok);
  assert.match(workspace.check(login, ok, 100), /✓ index\.html \(inline scripts 2\)/);
  const bad = [{ path: 'broken.html', content: '<script>function (</script>' }];
  workspace.write(login, bad);
  assert.match(workspace.check(login, bad, 100), /✗ broken\.html: inline script 1/);
});

test('preload แนบทุกไฟล์แม้เกิน budget เดิม; hint ไม่ได้เป็นเงื่อนไขว่าไฟล์ใดจะถูกแนบ', () => {
  const filler = 'x'.repeat(900);
  workspace.importZip('hint', mkZip([
    ['a-small.js', Buffer.from('// ' + filler)],
    ['b-small.js', Buffer.from('// ' + filler)],
    ['zzz-checkout.js', Buffer.from('export const checkoutTotal = 1;\n// ' + filler)]
  ]));
  const plain = workspace.preload('hint', 100);
  assert.match(plain, /=== a-small\.js/);
  assert.match(plain, /=== b-small\.js/);
  assert.match(plain, /=== zzz-checkout\.js/);
  const hinted = workspace.preload('hint', 1, 'แก้ checkoutTotal ใน checkout.js');
  assert.match(hinted, /=== zzz-checkout\.js/);
  assert.match(hinted, /checkoutTotal = 1/);
});

test('preloadBundle reports verbatim file coverage and treats progress/binary assets as intentional omissions', () => {
  const login = 'preload-coverage-complete';
  workspace.write(login, [
    { path: 'src/main.js', content: 'export const answer = 42;\n' },
    { path: 'README.md', content: '# Sample\n' },
    { path: '.agent/PROGRESS.md', content: 'Continue task 3\n' },
    { path: 'assets/photo.png', base64: true, content: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') },
    { path: '.env', content: 'SECRET=never-expose' }
  ]);
  const bundle = workspace.preloadBundle(login, 'fix answer');
  assert.match(bundle.text, /answer = 42/);
  assert.deepEqual(bundle.includedPaths, ['README.md', 'src/main.js']);
  assert.equal(bundle.preloadComplete, true);
  assert.ok(bundle.omitted.some(file => file.path === '.agent/PROGRESS.md' && !file.requiresRead));
  assert.ok(bundle.omitted.some(file => file.path === 'assets/photo.png' && !file.requiresRead));
  assert.doesNotMatch(bundle.text, /SECRET=never-expose/);
});

test('preloadBundle marks omitted source-like assets as requiring read tools', () => {
  const login = 'preload-coverage-incomplete';
  workspace.write(login, [
    { path: 'src/main.js', content: 'export const ready = true;\n' },
    { path: 'assets/icon.svg', content: '<svg><path d="M0 0"/></svg>\n' }
  ]);
  const bundle = workspace.preloadBundle(login, 'edit the icon');
  assert.equal(bundle.preloadComplete, false);
  assert.ok(bundle.omitted.some(file => file.path === 'assets/icon.svg' && file.requiresRead));
});

test('preloadBundle exposes lockfile reads when the task explicitly changes dependencies', () => {
  const login = 'preload-dependency-lockfile';
  workspace.write(login, [
    { path: 'package.json', content: '{"dependencies":{"left-pad":"1.0.0"}}\n' },
    { path: 'package-lock.json', content: '{"lockfileVersion":3,"packages":{}}\n' },
    { path: 'src/main.js', content: 'export const ready = true;\n' }
  ]);
  const bundle = workspace.preloadBundle(login, 'อัปเดต dependencies และปรับ package-lock.json');
  assert.equal(bundle.preloadComplete, false);
  assert.ok(bundle.omitted.some(file => file.path === 'package-lock.json' && file.requiresRead));
});

test('v1.28.1: การเขียนเป็นชุดแบบ atomic — ล้มกลางชุดแล้วไฟล์ก่อนหน้าไม่เปลี่ยน', () => {
  const login = 'atomic-write';
  workspace.write(login, [{ path: 'a.txt', content: 'A1' }, { path: 'b.txt', content: 'B1' }]);
  // ล้มตั้งแต่เฟสตรวจสอบ: edits ของไฟล์ที่ไม่มีอยู่
  assert.throws(() => workspace.write(login, [
    { path: 'a.txt', content: 'A2' }, { path: 'b.txt', delete: true }, { path: 'c.txt', edits: [{ old_str: 'x', new_str: 'y' }] }
  ]), /c\.txt/);
  assert.equal(workspace.read(login, 'a.txt'), 'A1');
  assert.equal(workspace.read(login, 'b.txt'), 'B1');
  assert.deepEqual(fs.readdirSync(dirOf(login)).sort(), ['a.txt', 'b.txt']);
  // ล้มในเฟส commit: d เป็นไฟล์ จึงสร้าง d/x.txt ไม่ได้ ต้องย้อน a.txt กลับ
  workspace.write(login, [{ path: 'd', content: 'file' }]);
  assert.throws(() => workspace.write(login, [{ path: 'a.txt', content: 'A3' }, { path: 'd/x.txt', content: 'z' }]), /ย้อน/);
  assert.equal(workspace.read(login, 'a.txt'), 'A1');
  assert.deepEqual(fs.readdirSync(dirOf(login)).sort(), ['a.txt', 'b.txt', 'd']);
  // edits หลายรายการของ path เดียวกันในชุดเดียวต่อเนื่องกันเหมือนเดิม
  workspace.write(login, [{ path: 'a.txt', edits: [{ old_str: 'A1', new_str: 'A9' }] }, { path: 'a.txt', edits: [{ old_str: 'A9', new_str: 'A10' }] }]);
  assert.equal(workspace.read(login, 'a.txt'), 'A10');
});

test('v1.28.1: blockSensitive ปฏิเสธการสร้าง/แก้/ลบไฟล์ลับทั้งชุดและไม่แตะไฟล์อื่น', () => {
  const login = 'sensitive-write';
  workspace.write(login, [{ path: '.env', content: 'KEEP=1' }, { path: 'src/a.js', content: '1' }]);
  for (const bad of [{ path: '.env', content: 'X' }, { path: '.env', delete: true }, { path: 'config/id_rsa', content: 'k' }, { path: 'x.pem', content: 'k' }]) {
    assert.throws(() => workspace.write(login, [{ path: 'src/a.js', content: '2' }, bad], { blockSensitive: true }), /secret/);
  }
  assert.equal(workspace.read(login, 'src/a.js'), '1');
  assert.equal(fs.readFileSync(path.join(dirOf(login), '.env'), 'utf8'), 'KEEP=1');
  workspace.write(login, [{ path: '.env.example', content: 'A=' }], { blockSensitive: true });
  fs.symlinkSync('.env', path.join(dirOf(login), 'link.txt'));
  assert.throws(() => workspace.write(login, [{ path: 'link.txt', edits: [{ old_str: 'KEEP', new_str: 'X' }] }], { blockSensitive: true }), /secret/);
  assert.equal(fs.readFileSync(path.join(dirOf(login), '.env'), 'utf8'), 'KEEP=1');
});

test('Agent workspace writes can return exact visible unified diffs without changing normal write API', () => {
  workspace.importZip('activity-diff', mkZip([
    ['src/app.js', Buffer.from('const before = true;\nconst keep = 1;\n')],
    ['assets/pixel.bin', Buffer.from([0, 1, 2])]
  ]));
  const result = workspace.write('activity-diff', [
    { path: 'src/app.js', content: 'const after = true;\nconst keep = 1;\nconst added = 2;\n' },
    { path: 'src/new.js', content: 'export const fresh = true;\n' },
    { path: 'assets/pixel.bin', delete: true }
  ], { blockSensitive: true, captureDiff: true });
  assert.match(result.message, /บันทึกการเปลี่ยนแปลง/);
  assert.equal(result.changes.length, 3);
  const modified = result.changes.find(x => x.path === 'src/app.js');
  assert.equal(modified.kind, 'modified');
  assert.equal(modified.additions, 2);
  assert.equal(modified.deletions, 1);
  assert.match(modified.patch, /^-const before = true;$/m);
  assert.match(modified.patch, /^\+const after = true;$/m);
  assert.equal(result.changes.find(x => x.path === 'src/new.js').kind, 'added');
  const deleted = result.changes.find(x => x.path === 'assets/pixel.bin');
  assert.equal(deleted.kind, 'deleted');
  assert.equal(deleted.binary, true);
  const ordinary = workspace.write('activity-diff', [{ path: 'src/normal.js', content: 'ok' }]);
  assert.equal(typeof ordinary, 'string', 'legacy callers still receive a string');
});

test('Agent activity diff still refuses sensitive files', () => {
  assert.throws(() => workspace.write('activity-diff', [{ path: '.env', content: 'TOKEN=hidden' }], { blockSensitive: true, captureDiff: true }), /secret/);
});
