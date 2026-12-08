import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { spawnWorkerTestProcess } from '../scripts/worker-test-process.mjs';

const listenerSource = `
  const { createServer } = require('node:net');
  process.on('SIGTERM', () => {});
  createServer(socket => socket.end('alive')).listen(0, '127.0.0.1', function () {
    console.log(JSON.stringify({ pid: process.pid, port: this.address().port }));
    if (process.send) process.send('ready');
  });
`;

function ready(child) {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => finish(new Error('Process fixture did not become ready.')), 5000);
    const onData = chunk => {
      output += chunk;
      if (output.includes('\n')) {
        try { finish(null, JSON.parse(output.slice(0, output.indexOf('\n')))); }
        catch (error) { finish(error); }
      }
    };
    function finish(error, value) {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.off('error', finish);
      if (error) reject(error); else resolve(value);
    }
    child.stdout.on('data', onData);
    child.once('error', finish);
  });
}

function probe(port) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.setTimeout(1000, () => socket.destroy(new Error('TCP fixture timed out.')));
    socket.on('error', reject);
    socket.on('data', data => { socket.destroy(); resolve(String(data)); });
  });
}

for (const earlyExit of [false, true]) {
  test(`Worker cleanup stops stubborn descendants when the leader exits ${earlyExit ? 'before' : 'during'} shutdown`, {
    skip: process.platform === 'win32', timeout: 10000
  }, async t => {
    // The unrelated process shares the test runner's group and must survive.
    const unrelated = spawn(process.execPath, ['-e', listenerSource], { stdio: ['ignore', 'pipe', 'ignore'] });
    t.after(async () => {
      if (unrelated.exitCode === null && unrelated.signalCode === null) {
        const closed = once(unrelated, 'close');
        unrelated.kill('SIGKILL');
        await closed;
      }
    });
    const unrelatedReady = ready(unrelated);
    const leaderSource = `
      const { spawn } = require('node:child_process');
      const descendant = spawn(process.execPath, ['-e', ${JSON.stringify(listenerSource)}], {
        stdio: ['ignore', 'inherit', 'inherit', 'ipc']
      });
      descendant.on('message', () => { ${earlyExit ? 'process.exit(0);' : ''} });
      process.on('SIGTERM', () => process.exit(0));
    `;
    const worker = spawnWorkerTestProcess(process.execPath, ['-e', leaderSource], { stdio: ['ignore', 'pipe', 'pipe'] });
    // An independent fallback prevents a regression from leaking fixtures.
    t.after(async () => {
      try { process.kill(-worker.child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      worker.child.stdout.destroy();
      worker.child.stderr.destroy();
    });
    const [descendant, other] = await Promise.all([ready(worker.child), unrelatedReady]);
    if (earlyExit && worker.child.exitCode === null) await once(worker.child, 'exit');
    assert.equal(await probe(descendant.port), 'alive');
    const started = performance.now();
    await worker.stop({ graceMs: 100, killMs: 1000 });
    assert.ok(performance.now() - started < 2500, 'Cleanup must have a bounded duration.');
    let stopped = false;
    for (let i = 0; i < 20; i++) {
      try { await probe(descendant.port); }
      catch (error) { assert.equal(error.code, 'ECONNREFUSED'); stopped = true; break; }
      await sleep(10);
    }
    assert.equal(stopped, true, 'The descendant TCP server must be stopped.');
    assert.equal(await probe(other.port), 'alive', 'Unrelated processes must not be signalled.');
    assert.equal(worker.child.stdout.closed, true, 'Inherited stdout must close.');
    await worker.stop(); // Idempotent cleanup must not signal a new process.
  });
}

test('Worker cleanup handles a spawn failure without hanging', { skip: process.platform === 'win32', timeout: 5000 }, async () => {
  const worker = spawnWorkerTestProcess('/this-worker-test-command-does-not-exist', [], { stdio: ['ignore', 'pipe', 'pipe'] });
  await worker.stop({ graceMs: 100, killMs: 100 });
  assert.equal(worker.error.code, 'ENOENT');
});
