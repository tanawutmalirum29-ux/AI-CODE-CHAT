import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'aicc-run-test-'));
process.env.LOCAL_WORKSPACE_DIR = base;
const { workspace } = await import('../src/agent/local-workspace.js');
test.after(() => fs.rmSync(base, { recursive: true, force: true }));

test('runDetailed streams stdout and stderr before completion and reports file changes', async () => {
  const login = 'stream-and-changes';
  workspace.write(login, [{ path: 'command.mjs', content: `
    import fs from 'node:fs';
    process.stdout.write('starting\\n');
    process.stderr.write('diagnostic\\n');
    setTimeout(() => {
      fs.writeFileSync('result.txt', 'ready');
      process.stdout.write('finished\\n');
    }, 100);
  ` }]);
  const events = [];
  let finished = false;
  const result = await workspace.runDetailed(login, 'node command.mjs', 5, undefined, {
    onOutput(event) { assert.equal(finished, false); events.push(event); }
  });
  finished = true;
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.cancelled, false);
  assert.ok(result.durationMs >= 90);
  assert.deepEqual(result.changes, [{ path: 'result.txt', kind: 'added' }]);
  assert.deepEqual(result.changedPaths, ['result.txt']);
  assert.ok(events.some(event => event.stream === 'stdout' && event.text.includes('starting')));
  assert.ok(events.some(event => event.stream === 'stderr' && event.text.includes('diagnostic')));
  assert.match(result.content, /exit code 0/);
  assert.match(result.content, /finished/);
});

test('nonzero exit is a failed result while legacy run remains a string', async () => {
  const result = await workspace.runDetailed('failed-command', 'exit 7');
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 7);
  assert.equal(result.error, null);
  assert.match(result.content, /exit code 7/);
  const legacy = await workspace.run('legacy-command', 'echo compatible');
  assert.equal(typeof legacy, 'string');
  assert.match(legacy, /exit code 0[\s\S]*compatible/);
});

test('command change detection catches equal-size edits with restored timestamps and deletions', async () => {
  const login = 'hashed-changes';
  workspace.write(login, [
    { path: 'same.txt', content: 'before' },
    { path: 'deleted.txt', content: 'old' },
    { path: 'command.mjs', content: `
      import fs from 'node:fs';
      const original = fs.statSync('same.txt');
      fs.writeFileSync('same.txt', 'after!');
      fs.utimesSync('same.txt', original.atime, original.mtime);
      fs.unlinkSync('deleted.txt');
      fs.writeFileSync('.env', 'SECRET=hidden');
    ` }
  ]);
  const result = await workspace.runDetailed(login, 'node command.mjs');
  assert.equal(result.ok, true);
  assert.deepEqual(result.changes.sort((a, b) => a.path.localeCompare(b.path)), [
    { path: 'deleted.txt', kind: 'deleted' }, { path: 'same.txt', kind: 'modified' }
  ]);
  assert.doesNotMatch(result.content, /\.env|SECRET=hidden/);
});

test('live and final output redact split credentials and multiline private keys and preserve UTF-8', async () => {
  const login = 'stream-redaction', token = 'github_pat_abcdefghijklmnopqrstuvwxyz0123456789', supplied = 'custom-credential-12345';
  workspace.write(login, [{ path: 'command.mjs', content: `
    const token = ${JSON.stringify(token)};
    process.stdout.write('safe line\\nAuthorization: Bear');
    setTimeout(() => {
      process.stdout.write('er ' + token.slice(0, 14));
      setTimeout(() => {
        process.stdout.write(token.slice(14) + '\\n-----BE');
        setTimeout(() => {
          process.stdout.write('GIN PRIVATE KEY-----\\nprivate-body-part-one\\n');
          setTimeout(() => {
            process.stdout.write('private-body-part-two\\n-----END PRIVATE KEY-----\\n');
            const unicode = Buffer.from('เสร็จแล้ว ✓\\n');
            process.stdout.write(unicode.subarray(0, 2));
            setTimeout(() => {
              process.stdout.write(unicode.subarray(2));
              process.stdout.write('{"password":"unprefixed-secret-value"}\\n');
              process.stderr.write(${JSON.stringify(supplied.slice(0, 9))});
              setTimeout(() => process.stderr.write(${JSON.stringify(supplied.slice(9))}), 15);
            }, 15);
          }, 15);
        }, 15);
      }, 15);
    }, 15);
  ` }]);
  const events = [];
  const result = await workspace.runDetailed(login, 'node command.mjs', 5, undefined, { secretValues: [supplied], onOutput: event => events.push(event) });
  assert.equal(result.ok, true);
  for (const output of [events.map(event => event.text).join(''), result.content]) {
    assert.ok(!output.includes(token));
    assert.ok(!output.includes('github_pat_'));
    assert.ok(!output.includes(supplied));
    assert.ok(!output.includes('unprefixed-secret-value'));
    assert.doesNotMatch(output, /private-body-part/);
    assert.match(output, /REDACTED_PRIVATE_KEY/);
    assert.match(output, /REDACTED_SECRET/);
    assert.match(output, /เสร็จแล้ว ✓/);
    assert.doesNotMatch(output, /\uFFFD/);
  }
});

test('timeout and active cancellation report distinct unsuccessful outcomes', async () => {
  const timeout = await workspace.runDetailed('timed-out-command', 'sleep 5', 0.05);
  assert.equal(timeout.ok, false);
  assert.equal(timeout.timedOut, true);
  assert.equal(timeout.cancelled, false);
  assert.equal(timeout.exitCode, null);
  const controller = new AbortController();
  const result = await workspace.runDetailed('cancelled-command', 'echo started; sleep 5', 5, controller.signal, {
    onOutput() { controller.abort(); }
  });
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(result.timedOut, false);
  assert.equal(result.exitCode, null);
  assert.match(await workspace.run('cancelled-command', 'echo usable'), /usable/);
});

test('already-cancelled command never starts and display callback errors do not break execution', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(workspace.runDetailed('pre-cancelled', 'echo side-effect > unexpected.txt', 5, controller.signal), { name: 'AbortError' });
  assert.deepEqual(workspace.status('pre-cancelled'), []);
  const result = await workspace.runDetailed('display-disconnected', 'echo done', 5, undefined, { onOutput() { throw new Error('display unavailable'); } });
  assert.equal(result.ok, true);
  assert.match(result.content, /done/);
});
