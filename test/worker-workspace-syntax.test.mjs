import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('Worker workspace validates edited JavaScript without spawning or executing it', () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-syntax-'));
  const source = `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    let spawned = 0;
    const forbidden = () => { spawned++; throw new Error('Workers cannot spawn processes'); };
    childProcess.execFileSync = forbidden;
    childProcess.spawn = forbidden;
    syncBuiltinESMExports();
    const { workspace } = await import('./src/agent/local-workspace.js');
    const { isWorker, workerRequest } = await import('./src/runtime/worker-runtime.mjs');
    assert.equal(isWorker, true);
    const files = [
      { path: 'classic.js', content: 'globalThis.__workerSyntaxExecuted = true;' },
      { path: 'exports.js', content: 'export const ready = true;' },
      { path: 'module.mjs', content: 'import value from "./not-installed.js"; export { value }; await Promise.resolve();' },
      { path: 'common.cjs', content: 'module.exports = { ready: true }; if (!module.parent) return;' },
      { path: 'common-var.cjs', content: 'var require = 1; { const module = 2; console.log(module); } console.log(require);' },
      { path: 'common-parameter.cjs', content: 'const require = 1;' },
      { path: 'common-class.cjs', content: 'class module {}' },
      { path: 'common-destructure.cjs', content: 'const { value: [exports = 1] } = { value: [] };' },
      { path: 'common-rest.cjs', content: 'const [ ...__dirname ] = [];' },
      { path: 'ambiguous-parameter.js', content: 'const require = 1; console.log(require);' },
      { path: 'bad.js', content: 'const = ;' },
      { path: 'bad.mjs', content: 'return 1;' },
      { path: 'bad.cjs', content: 'export const ready = true;' },
      { path: 'esm/package.json', content: '{"type":"module"}' },
      { path: 'esm/await.js', content: 'await Promise.resolve();' },
      { path: 'esm/return.js', content: 'return 1;' },
      { path: 'cjs/package.json', content: '{"type":"commonjs"}' },
      { path: 'cjs/await.js', content: 'await Promise.resolve();' },
      { path: 'cjs/parameter.js', content: 'let __filename = "file";' },
      { path: 'valid.html', content: '<script>globalThis.__workerSyntaxExecuted = true;</script><script type="module">export const ready = true;</script><script type=module>await Promise.resolve();</script><script type="application/json">{invalid but ignored}</script><script src="missing.js"></script>' },
      { path: 'invalid.html', content: '<script type="module">export const = ;</script>' },
      { path: 'classic-export.html', content: '<script>export const ready = true;</script>' },
      { path: 'module-return.html', content: '<script type="module">return 1;</script>' }
    ];
    const response = await workerRequest(async () => {
      workspace.write('worker-syntax', files);
      return Response.json(Object.fromEntries(files.filter(file => !file.path.endsWith('.json')).map(file => [file.path, workspace.check('worker-syntax', [file])])));
    });
    assert.equal(response.status, 200, await response.clone().text());
    const results = await response.json();
    for (const file of ['classic.js', 'exports.js', 'module.mjs', 'common.cjs', 'common-var.cjs', 'ambiguous-parameter.js', 'esm/await.js', 'valid.html']) {
      assert.ok(results[file].includes('✓ ' + file), results[file]);
      assert.ok(!results[file].includes('✗ '), results[file]);
    }
    for (const file of ['bad.js', 'bad.mjs', 'bad.cjs', 'common-parameter.cjs', 'common-class.cjs', 'common-destructure.cjs', 'common-rest.cjs', 'esm/return.js', 'cjs/await.js', 'cjs/parameter.js', 'invalid.html', 'classic-export.html', 'module-return.html']) {
      assert.ok(results[file].includes('✗ ' + file + ':'), results[file]);
      assert.ok(!results[file].includes('Workers cannot spawn'), results[file]);
    }
    assert.ok(results['valid.html'].includes('(inline scripts 3)'));
    assert.equal(spawned, 0, 'Syntax checks never call child_process in a Worker');
    assert.equal(globalThis.__workerSyntaxExecuted, undefined, 'The edited code was parsed, not evaluated');
    console.log('Worker syntax validation passed');
  `;
  try {
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', source], {
      cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 15_000,
      env: { ...process.env, CLOUDFLARE_WORKER: '1', LOCAL_RUN_ENABLED: '0', LOCAL_WORKSPACE_DIR: data }
    });
    assert.match(output, /Worker syntax validation passed/);
  } finally {
    fs.rmSync(data, { recursive: true, force: true });
  }
});
